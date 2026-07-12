const { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell } = require('electron');
const path = require('node:path');
const os = require('node:os');
const pty = require('node-pty');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');

const isDev = !app.isPackaged && process.env.NODE_ENV === 'development';
const terminals = new Map();
const senderSubscriptions = new Map();
const TERMINAL_BUFFER_LIMIT = 1_000_000;
const TERMINAL_INPUT_LIMIT = 64 * 1024;
const TERMINAL_SUBMIT_LIMIT = 100_000;
const TERMINAL_DIMENSION_LIMIT = 1_000;
const FILE_PREVIEW_LIMIT = 1_000_000;
const WORKSPACE_STATE_VERSION = 2;
const LEGACY_WORKSPACE_STATE_VERSION = 1;
const SESSION_KINDS = new Set(['codex', 'claude', 'shell', 'server', 'git']);
const AGENT_SESSION_KINDS = new Set(['codex', 'claude']);
const AGENT_CLI_NAMES = new Set(['codex', 'claude']);
const SESSION_STATES = new Set(['starting', 'running', 'done', 'idle', 'failed', 'stopped']);
const SPLIT_DIRECTIONS = new Set(['horizontal', 'vertical']);
const PROCESS_POLL_INTERVAL_MS = 500;
const CWD_POLL_INTERVAL_MS = 2_000;
const PROCESS_INSPECTION_TIMEOUT_MS = 1_000;
const RENDERER_CRASH_WINDOW_MS = 60_000;
const RENDERER_CRASH_RECOVERY_LIMIT = 3;
let workspaceWrite = Promise.resolve();
let quitDrainStarted = false;
let windowStateTimer = null;

function safeSend(webContents, channel, payload) {
  if (webContents.isDestroyed()) return false;
  try {
    webContents.send(channel, payload);
    return true;
  } catch (error) {
    if (!webContents.isDestroyed() && error?.message !== 'Object has been destroyed') {
      console.error(`Failed to send ${channel} to renderer`, error);
    }
    return false;
  }
}

function killTerminal(term) {
  try {
    term.kill();
  } catch (error) {
    if (error?.message !== 'Process already exited') {
      console.error('Failed to kill terminal', error);
    }
  }
}

function workspaceStatePath() {
  return path.join(app.getPath('userData'), 'workspace-state.json');
}

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function validWindowBounds(value) {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  if (![x, y, width, height].every(Number.isInteger)) return null;
  if (width < 980 || height < 680 || width > 10_000 || height > 10_000) return null;

  const visible = screen.getAllDisplays().some(({ workArea }) => {
    const overlapWidth = Math.min(x + width, workArea.x + workArea.width) - Math.max(x, workArea.x);
    const overlapHeight = Math.min(y + height, workArea.y + workArea.height) - Math.max(y, workArea.y);
    return overlapWidth >= 120 && overlapHeight >= 80;
  });
  return visible ? { x, y, width, height } : null;
}

function loadWindowState() {
  try {
    const value = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
    const bounds = validWindowBounds(value.bounds);
    return bounds ? { bounds, maximized: value.maximized === true } : null;
  } catch {
    return null;
  }
}

function persistWindowState(window) {
  if (!window || window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
  const statePath = windowStatePath();
  const temporaryPath = `${statePath}.tmp`;
  const value = {
    bounds: window.getNormalBounds(),
    maximized: window.isMaximized(),
  };
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporaryPath, statePath);
  } catch (error) {
    console.error('Failed to save window state', error);
  }
}

function scheduleWindowStateSave(window) {
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => {
    windowStateTimer = null;
    persistWindowState(window);
  }, 250);
  windowStateTimer.unref?.();
}

function isShortString(value, maxLength = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validTerminalId(value) {
  return isShortString(value, 256) ? value : null;
}

function validTerminalDimension(value, fallback) {
  return Number.isInteger(value) && value > 0 && value <= TERMINAL_DIMENSION_LIMIT
    ? value
    : fallback;
}

function terminalForSender(sender, id) {
  const record = terminals.get(validTerminalId(id));
  return record?.subscribers.has(sender.id) ? record : null;
}

function normalizeTerminalOptions(value) {
  const options = value === undefined ? {} : value;
  if (!isRecord(options)) throw new Error('Terminal options must be an object.');

  const id = options.id === undefined ? `pty-${randomUUID()}` : validTerminalId(options.id);
  if (!id) throw new Error('Terminal id must be a non-empty string up to 256 characters.');

  const command = options.command === undefined ? '$SHELL' : options.command;
  if (!isShortString(command, 16_384)) {
    throw new Error('Terminal command must be a non-empty string up to 16,384 characters.');
  }

  const cwd = options.cwd === undefined ? os.homedir() : options.cwd;
  if (!isShortString(cwd) || !path.isAbsolute(cwd)) {
    throw new Error('Terminal working directory must be an absolute path.');
  }
  try {
    if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error(`Terminal working directory is unavailable: ${cwd}`);
  }

  return {
    id,
    command,
    cwd,
    kind: SESSION_KINDS.has(options.kind) ? options.kind : 'shell',
    title: isShortString(options.title, 256) ? options.title : 'Terminal',
    cols: validTerminalDimension(options.cols, 80),
    rows: validTerminalDimension(options.rows, 24),
  };
}

function sanitizeLayout(node, paneIds, seenPaneIds, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 32) return null;
  if (node.type === 'pane') {
    if (!isShortString(node.paneId, 256) || !paneIds.has(node.paneId) || seenPaneIds.has(node.paneId)) {
      return null;
    }
    seenPaneIds.add(node.paneId);
    return { type: 'pane', paneId: node.paneId };
  }
  if (
    node.type !== 'split' ||
    !SPLIT_DIRECTIONS.has(node.direction) ||
    !Array.isArray(node.children) ||
    node.children.length < 2 ||
    node.children.length > 100
  ) {
    return null;
  }
  const children = node.children.map((child) => sanitizeLayout(child, paneIds, seenPaneIds, depth + 1));
  if (children.some((child) => child === null)) return null;

  let weights;
  if (node.weights !== undefined) {
    if (
      !Array.isArray(node.weights) ||
      node.weights.length !== children.length ||
      node.weights.some((weight) => !Number.isFinite(weight) || weight <= 0)
    ) {
      return null;
    }
    const total = node.weights.reduce((sum, weight) => sum + weight, 0);
    if (!Number.isFinite(total) || total <= 0) return null;
    weights = node.weights.map((weight) => weight / total);
  }

  return {
    type: 'split',
    direction: node.direction,
    children,
    ...(weights ? { weights } : {}),
  };
}

function sanitizeWorkspaceData(value) {
  if (!value || typeof value !== 'object') return null;
  if (!Array.isArray(value.sessions) || value.sessions.length < 1 || value.sessions.length > 100) return null;
  if (!Array.isArray(value.panes) || value.panes.length !== value.sessions.length) return null;

  const sessionIds = new Set();
  const sessions = [];
  for (const session of value.sessions) {
    if (
      !session ||
      typeof session !== 'object' ||
      !isShortString(session.id, 256) ||
      sessionIds.has(session.id) ||
      !isShortString(session.title, 256) ||
      !isShortString(session.command) ||
      !isShortString(session.branch, 256) ||
      !SESSION_KINDS.has(session.kind) ||
      !SESSION_STATES.has(session.state) ||
      (session.lastActivityAt !== undefined &&
        (!Number.isFinite(session.lastActivityAt) || session.lastActivityAt <= 0)) ||
      (session.cwd !== undefined && session.cwd !== null && !isShortString(session.cwd))
    ) {
      return null;
    }
    sessionIds.add(session.id);
    sessions.push({
      id: session.id,
      title: session.title,
      command: session.command,
      branch: session.branch,
      kind: session.kind,
      state: session.state,
      ...(Number.isFinite(session.lastActivityAt) ? { lastActivityAt: session.lastActivityAt } : {}),
      ...(session.cwd ? { cwd: session.cwd } : {}),
    });
  }

  const paneIds = new Set();
  const referencedSessionIds = new Set();
  const panes = [];
  for (const pane of value.panes) {
    if (
      !pane ||
      typeof pane !== 'object' ||
      !isShortString(pane.id, 256) ||
      paneIds.has(pane.id) ||
      !isShortString(pane.sessionId, 256) ||
      !sessionIds.has(pane.sessionId) ||
      referencedSessionIds.has(pane.sessionId)
    ) {
      return null;
    }
    paneIds.add(pane.id);
    referencedSessionIds.add(pane.sessionId);
    panes.push({ id: pane.id, sessionId: pane.sessionId });
  }
  if (referencedSessionIds.size !== sessionIds.size) return null;

  const seenPaneIds = new Set();
  const layout = sanitizeLayout(value.layout, paneIds, seenPaneIds);
  if (!layout || seenPaneIds.size !== paneIds.size) return null;
  if (!isShortString(value.activePane, 256) || !paneIds.has(value.activePane)) return null;
  if (typeof value.focusMode !== 'boolean') return null;
  if (value.workspacePath !== null && value.workspacePath !== undefined && !isShortString(value.workspacePath)) {
    return null;
  }
  if (value.arrangement !== 'custom' && value.arrangement !== 'grid' && !SPLIT_DIRECTIONS.has(value.arrangement)) return null;

  return {
    workspacePath: value.workspacePath || null,
    sessions,
    panes,
    layout,
    activePane: value.activePane,
    focusMode: value.focusMode,
    arrangement: value.arrangement,
  };
}

function sanitizeWorkspaceSnapshot(value) {
  if (!value || typeof value !== 'object') return null;

  if (value.version === LEGACY_WORKSPACE_STATE_VERSION) {
    const workspace = sanitizeWorkspaceData(value);
    return workspace ? { version: LEGACY_WORKSPACE_STATE_VERSION, ...workspace } : null;
  }

  if (
    value.version !== WORKSPACE_STATE_VERSION ||
    !isShortString(value.activeWorkspaceId, 256) ||
    !Array.isArray(value.workspaces) ||
    value.workspaces.length < 1 ||
    value.workspaces.length > 32
  ) {
    return null;
  }

  const workspaceIds = new Set();
  const sessionIds = new Set();
  const workspaces = [];
  for (const candidate of value.workspaces) {
    if (
      !candidate ||
      !isShortString(candidate.id, 256) ||
      workspaceIds.has(candidate.id)
    ) {
      return null;
    }
    const workspace = sanitizeWorkspaceData(candidate);
    if (!workspace) return null;
    for (const session of workspace.sessions) {
      if (sessionIds.has(session.id)) return null;
      sessionIds.add(session.id);
    }
    workspaceIds.add(candidate.id);
    workspaces.push({ id: candidate.id, ...workspace });
  }
  if (!workspaceIds.has(value.activeWorkspaceId)) return null;

  return {
    version: WORKSPACE_STATE_VERSION,
    activeWorkspaceId: value.activeWorkspaceId,
    workspaces,
  };
}

async function loadWorkspaceSnapshot() {
  const statePath = workspaceStatePath();
  try {
    const raw = await fs.promises.readFile(statePath, 'utf8');
    const snapshot = sanitizeWorkspaceSnapshot(JSON.parse(raw));
    if (!snapshot) throw new Error('Workspace state did not match the current schema.');
    return snapshot;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    const corruptPath = `${statePath}.corrupt-${Date.now()}`;
    try {
      await fs.promises.rename(statePath, corruptPath);
    } catch (renameError) {
      if (renameError?.code !== 'ENOENT') console.error('Failed to preserve invalid workspace state', renameError);
    }
    console.error('Relay ignored invalid workspace state', error);
    return null;
  }
}

async function writeWorkspaceSnapshot(snapshot) {
  const statePath = workspaceStatePath();
  const temporaryPath = `${statePath}.tmp`;
  await fs.promises.mkdir(path.dirname(statePath), { recursive: true });
  await fs.promises.writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
  await fs.promises.rename(temporaryPath, statePath);
}

function publicTerminal(record, includeReplay = false, reused = false) {
  return {
    id: record.id,
    pid: record.term.pid,
    cwd: record.cwd,
    shell: record.shell,
    command: record.command,
    kind: record.kind,
    title: record.title,
    sequence: record.sequence,
    reused,
    ...(includeReplay ? { replay: record.outputBuffer } : {}),
  };
}

function removeSenderSubscription(senderId, terminalId) {
  const subscription = senderSubscriptions.get(senderId);
  if (!subscription) return;
  subscription.terminalIds.delete(terminalId);
  if (subscription.terminalIds.size === 0 && subscription.sender.isDestroyed()) {
    senderSubscriptions.delete(senderId);
  }
}

function subscribeTerminal(record, sender) {
  if (sender.isDestroyed()) return;
  record.subscribers.set(sender.id, sender);
  let subscription = senderSubscriptions.get(sender.id);
  if (!subscription) {
    subscription = { sender, terminalIds: new Set() };
    senderSubscriptions.set(sender.id, subscription);
    sender.once('destroyed', () => {
      const current = senderSubscriptions.get(sender.id);
      if (!current) return;
      for (const terminalId of current.terminalIds) {
        terminals.get(terminalId)?.subscribers.delete(sender.id);
      }
      senderSubscriptions.delete(sender.id);
    });
  }
  subscription.terminalIds.add(record.id);
}

function detachTerminal(record, senderId) {
  record?.subscribers.delete(senderId);
  removeSenderSubscription(senderId, record?.id);
}

function broadcastTerminal(record, channel, payload) {
  for (const [senderId, sender] of record.subscribers) {
    if (safeSend(sender, channel, payload)) continue;
    record.subscribers.delete(senderId);
    removeSenderSubscription(senderId, record.id);
  }
}

function appendTerminalOutput(record, data) {
  record.outputBuffer += data;
  if (record.outputBuffer.length > TERMINAL_BUFFER_LIMIT) {
    record.outputBuffer = record.outputBuffer.slice(record.outputBuffer.length - TERMINAL_BUFFER_LIMIT);
  }
}

function terminalProcessName(value) {
  return path
    .basename(String(value || ''))
    .trim()
    .replace(/^-+/, '')
    .replace(/\.exe$/i, '')
    .toLowerCase();
}

function agentKindForProcess(value) {
  const name = terminalProcessName(value);
  if (name === 'codex' || name.startsWith('codex-')) return 'codex';
  if (name === 'claude' || name.startsWith('claude-')) return 'claude';
  // Claude Code 2.x currently reports its version (for example "2.1.207")
  // through node-pty's foreground-process field instead of its executable.
  if (/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/i.test(name)) return 'claude';
  return null;
}

function agentKindForTerminalOutput(data) {
  if (typeof data !== 'string') return null;
  // Codex sets an OSC terminal title while it runs. Output inspection covers
  // shells where node-pty reports the shell instead of the foreground CLI.
  if (/\x1b\]0;[^\x07]*\bcodex\b|\bopenai codex\b/i.test(data)) return 'codex';
  // Claude Code announces itself both in the terminal title and in its first
  // rendered frame. This covers builds that report only a version number via
  // node-pty instead of their executable name.
  if (
    /\x1b\]0;[^\x07]*\bclaude code\b|\bclaude code\s*v?\d+\.\d+|\bv?\d+\.\d+(?:\.\d+)?\s+\(claude code\)/i.test(data)
  ) {
    return 'claude';
  }
  return null;
}

function execFileText(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, {
      encoding: 'utf8',
      timeout: PROCESS_INSPECTION_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    }, (error, stdout) => resolve(error ? '' : String(stdout).trim()));
  });
}

async function processCommandForPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === 'win32') return '';
  return execFileText('ps', ['-p', String(pid), '-o', 'comm=']);
}

async function terminalWorkingDirectory(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === 'win32') return null;
  try {
    let cwd;
    if (process.platform === 'linux') {
      cwd = await fs.promises.readlink(`/proc/${pid}/cwd`);
    } else if (process.platform === 'darwin') {
      const output = await execFileText('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
      cwd = output
        .split(/\r?\n/)
        .find((line) => line.startsWith('n'))
        ?.slice(1);
    }
    if (!cwd || !path.isAbsolute(cwd) || !(await fs.promises.stat(cwd)).isDirectory()) return null;
    return cwd;
  } catch {
    return null;
  }
}

function isLiveTerminalRecord(record) {
  return !record.forgotten && terminals.get(record.id) === record;
}

async function inspectTerminalProcess(record) {
  let process;
  try {
    process = record.term.process;
  } catch {
    return;
  }

  const processName = terminalProcessName(process);
  const now = Date.now();
  const shouldPollCwd = now - record.lastCwdPollAt >= CWD_POLL_INTERVAL_MS;
  if (shouldPollCwd) {
    record.lastCwdPollAt = now;
  }

  // node-pty normally exposes the foreground executable through `process`.
  // The matcher above also handles Claude's version-only value; the PTY leader
  // remains a useful fallback for agent sessions launched directly.
  const processAgentKind = agentKindForProcess(process);
  const [fallbackProcess, cwd] = await Promise.all([
    processAgentKind ? Promise.resolve('') : processCommandForPid(record.term.pid),
    shouldPollCwd ? terminalWorkingDirectory(record.term.pid) : Promise.resolve(null),
  ]);
  if (!isLiveTerminalRecord(record)) return;

  if (cwd && cwd !== record.cwd) {
    record.cwd = cwd;
    broadcastTerminal(record, 'terminal:cwd', { id: record.id, cwd });
  }

  const detectedAgentKind = processAgentKind || agentKindForProcess(fallbackProcess);
  let kind = record.baseKind;

  if (detectedAgentKind) {
    kind = detectedAgentKind;
  } else if (AGENT_SESSION_KINDS.has(record.baseKind)) {
    // A dedicated agent session remains an agent while it launches tools.
    kind = record.baseKind;
  } else if (AGENT_SESSION_KINDS.has(record.kind) && processName !== record.rootProcess) {
    // Tools launched by an agent can temporarily take the foreground. Keep
    // the agent state until the original shell regains the terminal.
    kind = record.kind;
  }

  if (record.processName === processName && record.kind === kind) return;
  record.processName = processName;
  record.kind = kind;
  broadcastTerminal(record, 'terminal:process', { id: record.id, process: process || '', kind });
}

function refreshTerminalProcess(record) {
  if (!isLiveTerminalRecord(record) || record.processInspectionInFlight) return;
  record.processInspectionInFlight = true;
  void inspectTerminalProcess(record)
    .catch((error) => {
      if (isLiveTerminalRecord(record)) console.error('Failed to inspect terminal process', error);
    })
    .finally(() => {
      record.processInspectionInFlight = false;
    });
}

function monitorTerminalProcess(record) {
  refreshTerminalProcess(record);
  record.processMonitor = setInterval(() => refreshTerminalProcess(record), PROCESS_POLL_INTERVAL_MS);
  record.processMonitor.unref?.();
}

function forgetTerminal(record) {
  record.forgotten = true;
  if (record.processMonitor) {
    clearInterval(record.processMonitor);
    record.processMonitor = null;
  }
  if (terminals.get(record.id) === record) terminals.delete(record.id);
  for (const senderId of record.subscribers.keys()) {
    removeSenderSubscription(senderId, record.id);
  }
  record.subscribers.clear();
}

function externalUrl(value) {
  try {
    const parsed = new URL(String(value));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed : null;
  } catch {
    return null;
  }
}

async function openExternalUrl(value) {
  const parsed = externalUrl(value);
  if (!parsed) return false;
  try {
    await shell.openExternal(parsed.toString());
    return true;
  } catch (error) {
    console.error('Failed to open external URL', error);
    return false;
  }
}

async function readWorkspaceFileReference(sender, value) {
  if (!isRecord(value)) throw new Error('File reference must be an object.');
  const record = terminalForSender(sender, value.terminalId);
  if (!record) throw new Error('This terminal session is no longer available.');
  if (!isShortString(value.path)) throw new Error('File path is missing or too long.');

  const requestedPath = value.path.trim().replace(/^[`'\"]|[`'\"]$/g, '');
  const workspaceRoot = await fs.promises.realpath(record.cwd);
  const candidate = path.isAbsolute(requestedPath)
    ? requestedPath
    : path.resolve(workspaceRoot, requestedPath.replace(/^~(?=$|[\\/])/, os.homedir()));

  let filePath;
  try {
    filePath = await fs.promises.realpath(candidate);
  } catch {
    throw new Error(`Relay could not find ${requestedPath}.`);
  }

  const relativePath = path.relative(workspaceRoot, filePath);
  if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error('Relay only previews files inside this session\'s working directory.');
  }

  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile()) throw new Error('That reference is not a regular file.');
  if (stat.size > FILE_PREVIEW_LIMIT) {
    throw new Error('That file is too large to preview in Relay.');
  }

  const content = await fs.promises.readFile(filePath, 'utf8');
  if (content.includes('\0')) throw new Error('Binary files cannot be previewed in Relay.');
  const lineCount = Math.max(1, content.split('\n').length);
  const requestedLine = Number.isInteger(value.line) ? value.line : 1;
  const line = Math.min(lineCount, Math.max(1, requestedLine));
  const requestedEndLine = Number.isInteger(value.endLine) ? value.endLine : line;
  const endLine = Math.min(lineCount, Math.max(line, requestedEndLine));
  const column = Number.isInteger(value.column) ? Math.max(1, value.column) : 1;

  return {
    path: filePath,
    relativePath: relativePath || path.basename(filePath),
    content,
    line,
    endLine,
    column,
  };
}

function createWindow() {
  const savedWindowState = loadWindowState();
  const rendererCrashTimes = [];
  let rendererRecoveryTimer = null;
  let windowClosing = false;
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    ...(savedWindowState?.bounds ?? {}),
    minWidth: 980,
    minHeight: 680,
    title: 'Relay',
    backgroundColor: '#1d1c19',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Relay has no in-app web content. Keep unexpected navigation in the
  // system browser and never allow a renderer-created Electron window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    void openExternalUrl(url);
  });

  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    console.error('Renderer failed to load', { errorCode, errorDescription, validatedURL });
  });

  window.webContents.on('render-process-gone', (_event, details) => {
    console.error('Renderer process gone', details);
    if (details.reason === 'clean-exit' || quitDrainStarted || windowClosing || window.isDestroyed()) return;

    const now = Date.now();
    while (rendererCrashTimes[0] < now - RENDERER_CRASH_WINDOW_MS) rendererCrashTimes.shift();
    if (rendererCrashTimes.length >= RENDERER_CRASH_RECOVERY_LIMIT) {
      console.error('Renderer recovery stopped after repeated crashes', {
        crashes: rendererCrashTimes.length + 1,
        windowMs: RENDERER_CRASH_WINDOW_MS,
      });
      return;
    }

    rendererCrashTimes.push(now);
    const recoveryDelay = Math.min(250 * (2 ** (rendererCrashTimes.length - 1)), 2_000);
    if (rendererRecoveryTimer) clearTimeout(rendererRecoveryTimer);
    rendererRecoveryTimer = setTimeout(() => {
      rendererRecoveryTimer = null;
      if (quitDrainStarted || windowClosing || window.isDestroyed() || window.webContents.isDestroyed()) return;
      console.warn('Reloading renderer after crash', { reason: details.reason, recoveryDelay });
      try {
        window.webContents.reload();
      } catch (error) {
        console.error('Failed to reload renderer after crash', error);
      }
    }, recoveryDelay);
    rendererRecoveryTimer.unref?.();
  });

  window.webContents.on('console-message', (details) => {
    const { level, message, lineNumber, sourceId } = details;
    if (message.includes('ResizeObserver loop completed with undelivered notifications')) return;
    if (message.includes('Electron Security Warning')) return;
    if (level === 'warning' || level === 'error') {
      console.error(`Renderer console: ${message} (${sourceId}:${lineNumber})`);
    }
  });

  window.on('resize', () => scheduleWindowStateSave(window));
  window.on('move', () => scheduleWindowStateSave(window));
  window.on('close', () => {
    windowClosing = true;
    if (rendererRecoveryTimer) {
      clearTimeout(rendererRecoveryTimer);
      rendererRecoveryTimer = null;
    }
    if (windowStateTimer) {
      clearTimeout(windowStateTimer);
      windowStateTimer = null;
    }
    persistWindowState(window);
  });

  if (isDev) {
    window.loadURL('http://localhost:5173');
    window.webContents.openDevTools({ mode: 'detach' });
  } else {
    window.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
  if (savedWindowState?.maximized) window.maximize();
}

function defaultShell() {
  if (process.platform === 'win32') return process.env.ComSpec || 'powershell.exe';
  const candidates = [process.env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh'].filter(Boolean);
  return candidates.find((shell) => fs.existsSync(shell)) || '/bin/sh';
}

function executableCandidates(name) {
  if (process.platform !== 'win32') return [name];
  const extensions = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean)
    .map((extension) => extension.toLowerCase());
  return [name, ...extensions.map((extension) => `${name}${extension}`)];
}

function commonExecutableDirectories() {
  const home = os.homedir();
  return [
    ...(process.env.PATH || '').split(path.delimiter),
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
  ].filter(Boolean);
}

function resolveExecutableFromKnownPaths(name) {
  for (const directory of commonExecutableDirectories()) {
    for (const candidate of executableCandidates(name)) {
      const executable = path.join(directory, candidate);
      try {
        fs.accessSync(executable, fs.constants.X_OK);
        return executable;
      } catch {
        // Keep searching. Finder-launched apps often have a deliberately small PATH.
      }
    }
  }
  return null;
}

function resolveExecutableFromLoginShell(name) {
  if (process.platform === 'win32') {
    try {
      const result = execFileSync('where.exe', [name], {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
      });
      return result
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => path.isAbsolute(line) && fs.existsSync(line)) || null;
    } catch {
      return null;
    }
  }

  try {
    const result = execFileSync(
      defaultShell(),
      ['-lic', 'command -v -- "$1"', 'relay-command-check', name],
      {
        encoding: 'utf8',
        timeout: 4000,
        env: { ...process.env, TERM: 'dumb' },
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    return result
      .split(/\r?\n/)
      .map((line) => line.trim())
      .reverse()
      .find((line) => path.isAbsolute(line) && fs.existsSync(line)) || null;
  } catch {
    return null;
  }
}

function resolveAgentExecutable(name) {
  if (!AGENT_CLI_NAMES.has(name)) return null;
  return resolveExecutableFromKnownPaths(name) || resolveExecutableFromLoginShell(name);
}

function gitBranchForDirectory(value) {
  if (!isShortString(value) || !path.isAbsolute(value)) return null;
  try {
    if (!fs.statSync(value).isDirectory()) return null;
  } catch {
    return null;
  }

  try {
    return execFileSync('git', ['-C', value, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    try {
      const commit = execFileSync('git', ['-C', value, 'rev-parse', '--short', 'HEAD'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return commit ? `detached@${commit}` : null;
    } catch {
      return null;
    }
  }
}

function agentDependencyStatus() {
  return Object.fromEntries(
    Array.from(AGENT_CLI_NAMES, (name) => {
      const executable = resolveAgentExecutable(name);
      return [name, { available: Boolean(executable), executable }];
    }),
  );
}

function splitCommand(command) {
  if (!command || command === '$SHELL') return { file: defaultShell(), args: [] };
  if (AGENT_CLI_NAMES.has(command)) {
    const executable = resolveAgentExecutable(command);
    if (!executable) {
      const displayName = command === 'codex' ? 'Codex' : 'Claude Code';
      throw new Error(
        `${displayName} CLI was not found. Install and authenticate it, then restart Relay. ` +
          'Relay checks your login shell plus common Homebrew, npm, Volta, Bun, and local-bin paths.',
      );
    }
    return { file: executable, args: [] };
  }
  if (process.platform === 'win32') {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command] };
  }
  return { file: defaultShell(), args: ['-lc', command] };
}

function buildAppMenu() {
  // A custom menu keeps the standard edit/window roles but drops the default
  // zoom accelerators (Cmd+=/Cmd+-/Cmd+0) so the renderer can use them for
  // per-terminal font sizing.
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        ...(isDev ? [{ role: 'reload' }, { role: 'forceReload' }] : []),
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle('shell:open-external', (_event, url) => {
  return openExternalUrl(url);
});

ipcMain.handle('workspace:read-file-reference', (event, value) => {
  return readWorkspaceFileReference(event.sender, value);
});

ipcMain.handle('workspace:choose-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
});

ipcMain.handle('system:agent-dependencies', () => agentDependencyStatus());

ipcMain.handle('workspace:git-branch', (_event, cwd) => gitBranchForDirectory(cwd));

ipcMain.handle('workspace:bootstrap', async () => {
  await workspaceWrite.catch(() => undefined);
  return {
    snapshot: await loadWorkspaceSnapshot(),
    liveTerminals: Array.from(terminals.values(), (record) => publicTerminal(record)),
  };
});

ipcMain.handle('workspace:save', (_event, value) => {
  const snapshot = sanitizeWorkspaceSnapshot(value);
  if (!snapshot) throw new Error('Relay refused to save invalid workspace state.');
  const operation = workspaceWrite
    .catch(() => undefined)
    .then(() => writeWorkspaceSnapshot(snapshot));
  workspaceWrite = operation;
  return operation.then(() => true);
});

ipcMain.handle('terminal:create', (event, rawOptions) => {
  const options = normalizeTerminalOptions(rawOptions);
  const { id } = options;
  const existing = terminals.get(id);
  if (existing) {
    subscribeTerminal(existing, event.sender);
    return publicTerminal(existing, true, true);
  }

  const { file, args } = splitCommand(options.command);
  let term;
  try {
    term = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: {
        ...process.env,
        SHELL: defaultShell(),
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        FORCE_COLOR: '1',
      },
    });
  } catch (error) {
    console.error('Failed to create terminal', {
      id,
      command: options.command,
      file,
      args,
      cwd: options.cwd,
      message: error.message,
    });
    throw error;
  }

  const record = {
    id,
    term,
    cwd: options.cwd,
    shell: file,
    command: typeof options.command === 'string' ? options.command : '$SHELL',
    baseKind: options.kind,
    kind: options.kind,
    rootProcess: terminalProcessName(file),
    processName: '',
    processMonitor: null,
    processInspectionInFlight: false,
    forgotten: false,
    lastCwdPollAt: 0,
    title: options.title,
    sequence: 0,
    outputBuffer: '',
    subscribers: new Map(),
  };
  terminals.set(id, record);
  subscribeTerminal(record, event.sender);
  monitorTerminalProcess(record);

  term.onData((data) => {
    const outputAgentKind = agentKindForTerminalOutput(data);
    if (outputAgentKind && record.kind !== outputAgentKind) {
      record.kind = outputAgentKind;
      broadcastTerminal(record, 'terminal:process', {
        id,
        process: record.processName,
        kind: outputAgentKind,
      });
    }
    record.sequence += 1;
    appendTerminalOutput(record, data);
    broadcastTerminal(record, 'terminal:data', { id, data, sequence: record.sequence });
  });
  term.onExit(({ exitCode, signal }) => {
    broadcastTerminal(record, 'terminal:exit', { id, exitCode, signal });
    forgetTerminal(record);
  });

  return publicTerminal(record, true);
});

ipcMain.handle('terminal:attach', (event, id) => {
  const terminalId = validTerminalId(id);
  if (!terminalId) return null;
  const record = terminals.get(terminalId);
  if (!record) return null;
  subscribeTerminal(record, event.sender);
  return publicTerminal(record, true, true);
});

ipcMain.on('terminal:detach', (event, payload) => {
  const record = terminalForSender(event.sender, payload?.id);
  if (record) detachTerminal(record, event.sender.id);
});

ipcMain.on('terminal:write', (event, payload) => {
  const record = terminalForSender(event.sender, payload?.id);
  if (!record || typeof payload?.data !== 'string' || payload.data.length > TERMINAL_INPUT_LIMIT) return;
  record.term.write(payload.data);
});

ipcMain.handle('terminal:submit', (event, payload) => {
  const record = terminalForSender(event.sender, payload?.id);
  if (!record) throw new Error('This terminal session is no longer running.');
  const { text } = payload || {};
  if (typeof text !== 'string' || !text.trim()) throw new Error('Cannot send an empty message.');
  if (text.length > TERMINAL_SUBMIT_LIMIT) {
    throw new Error(`Message exceeds the ${TERMINAL_SUBMIT_LIMIT.toLocaleString()} character limit.`);
  }

  // Codex and Claude Code both use interactive TUIs with bracketed-paste
  // support. Keep the full paste plus Enter in one PTY write so those input
  // events cannot race across separate renderer IPC messages.
  const normalizedText = text.replace(/\r?\n/g, '\r');
  record.term.write(`\x1b[200~${normalizedText}\x1b[201~\r`);
});

ipcMain.on('terminal:resize', (event, payload) => {
  const record = terminalForSender(event.sender, payload?.id);
  if (!record) return;
  const cols = validTerminalDimension(payload?.cols, null);
  const rows = validTerminalDimension(payload?.rows, null);
  if (cols && rows) record.term.resize(cols, rows);
});

ipcMain.on('terminal:kill', (event, payload) => {
  const record = terminalForSender(event.sender, payload?.id);
  if (!record) return;
  killTerminal(record.term);
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  // Workspace persistence is a single-writer file. Let the existing Relay
  // process own it and exit before this instance can create a renderer.
  app.quit();
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window) {
      if (app.isReady()) createWindow();
      return;
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });

  app.whenReady().then(() => {
    buildAppMenu();
    createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', (event) => {
    if (quitDrainStarted) return;
    quitDrainStarted = true;
    event.preventDefault();

    for (const record of Array.from(terminals.values())) {
      forgetTerminal(record);
      killTerminal(record.term);
    }
    senderSubscriptions.clear();

    // Renderer state saves are serialized through workspaceWrite. Give the
    // newest snapshot a short chance to reach disk before allowing Electron
    // to tear down the main process; the timeout guarantees quit cannot hang.
    const timeout = new Promise((resolve) => setTimeout(resolve, 2_000));
    void Promise.race([workspaceWrite.catch(() => undefined), timeout]).finally(() => app.quit());
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

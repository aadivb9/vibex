const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const path = require('node:path');
const os = require('node:os');
const pty = require('node-pty');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const isDev = !app.isPackaged && process.env.NODE_ENV === 'development';
const terminals = new Map();
const senderSubscriptions = new Map();
const TERMINAL_BUFFER_LIMIT = 1_000_000;
const WORKSPACE_STATE_VERSION = 2;
const LEGACY_WORKSPACE_STATE_VERSION = 1;
const SESSION_KINDS = new Set(['codex', 'claude', 'shell', 'server', 'git']);
const AGENT_SESSION_KINDS = new Set(['codex', 'claude']);
const AGENT_CLI_NAMES = new Set(['codex', 'claude']);
const SESSION_STATES = new Set(['starting', 'running', 'done', 'idle', 'failed', 'stopped']);
const SPLIT_DIRECTIONS = new Set(['horizontal', 'vertical']);
const PROCESS_POLL_INTERVAL_MS = 500;
let workspaceWrite = Promise.resolve();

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

function isShortString(value, maxLength = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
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
  if (value.arrangement !== 'custom' && !SPLIT_DIRECTIONS.has(value.arrangement)) return null;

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
  return null;
}

function refreshTerminalProcess(record) {
  let process;
  try {
    process = record.term.process;
  } catch {
    return;
  }

  const processName = terminalProcessName(process);
  const detectedAgentKind = agentKindForProcess(process);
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

function monitorTerminalProcess(record) {
  refreshTerminalProcess(record);
  record.processMonitor = setInterval(() => refreshTerminalProcess(record), PROCESS_POLL_INTERVAL_MS);
  record.processMonitor.unref?.();
}

function forgetTerminal(record) {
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

function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 980,
    minHeight: 680,
    title: 'Relay',
    backgroundColor: '#1b1a15',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    console.error('Renderer failed to load', { errorCode, errorDescription, validatedURL });
  });

  window.webContents.on('render-process-gone', (_event, details) => {
    console.error('Renderer process gone', details);
  });

  window.webContents.on('console-message', (details) => {
    const { level, message, lineNumber, sourceId } = details;
    if (message.includes('ResizeObserver loop completed with undelivered notifications')) return;
    if (message.includes('Electron Security Warning')) return;
    if (level === 'warning' || level === 'error') {
      console.error(`Renderer console: ${message} (${sourceId}:${lineNumber})`);
    }
  });

  if (isDev) {
    window.loadURL('http://localhost:5173');
    window.webContents.openDevTools({ mode: 'detach' });
  } else {
    window.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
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
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  shell.openExternal(parsed.toString());
  return true;
});

ipcMain.handle('workspace:choose-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
});

ipcMain.handle('system:agent-dependencies', () => agentDependencyStatus());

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

ipcMain.handle('terminal:create', (event, options = {}) => {
  const id = options.id || `pty-${Date.now()}`;
  const existing = terminals.get(id);
  if (existing) {
    subscribeTerminal(existing, event.sender);
    return publicTerminal(existing, true, true);
  }

  const cwd = options.cwd || os.homedir();
  const { file, args } = splitCommand(options.command);
  let term;
  try {
    term = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: options.cols || 80,
      rows: options.rows || 24,
      cwd,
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
      cwd,
      message: error.message,
    });
    throw error;
  }

  const baseKind = SESSION_KINDS.has(options.kind) ? options.kind : 'shell';
  const record = {
    id,
    term,
    cwd,
    shell: file,
    command: typeof options.command === 'string' ? options.command : '$SHELL',
    baseKind,
    kind: baseKind,
    rootProcess: terminalProcessName(file),
    processName: '',
    processMonitor: null,
    title: isShortString(options.title, 256) ? options.title : 'Terminal',
    sequence: 0,
    outputBuffer: '',
    subscribers: new Map(),
  };
  terminals.set(id, record);
  subscribeTerminal(record, event.sender);
  monitorTerminalProcess(record);

  term.onData((data) => {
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
  const record = terminals.get(id);
  if (!record) return null;
  subscribeTerminal(record, event.sender);
  return publicTerminal(record, true, true);
});

ipcMain.on('terminal:detach', (event, { id }) => {
  detachTerminal(terminals.get(id), event.sender.id);
});

ipcMain.on('terminal:write', (_event, { id, data }) => {
  terminals.get(id)?.term.write(data);
});

ipcMain.handle('terminal:submit', (_event, { id, text }) => {
  const record = terminals.get(id);
  if (!record) throw new Error('This terminal session is no longer running.');
  if (typeof text !== 'string' || !text.trim()) throw new Error('Cannot send an empty message.');

  // Codex and Claude Code both use interactive TUIs with bracketed-paste
  // support. Keep the full paste plus Enter in one PTY write so those input
  // events cannot race across separate renderer IPC messages.
  const normalizedText = text.replace(/\r?\n/g, '\r');
  record.term.write(`\x1b[200~${normalizedText}\x1b[201~\r`);
});

ipcMain.on('terminal:resize', (_event, { id, cols, rows }) => {
  const record = terminals.get(id);
  if (record && cols > 0 && rows > 0) record.term.resize(cols, rows);
});

ipcMain.on('terminal:kill', (_event, { id }) => {
  const record = terminals.get(id);
  if (!record) return;
  forgetTerminal(record);
  killTerminal(record.term);
});

app.whenReady().then(() => {
  buildAppMenu();
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  for (const record of Array.from(terminals.values())) {
    forgetTerminal(record);
    killTerminal(record.term);
  }
  senderSubscriptions.clear();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

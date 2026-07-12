import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import {
  RUN_TEMPLATES,
  bindTaskSession,
  cancelRun,
  createGoalRun,
  reconcileSessions,
  resolveTask,
  restoreGoalRun,
  retryTask,
  selectDispatchableTasks,
  selectRunProgress,
  type AgentProvider,
  type AgentTask,
  type GoalRun,
  type RunTemplateId,
} from './orchestration';
import '@xterm/xterm/css/xterm.css';
import './styles.css';

type SessionKind = 'codex' | 'claude' | 'shell' | 'server' | 'git';
type SessionState = 'starting' | 'running' | 'done' | 'idle' | 'failed' | 'stopped';
type AppTheme = 'blue' | 'orange';

type Session = {
  id: string;
  title: string;
  command: string;
  branch: string;
  kind: SessionKind;
  state: SessionState;
  lastActivityAt: number;
  cwd?: string;
  pid?: number;
  exitCode?: number;
};

type Pane = {
  id: string;
  sessionId: string;
};

type SplitDirection = 'horizontal' | 'vertical';
type PaneArrangement = 'custom' | SplitDirection | 'grid';
type DropZone = 'left' | 'right' | 'top' | 'bottom' | 'center';

type LayoutNode =
  | { type: 'pane'; paneId: string }
  | { type: 'split'; direction: SplitDirection; children: LayoutNode[]; weights?: number[] };

type WorkspaceSnapshot = {
  version: 1;
  workspacePath: string | null;
  sessions: Array<Omit<Session, 'pid' | 'exitCode'>>;
  panes: Pane[];
  layout: LayoutNode;
  activePane: string;
  focusMode: boolean;
  arrangement: PaneArrangement;
};

type ProjectWorkspaceSnapshot = Omit<WorkspaceSnapshot, 'version'> & {
  id: string;
};

type RelaySnapshot = {
  version: 2;
  activeWorkspaceId: string;
  workspaces: ProjectWorkspaceSnapshot[];
};

type LiveTerminal = {
  id: string;
  pid: number;
  cwd: string;
  command: string;
  kind: SessionKind;
  title: string;
};

type WorkspaceState = {
  workspacePath?: string;
  sessions: Session[];
  panes: Pane[];
  layout: LayoutNode;
  activePane: string;
  focusMode: boolean;
  arrangement: PaneArrangement;
};

type ProjectWorkspace = WorkspaceState & {
  id: string;
};

type RelayState = {
  activeWorkspaceId: string;
  workspaces: ProjectWorkspace[];
};

type PaneRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type SplitHandle = {
  id: string;
  path: number[];
  dividerIndex: number;
  direction: SplitDirection;
  rect: PaneRect;
  position: number;
  beforeWeight: number;
  afterWeight: number;
};

type PaneResizeSession = {
  pointerId: number;
  handleId: string;
  path: number[];
  dividerIndex: number;
  direction: SplitDirection;
  startPointer: number;
  splitAxisSize: number;
  minWeight: number;
  startWeights: number[];
};

type DroppedFileReference = {
  name: string;
  path: string;
};

type TerminalFileReference = {
  path: string;
  line?: number;
  endLine?: number;
  column?: number;
};

type SourcePreview = {
  path: string;
  relativePath: string;
  content: string;
  line: number;
  endLine: number;
  column: number;
};

type SourceSelection = {
  text: string;
  startLine: number;
  endLine: number;
};

type IconName =
  | 'relay'
  | 'folder'
  | 'plus'
  | 'terminal'
  | 'sparkles'
  | 'braces'
  | 'server'
  | 'git'
  | 'command'
  | 'focus'
  | 'sidebar'
  | 'columns'
  | 'rows'
  | 'grid'
  | 'pencil'
  | 'close'
  | 'grip'
  | 'chevron'
  | 'search'
  | 'send'
  | 'expand'
  | 'file'
  | 'branch'
  | 'bell'
  | 'restart'
  | 'volume'
  | 'play'
  | 'pause'
  | 'stop'
  | 'sliders'
  | 'question';

type Launcher = {
  kind: SessionKind;
  title: string;
  command: string;
  description: string;
  icon: IconName;
  dependency?: 'codex' | 'claude';
};

type AgentDependencies = Record<'codex' | 'claude', { available: boolean; executable: string | null }>;

type CommandCenterResult =
  | { id: string; type: 'launcher'; launcher: Launcher }
  | { id: string; type: 'session'; session: Session };

type CommandCenterGroup = {
  id: 'start' | 'sessions';
  label: string;
  results: CommandCenterResult[];
};

type SessionGroupKey = 'needs-input' | 'failed' | 'working' | 'other';

type SessionGroup = {
  key: SessionGroupKey;
  label: string;
  sessions: Session[];
};

type ShortcutItem = {
  keys: string[];
  description: string;
};

type ShortcutGroup = {
  label: string;
  items: ShortcutItem[];
};

const AGENT_READY_IDLE_MS = 3200;
// Screen changes this soon after a local keystroke are treated as the echo of
// typing, not agent output, so they must not flip a settled session back to
// "Running".
const LOCAL_ECHO_GRACE_MS = 1500;
const DEFAULT_TERMINAL_FONT_SIZE = 13;
const MIN_TERMINAL_FONT_SIZE = 9;
const MAX_TERMINAL_FONT_SIZE = 22;
const MAX_PROMPT_LENGTH = 100_000;
const FONT_SIZE_STORAGE_KEY = 'relay.fontSize';
const THEME_STORAGE_KEY = 'relay.theme';
const WORKSPACE_STORAGE_KEY = 'relay.workspace';
const RUNS_STORAGE_KEY = 'relay.goalRuns';
const RAIL_COLLAPSED_STORAGE_KEY = 'relay.railCollapsed';
const COLLAPSED_GROUPS_STORAGE_KEY = 'relay.collapsedSessionGroups';
const NOTIFICATIONS_STORAGE_KEY = 'relay.agentNotifications';
const SPEECH_RATE_STORAGE_KEY = 'relay.speechRate';
const SPEECH_VOICE_STORAGE_KEY = 'relay.speechVoice';
const SPEECH_OWNER_EVENT = 'relay:speech-owner';
const DEFAULT_SPEECH_RATE = 1;
const MIN_SPEECH_RATE = 0.75;
const MAX_SPEECH_RATE = 1.75;
const MAX_SPEECH_CHARACTERS = 50_000;
const SPEECH_CHUNK_SIZE = 320;
const WORKSPACE_STATE_VERSION = 2;
const PANE_GAP_PX = 12;
const MIN_PANE_WIDTH_PX = 220;
const MIN_PANE_HEIGHT_PX = 140;
const KEYBOARD_RESIZE_STEP = 0.025;
const agentKinds = new Set<SessionKind>(['codex', 'claude']);
const CODEX_BUSY_TITLE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s/;
const CLAUDE_BUSY_SCREEN = /esc to interrupt/i;
const SOURCE_FILE_REFERENCE_PATTERN =
  /(?:^|[\s([{<"'`])((?:\/|\.{1,2}\/|~\/)?(?:[\w@.+-]+\/)*[\w@.+-]+\.(?:jsonc?|[cm]?[jt]sx?|ya?ml|toml|mdx?|css|scss|sass|less|html?|vue|svelte|py|rb|rs|go|java|kt|kts|swift|c|cc|cpp|cxx|h|hh|hpp|hxx|cs|php|sh|bash|zsh|fish|sql|graphql|gql|proto|xml|ini|env|txt))(?:(?::(\d+)(?::(\d+))?(?:-(\d+))?)|(?:#L(\d+)(?:-L?(\d+))?))?(?=$|[\s)\]}>,”"'`;,.!?])/gi;

function storedFontSize(): number {
  try {
    const value = Number(window.localStorage.getItem(FONT_SIZE_STORAGE_KEY));
    if (Number.isFinite(value) && value >= MIN_TERMINAL_FONT_SIZE && value <= MAX_TERMINAL_FONT_SIZE) {
      return value;
    }
  } catch {
    // Storage can be unavailable; fall back to the default size.
  }
  return DEFAULT_TERMINAL_FONT_SIZE;
}

function storedTheme(): AppTheme {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === 'blue' ? 'blue' : 'orange';
  } catch {
    return 'orange';
  }
}

function storedRailCollapsed(): boolean {
  try {
    return window.localStorage.getItem(RAIL_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function storedCollapsedSessionGroups(): Set<SessionGroupKey> {
  try {
    const value = JSON.parse(window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(value)) return new Set();
    const validGroups = new Set<SessionGroupKey>(['needs-input', 'failed', 'working', 'other']);
    return new Set(value.filter((key): key is SessionGroupKey => validGroups.has(key)));
  } catch {
    return new Set();
  }
}

function storedGoalRuns(): GoalRun[] {
  try {
    const value = JSON.parse(window.localStorage.getItem(RUNS_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.flatMap((candidate) => {
      const run = restoreGoalRun(candidate);
      return run ? [run] : [];
    });
  } catch {
    return [];
  }
}

function terminalTheme(appTheme: AppTheme, kind: SessionKind) {
  const isClaude = kind === 'claude';
  const isCodex = kind === 'codex';
  const isWarm = appTheme === 'orange';
  const orangeAccent = isClaude || (!isCodex && appTheme === 'orange');
  const accent = isClaude ? '#f29a5a' : isCodex ? '#4fb0ff' : orangeAccent ? '#f29a5a' : '#4b95f8';
  return {
    background: isWarm ? '#191816' : '#1a1d23',
    foreground: isWarm ? '#e8e3d9' : '#d6dbe4',
    cursor: accent,
    cursorAccent: orangeAccent ? '#27150b' : '#0a1626',
    selectionBackground: orangeAccent ? '#694025' : '#28547d',
    selectionForeground: isWarm ? '#f2eee5' : '#eef4fc',
    black: isWarm ? '#23211e' : '#21252d', red: '#f16a63', green: '#23d18b', yellow: '#e2b93b', blue: accent,
    magenta: '#c586c0', cyan: '#29b8db', white: isWarm ? '#d0cabf' : '#d6dbe4', brightBlack: isWarm ? '#8f887d' : '#6d7480',
    brightRed: '#ff7b73', brightGreen: '#3fe0a0', brightYellow: '#ecd08a',
    brightBlue: orangeAccent ? '#ffb477' : '#68a7fb', brightMagenta: '#d7a0d5',
    brightCyan: '#4fd6f5', brightWhite: isWarm ? '#f2eee5' : '#eef4fc',
  };
}

function storedSpeechRate(): number {
  try {
    const value = Number(window.localStorage.getItem(SPEECH_RATE_STORAGE_KEY));
    if (Number.isFinite(value) && value >= MIN_SPEECH_RATE && value <= MAX_SPEECH_RATE) {
      return value;
    }
  } catch {
    // Storage is optional; speech still works with the default speed.
  }
  return DEFAULT_SPEECH_RATE;
}

function storedSpeechVoice(): string {
  try {
    return window.localStorage.getItem(SPEECH_VOICE_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

const launchers: Launcher[] = [
  {
    kind: 'shell',
    title: 'Shell',
    command: '$SHELL',
    description: 'Open an interactive local shell',
    icon: 'terminal',
  },
  {
    kind: 'codex',
    title: 'Codex',
    command: 'codex',
    description: 'Start an OpenAI coding agent',
    icon: 'sparkles',
    dependency: 'codex',
  },
  {
    kind: 'claude',
    title: 'Claude Code',
    command: 'claude',
    description: 'Start a Claude coding agent',
    icon: 'braces',
    dependency: 'claude',
  },
  {
    kind: 'server',
    title: 'Dev server',
    command: 'npm run dev',
    description: 'Run the project development server',
    icon: 'server',
  },
  {
    kind: 'git',
    title: 'Git status',
    command: 'git status --short',
    description: 'Inspect the current working tree',
    icon: 'git',
  },
];

function baseSessionKind(command: string, fallback: SessionKind): SessionKind {
  return launchers.find((launcher) => launcher.command === command)?.kind ?? fallback;
}

const stateLabel: Record<SessionState, string> = {
  starting: 'Starting',
  running: 'Live',
  done: 'Ready',
  idle: 'Idle',
  failed: 'Failed',
  stopped: 'Stopped',
};

const kindLabel: Record<SessionKind, string> = {
  codex: 'Codex agent',
  claude: 'Claude agent',
  shell: 'Local shell',
  server: 'Dev server',
  git: 'Git task',
};

const kindIcon: Record<SessionKind, IconName> = {
  codex: 'sparkles',
  claude: 'braces',
  shell: 'terminal',
  server: 'server',
  git: 'git',
};

const MOD_KEY = /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? '⌘' : 'Ctrl';
const shortcutGroups: ShortcutGroup[] = [
  {
    label: 'Workspace',
    items: [
      { keys: [MOD_KEY, 'K'], description: 'Open the command center' },
      { keys: [MOD_KEY, 'B'], description: 'Toggle the workspace rail' },
      { keys: [MOD_KEY, '/'], description: 'Show keyboard shortcuts' },
      { keys: [MOD_KEY, '1-9'], description: 'Jump to a session in the rail' },
      { keys: ['Esc'], description: 'Exit focus mode or close the current overlay' },
    ],
  },
  {
    label: 'Panes',
    items: [
      { keys: [MOD_KEY, 'T'], description: 'Open a new shell pane' },
      { keys: [MOD_KEY, '['], description: 'Go to the previous pane' },
      { keys: [MOD_KEY, ']'], description: 'Go to the next pane' },
      { keys: [MOD_KEY, 'Shift', 'W'], description: 'Close the active session' },
      { keys: [MOD_KEY, 'Shift', 'F'], description: 'Toggle focus mode' },
      { keys: [MOD_KEY, 'Shift', 'G'], description: 'Balance panes into a grid' },
    ],
  },
  {
    label: 'Terminal',
    items: [
      { keys: [MOD_KEY, 'F'], description: 'Find in the active terminal' },
      { keys: [MOD_KEY, '+'], description: 'Increase terminal font size' },
      { keys: [MOD_KEY, '-'], description: 'Decrease terminal font size' },
      { keys: [MOD_KEY, '0'], description: 'Reset terminal font size' },
    ],
  },
  {
    label: 'Agent Composer',
    items: [
      { keys: ['Enter'], description: 'Send the inline prompt' },
      { keys: ['Shift', 'Enter'], description: 'Insert a newline in the inline prompt' },
      { keys: [MOD_KEY, 'Shift', 'E'], description: 'Expand the prompt editor' },
      { keys: [MOD_KEY, 'Enter'], description: 'Send from the expanded editor' },
    ],
  },
];

const iconContent: Record<IconName, React.ReactNode> = {
  relay: (
    <>
      <path d="M3.75 8.75 8.75 12 12 6.25 15.25 12 20.25 8.75" strokeWidth="2.8" />
      <path d="M3.75 15.25 8.75 12 12 17.75 15.25 12 20.25 15.25" strokeWidth="2.8" />
    </>
  ),
  folder: <path d="M3.5 6.5h6l2 2h9v9.5a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18Z" />,
  plus: (
    <>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </>
  ),
  terminal: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="m7 9 3 3-3 3" />
      <path d="M12.5 15h4" />
    </>
  ),
  sparkles: (
    <>
      <path d="M12 3.5c.65 3.25 2.25 4.85 5.5 5.5-3.25.65-4.85 2.25-5.5 5.5-.65-3.25-2.25-4.85-5.5-5.5 3.25-.65 4.85-2.25 5.5-5.5Z" />
      <path d="M18.5 14.5c.3 1.55 1.05 2.3 2.5 2.5-1.45.3-2.2 1.05-2.5 2.5-.3-1.45-1.05-2.2-2.5-2.5 1.45-.2 2.2-.95 2.5-2.5Z" />
    </>
  ),
  braces: (
    <>
      <path d="M9 4.5H7.5A1.5 1.5 0 0 0 6 6v3.5c0 1.5-.75 2.5-2 2.5 1.25 0 2 1 2 2.5V18a1.5 1.5 0 0 0 1.5 1.5H9" />
      <path d="M15 4.5h1.5A1.5 1.5 0 0 1 18 6v3.5c0 1.5.75 2.5 2 2.5-1.25 0-2 1-2 2.5V18a1.5 1.5 0 0 1-1.5 1.5H15" />
    </>
  ),
  server: (
    <>
      <rect x="4" y="4.5" width="16" height="6" rx="1.5" />
      <rect x="4" y="13.5" width="16" height="6" rx="1.5" />
      <path d="M7.5 7.5h.01M7.5 16.5h.01M11 7.5h5.5M11 16.5h5.5" />
    </>
  ),
  git: (
    <>
      <circle cx="7" cy="5" r="2" />
      <circle cx="17" cy="8" r="2" />
      <circle cx="7" cy="19" r="2" />
      <path d="M7 7v10M9 9.5c4 0 4-1.5 6-1.5" />
    </>
  ),
  command: (
    <path d="M9 7V5.75A2.75 2.75 0 1 0 6.25 8.5H18A2.75 2.75 0 1 0 15.25 5.75v12.5A2.75 2.75 0 1 0 18 15.5H6.25A2.75 2.75 0 1 0 9 18.25Z" />
  ),
  focus: (
    <>
      <path d="M8.5 4H5.75A1.75 1.75 0 0 0 4 5.75V8.5M15.5 4h2.75A1.75 1.75 0 0 1 20 5.75V8.5M20 15.5v2.75A1.75 1.75 0 0 1 18.25 20H15.5M8.5 20H5.75A1.75 1.75 0 0 1 4 18.25V15.5" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  sidebar: (
    <>
      <rect x="3.5" y="4" width="17" height="16" rx="2" />
      <path d="M9 4v16" />
      <path d="M6.25 8h.01M6.25 12h.01M6.25 16h.01" />
    </>
  ),
  columns: (
    <>
      <rect x="3.5" y="4" width="17" height="16" rx="2" />
      <path d="M12 4v16" />
    </>
  ),
  rows: (
    <>
      <rect x="3.5" y="4" width="17" height="16" rx="2" />
      <path d="M3.5 12h17" />
    </>
  ),
  grid: (
    <>
      <rect x="4.5" y="4.5" width="5.5" height="5.5" rx="0.75" />
      <rect x="14" y="4.5" width="5.5" height="5.5" rx="0.75" />
      <rect x="4.5" y="14" width="5.5" height="5.5" rx="0.75" />
      <rect x="14" y="14" width="5.5" height="5.5" rx="0.75" />
    </>
  ),
  pencil: (
    <>
      <path d="m14.5 5.5 4 4" />
      <path d="m5 19 1-4 9.75-9.75a1.75 1.75 0 0 1 2.5 0l.5.5a1.75 1.75 0 0 1 0 2.5L9 18Z" />
    </>
  ),
  close: (
    <>
      <path d="m7 7 10 10" />
      <path d="M17 7 7 17" />
    </>
  ),
  grip: <path d="M8 6h.01M8 12h.01M8 18h.01M16 6h.01M16 12h.01M16 18h.01" />,
  chevron: <path d="m9 6 6 6-6 6" />,
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m15.5 15.5 4.5 4.5" />
    </>
  ),
  send: (
    <>
      <path d="M12 19V5" />
      <path d="m6.5 10.5 5.5-5.5 5.5 5.5" />
    </>
  ),
  expand: (
    <>
      <path d="M14 4h6v6M10 20H4v-6" />
      <path d="m20 4-6 6M4 20l6-6" />
    </>
  ),
  file: (
    <>
      <path d="M6 3.5h7l5 5V20.5H6Z" />
      <path d="M13 3.5v5h5" />
    </>
  ),
  branch: (
    <>
      <circle cx="7" cy="6" r="2" />
      <circle cx="17" cy="8" r="2" />
      <circle cx="7" cy="18" r="2" />
      <path d="M7 8v8M9 11c4 0 4-3 6-3" />
    </>
  ),
  bell: (
    <>
      <path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 7h18s-3 0-3-7" />
      <path d="M10 20h4" />
    </>
  ),
  restart: (
    <>
      <path d="M5.25 12a6.75 6.75 0 1 0 1.98-4.77" />
      <path d="M5.5 3.75V7.5h3.75" />
    </>
  ),
  volume: (
    <>
      <path d="M5 10v4h3l4 3.5v-11L8 10Z" />
      <path d="M15.5 9a4.25 4.25 0 0 1 0 6" />
      <path d="M18 6.5a7.75 7.75 0 0 1 0 11" />
    </>
  ),
  play: <path d="m8 5 11 7-11 7Z" />,
  pause: (
    <>
      <path d="M8.5 6v12" />
      <path d="M15.5 6v12" />
    </>
  ),
  stop: <rect x="6.5" y="6.5" width="11" height="11" rx="1" />,
  sliders: (
    <>
      <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="8" cy="17" r="2" />
    </>
  ),
  question: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.75 9.25a2.4 2.4 0 1 1 3.2 2.27c-.65.26-.95.73-.95 1.48v.4M12 17h.01" />
    </>
  ),
};

function Icon({ name, size = 16, className = '' }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {iconContent[name]}
    </svg>
  );
}

function pathName(path?: string) {
  if (!path) return 'Choose a folder';
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function compactPath(path?: string) {
  if (!path) return 'Home directory';
  const parts = path.split(/[\\/]/).filter(Boolean);
  const homeRoot = parts[0] === 'Users' || parts[0] === 'home';
  if (homeRoot && parts.length >= 2) {
    return parts.length === 2 ? '~' : `~/${parts.slice(2).join('/')}`;
  }
  if (parts.length <= 3) return path;
  return `…/${parts.slice(-3).join('/')}`;
}

function isAgentSession(session: Session) {
  return agentKinds.has(session.kind);
}

function hasFinderItems(dataTransfer: DataTransfer) {
  return Array.from(dataTransfer.types).includes('Files');
}

function quotePathForTerminal(filePath: string) {
  if (/^Win/i.test(navigator.platform)) {
    return `'${filePath.replace(/'/g, "''")}'`;
  }
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(filePath)) return filePath;
  return `'${filePath.replace(/'/g, `'\\''`)}'`;
}

function terminalFileReferences(line: string) {
  const references: Array<TerminalFileReference & { start: number; length: number; text: string }> = [];
  for (const match of line.matchAll(SOURCE_FILE_REFERENCE_PATTERN)) {
    const path = match[1];
    if (!path || match.index === undefined) continue;
    const referenceOffset = match[0].lastIndexOf(path);
    const text = match[0].slice(referenceOffset);
    const lineNumber = Number(match[2] || match[5]) || undefined;
    const column = Number(match[3]) || undefined;
    const endLine = Number(match[4] || match[6]) || lineNumber;
    references.push({
      path,
      ...(lineNumber ? { line: lineNumber } : {}),
      ...(endLine ? { endLine } : {}),
      ...(column ? { column } : {}),
      start: match.index + referenceOffset,
      length: text.length,
      text,
    });
  }
  return references;
}

function sourceLanguage(path: string) {
  const extension = path.split('.').at(-1)?.toLowerCase() ?? '';
  const aliases: Record<string, string> = {
    ts: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    jsx: 'jsx',
    py: 'python',
    rb: 'ruby',
    rs: 'rust',
    sh: 'shell',
    yml: 'yaml',
  };
  return aliases[extension] ?? extension;
}

function sessionStatusLabel(session?: Session) {
  if (!session) return stateLabel.idle;
  if (session.state === 'running' && isAgentSession(session)) return 'Working';
  if (session.state === 'done') {
    return session.exitCode === undefined && isAgentSession(session) ? 'Needs input' : 'Finished';
  }
  return stateLabel[session.state];
}

function sessionGroupKey(session: Session): SessionGroupKey {
  if (session.state === 'failed') return 'failed';
  if (isAgentSession(session) && session.state === 'done' && session.exitCode === undefined) {
    return 'needs-input';
  }
  if (isAgentSession(session) && (session.state === 'running' || session.state === 'starting')) {
    return 'working';
  }
  return 'other';
}

function relativeActivityLabel(timestamp: number, now: number) {
  const elapsedSeconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (elapsedSeconds < 10) return 'now';
  if (elapsedSeconds < 60) return `${elapsedSeconds}s`;
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) return `${elapsedMinutes}m`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}h`;
  const elapsedDays = Math.floor(elapsedHours / 24);
  return `${elapsedDays}d`;
}

function activityDateLabel(timestamp: number) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(timestamp);
}

function commandResultUnavailable(
  result: CommandCenterResult,
  dependencies: AgentDependencies | null,
) {
  if (result.type !== 'launcher' || !result.launcher.dependency) return false;
  return dependencies?.[result.launcher.dependency].available === false;
}

function storedNotificationPreference() {
  try {
    return (
      window.localStorage.getItem(NOTIFICATIONS_STORAGE_KEY) === 'true' &&
      'Notification' in window &&
      Notification.permission === 'granted'
    );
  } catch {
    return false;
  }
}

function terminalScreenSnapshot(terminal: Terminal) {
  const buffer = terminal.buffer.active;
  const firstLine = Math.max(0, buffer.baseY);
  const lastLine = Math.min(buffer.length, firstLine + terminal.rows);
  const lines: string[] = [];

  for (let index = firstLine; index < lastLine; index += 1) {
    lines.push(buffer.getLine(index)?.translateToString(true) ?? '');
  }

  return lines.join('\n').trimEnd();
}

function terminalTitleShowsAgentWorking(kind: SessionKind, title: string) {
  // Codex keeps its title prefixed with a braille spinner for the entire turn,
  // including quiet model and tool waits. The visible terminal buffer can be
  // unchanged during those waits, so the title is the stronger busy signal.
  return kind === 'codex' && CODEX_BUSY_TITLE.test(title);
}

function terminalScreenShowsAgentWorking(kind: SessionKind, screen: string) {
  // Claude Code keeps an "esc to interrupt" hint on the visible screen for
  // the whole turn, including quiet thinking and tool waits where nothing
  // redraws. While that hint is visible the agent is mid-turn, no matter how
  // long the screen has been static.
  return kind === 'claude' && CLAUDE_BUSY_SCREEN.test(screen);
}

function createSession(kind: SessionKind, title: string, command: string, cwd?: string): Session {
  const id = `${kind}-${crypto.randomUUID()}`;
  return {
    id,
    title,
    command,
    branch: 'local',
    kind,
    state: 'starting',
    lastActivityAt: Date.now(),
    cwd,
  };
}

function nextSessionTitle(launcher: Launcher, sessions: Session[]) {
  const existingTitles = new Set(
    sessions
      .filter((session) => baseSessionKind(session.command, session.kind) === launcher.kind)
      .map((session) => session.title),
  );
  let suffix = 1;
  while (existingTitles.has(`${launcher.title} ${suffix}`)) suffix += 1;
  return `${launcher.title} ${suffix}`;
}

function paneNode(paneId: string): LayoutNode {
  return { type: 'pane', paneId };
}

function layoutContainsPane(node: LayoutNode, paneId: string): boolean {
  if (node.type === 'pane') return node.paneId === paneId;
  return node.children.some((child) => layoutContainsPane(child, paneId));
}

function normalizedWeights(weights: number[] | undefined, count: number): number[] {
  const hasValidWeights =
    weights?.length === count &&
    weights.every((weight) => Number.isFinite(weight) && weight > 0);
  const values = hasValidWeights ? weights : Array.from({ length: count }, () => 1);
  const total = values.reduce((sum, weight) => sum + weight, 0);
  return values.map((weight) => weight / total);
}

function splitWeights(node: Extract<LayoutNode, { type: 'split' }>): number[] {
  return normalizedWeights(node.weights, node.children.length);
}

function normalizeLayout(node: LayoutNode): LayoutNode {
  if (node.type === 'pane') return node;

  const sourceWeights = splitWeights(node);
  const children: LayoutNode[] = [];
  const weights: number[] = [];

  node.children.forEach((child, index) => {
    const normalized = normalizeLayout(child);
    const sourceWeight = sourceWeights[index];

    if (normalized.type === 'split' && normalized.direction === node.direction) {
      const nestedWeights = splitWeights(normalized);
      normalized.children.forEach((nestedChild, nestedIndex) => {
        children.push(nestedChild);
        weights.push(sourceWeight * nestedWeights[nestedIndex]);
      });
      return;
    }

    children.push(normalized);
    weights.push(sourceWeight);
  });

  if (children.length === 1) return children[0];
  return {
    type: 'split',
    direction: node.direction,
    children,
    weights: normalizedWeights(weights, children.length),
  };
}

function removePaneFromLayout(node: LayoutNode, paneId: string): LayoutNode | null {
  if (node.type === 'pane') return node.paneId === paneId ? null : node;

  const sourceWeights = splitWeights(node);
  const remaining = node.children
    .map((child, index) => ({
      child: removePaneFromLayout(child, paneId),
      weight: sourceWeights[index],
    }))
    .filter((item): item is { child: LayoutNode; weight: number } => item.child !== null);
  const children = remaining.map((item) => item.child);

  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  return normalizeLayout({
    type: 'split',
    direction: node.direction,
    children,
    weights: remaining.map((item) => item.weight),
  });
}

function insertPaneAtTarget(
  node: LayoutNode,
  targetPaneId: string,
  newPaneId: string,
  direction: SplitDirection,
  beforeTarget: boolean,
): LayoutNode {
  if (node.type === 'pane') {
    if (node.paneId !== targetPaneId) return node;
    const added = paneNode(newPaneId);
    return {
      type: 'split',
      direction,
      children: beforeTarget ? [added, node] : [node, added],
    };
  }

  const children = node.children.map((child) =>
    layoutContainsPane(child, targetPaneId)
      ? insertPaneAtTarget(child, targetPaneId, newPaneId, direction, beforeTarget)
      : child,
  );
  return normalizeLayout({ ...node, children });
}

function swapPanePositions(node: LayoutNode, firstPaneId: string, secondPaneId: string): LayoutNode {
  if (node.type === 'pane') {
    if (node.paneId === firstPaneId) return paneNode(secondPaneId);
    if (node.paneId === secondPaneId) return paneNode(firstPaneId);
    return node;
  }
  return { ...node, children: node.children.map((child) => swapPanePositions(child, firstPaneId, secondPaneId)) };
}

function movePaneInLayout(
  layout: LayoutNode,
  draggedPaneId: string,
  targetPaneId: string,
  zone: DropZone,
): LayoutNode {
  if (draggedPaneId === targetPaneId) return layout;
  if (zone === 'center') return swapPanePositions(layout, draggedPaneId, targetPaneId);

  const withoutDragged = removePaneFromLayout(layout, draggedPaneId);
  if (!withoutDragged || !layoutContainsPane(withoutDragged, targetPaneId)) return layout;

  const direction: SplitDirection = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
  const beforeTarget = zone === 'left' || zone === 'top';
  return insertPaneAtTarget(withoutDragged, targetPaneId, draggedPaneId, direction, beforeTarget);
}

function tiledLayout(paneIds: string[], direction: SplitDirection): LayoutNode {
  if (paneIds.length === 1) return paneNode(paneIds[0]);
  return { type: 'split', direction, children: paneIds.map(paneNode) };
}

function balancedGridLayout(paneIds: string[]): LayoutNode {
  if (paneIds.length <= 1) return paneNode(paneIds[0]!);

  const columns = Math.ceil(Math.sqrt(paneIds.length));
  const gridColumns: LayoutNode[] = [];
  const panesPerColumn = Math.floor(paneIds.length / columns);
  const columnsWithOneExtraPane = paneIds.length % columns;
  let nextPaneIndex = 0;

  for (let columnIndex = 0; columnIndex < columns; columnIndex += 1) {
    const columnSize = panesPerColumn + (columnIndex < columnsWithOneExtraPane ? 1 : 0);
    const columnPanes = paneIds.slice(nextPaneIndex, nextPaneIndex + columnSize).map(paneNode);
    nextPaneIndex += columnSize;
    if (columnPanes.length === 0) continue;
    gridColumns.push(
      columnPanes.length === 1 ? columnPanes[0] : { type: 'split', direction: 'vertical', children: columnPanes },
    );
  }

  return gridColumns.length === 1
    ? gridColumns[0]
    : { type: 'split', direction: 'horizontal', children: gridColumns };
}

function paneIdsInLayout(node: LayoutNode): string[] {
  if (node.type === 'pane') return [node.paneId];
  return node.children.flatMap(paneIdsInLayout);
}

function layoutNodeAtPath(node: LayoutNode, path: number[]): LayoutNode | null {
  let current = node;
  for (const index of path) {
    if (current.type !== 'split' || !current.children[index]) return null;
    current = current.children[index];
  }
  return current;
}

function updateSplitWeightsAtPath(
  node: LayoutNode,
  path: number[],
  weights: number[],
): LayoutNode {
  if (path.length === 0) {
    if (node.type !== 'split' || weights.length !== node.children.length) return node;
    return { ...node, weights: normalizedWeights(weights, node.children.length) };
  }
  if (node.type !== 'split') return node;

  const [childIndex, ...remainingPath] = path;
  if (!node.children[childIndex]) return node;
  return {
    ...node,
    children: node.children.map((child, index) =>
      index === childIndex
        ? updateSplitWeightsAtPath(child, remainingPath, weights)
        : child,
    ),
  };
}

function resizeSplitDivider(
  layout: LayoutNode,
  path: number[],
  dividerIndex: number,
  delta: number,
  minWeight: number,
): LayoutNode {
  const node = layoutNodeAtPath(layout, path);
  if (node?.type !== 'split' || !node.children[dividerIndex + 1]) return layout;

  const weights = splitWeights(node);
  const pairTotal = weights[dividerIndex] + weights[dividerIndex + 1];
  const constrainedMinimum = Math.min(minWeight, pairTotal / 2);
  const nextBefore = Math.min(
    pairTotal - constrainedMinimum,
    Math.max(constrainedMinimum, weights[dividerIndex] + delta),
  );
  weights[dividerIndex] = nextBefore;
  weights[dividerIndex + 1] = pairTotal - nextBefore;
  return updateSplitWeightsAtPath(layout, path, weights);
}

function balanceSplitDivider(
  layout: LayoutNode,
  path: number[],
  dividerIndex: number,
): LayoutNode {
  const node = layoutNodeAtPath(layout, path);
  if (node?.type !== 'split' || !node.children[dividerIndex + 1]) return layout;

  const weights = splitWeights(node);
  const balancedWeight = (weights[dividerIndex] + weights[dividerIndex + 1]) / 2;
  weights[dividerIndex] = balancedWeight;
  weights[dividerIndex + 1] = balancedWeight;
  return updateSplitWeightsAtPath(layout, path, weights);
}

function getLayoutGeometry(layout: LayoutNode): {
  paneRects: Map<string, PaneRect>;
  splitHandles: SplitHandle[];
} {
  const paneRects = new Map<string, PaneRect>();
  const splitHandles: SplitHandle[] = [];

  const visit = (node: LayoutNode, rect: PaneRect, path: number[]) => {
    if (node.type === 'pane') {
      paneRects.set(node.paneId, rect);
      return;
    }

    const weights = splitWeights(node);
    let offset = 0;
    node.children.forEach((child, index) => {
      const weight = weights[index];
      let childRect: PaneRect;
      if (node.direction === 'horizontal') {
        childRect = {
          ...rect,
          x: rect.x + rect.width * offset,
          width: rect.width * weight,
        };
      } else {
        childRect = {
          ...rect,
          y: rect.y + rect.height * offset,
          height: rect.height * weight,
        };
      }

      visit(child, childRect, [...path, index]);
      offset += weight;

      if (index < node.children.length - 1) {
        splitHandles.push({
          id: ['split', path.join('-') || 'root', index].join(':'),
          path,
          dividerIndex: index,
          direction: node.direction,
          rect,
          position:
            node.direction === 'horizontal'
              ? rect.x + rect.width * offset
              : rect.y + rect.height * offset,
          beforeWeight: weight,
          afterWeight: weights[index + 1],
        });
      }
    });
  };

  visit(layout, { x: 0, y: 0, width: 100, height: 100 }, []);
  return { paneRects, splitHandles };
}

function splitHandleStyle(handle: SplitHandle): React.CSSProperties {
  const hitArea = 16;
  const halfGap = PANE_GAP_PX / 2;

  if (handle.direction === 'horizontal') {
    return {
      left: 'calc(' + handle.position + '% - ' + hitArea / 2 + 'px)',
      top: 'calc(' + handle.rect.y + '% + ' + halfGap + 'px)',
      width: hitArea,
      height: 'calc(' + handle.rect.height + '% - ' + PANE_GAP_PX + 'px)',
    };
  }

  return {
    left: 'calc(' + handle.rect.x + '% + ' + halfGap + 'px)',
    top: 'calc(' + handle.position + '% - ' + hitArea / 2 + 'px)',
    width: 'calc(' + handle.rect.width + '% - ' + PANE_GAP_PX + 'px)',
    height: hitArea,
  };
}

function paneRectStyle(rect: PaneRect): React.CSSProperties {
  const halfGap = PANE_GAP_PX / 2;

  return {
    left: `calc(${rect.x}% + ${halfGap}px)`,
    top: `calc(${rect.y}% + ${halfGap}px)`,
    width: `calc(${rect.width}% - ${halfGap * 2}px)`,
    height: `calc(${rect.height}% - ${halfGap * 2}px)`,
  };
}

function dropZoneForPointer(event: React.DragEvent<HTMLElement>): DropZone {
  const bounds = event.currentTarget.getBoundingClientRect();
  const x = (event.clientX - bounds.left) / bounds.width - 0.5;
  const y = (event.clientY - bounds.top) / bounds.height - 0.5;

  if (Math.abs(x) < 0.18 && Math.abs(y) < 0.18) return 'center';
  if (Math.abs(x) > Math.abs(y)) return x < 0 ? 'left' : 'right';
  return y < 0 ? 'top' : 'bottom';
}

function createInitialState(cwd?: string): WorkspaceState {
  const session = createSession('shell', 'Shell 1', '$SHELL', cwd);
  const pane = { id: 'pane-1', sessionId: session.id };
  return {
    workspacePath: cwd,
    sessions: [session],
    panes: [pane],
    layout: paneNode(pane.id),
    activePane: pane.id,
    focusMode: false,
    arrangement: 'custom',
  };
}

function createProjectWorkspace(cwd?: string, id = `workspace-${crypto.randomUUID()}`): ProjectWorkspace {
  return {
    id,
    ...createInitialState(cwd),
  };
}

function restoreWorkspace(
  snapshot: WorkspaceSnapshot | ProjectWorkspaceSnapshot | null,
  liveTerminals: LiveTerminal[],
  fallbackWorkspace?: string,
): WorkspaceState {
  const liveById = new Map(liveTerminals.map((terminal) => [terminal.id, terminal]));

  if (snapshot) {
    return {
      workspacePath: snapshot.workspacePath ?? undefined,
      sessions: snapshot.sessions.map((session) => {
        const live = liveById.get(session.id);
        if (!live) {
          return {
            ...session,
            // Agent detection is intentionally dynamic: a plain shell becomes
            // Codex/Claude while one of those CLIs owns its foreground process.
            // A process cannot survive a full app quit, so restore the launcher's
            // semantic kind instead of persisting that transient detection.
            kind: baseSessionKind(session.command, session.kind),
            state: 'stopped',
            lastActivityAt: session.lastActivityAt ?? Date.now(),
            pid: undefined,
            exitCode: undefined,
          };
        }
        const kind = live.kind ?? session.kind;
        const state = session.state === 'done' && agentKinds.has(kind) ? 'done' : 'running';
        return {
          ...session,
          kind,
          state,
          lastActivityAt: session.lastActivityAt ?? Date.now(),
          pid: live.pid,
          cwd: live.cwd || session.cwd,
        };
      }),
      panes: snapshot.panes,
      layout: normalizeLayout(snapshot.layout),
      activePane: snapshot.activePane,
      focusMode: snapshot.focusMode,
      arrangement: snapshot.arrangement,
    };
  }

  if (liveTerminals.length > 0) {
    const sessions: Session[] = liveTerminals.map((terminal) => ({
      id: terminal.id,
      title: terminal.title,
      command: terminal.command,
      branch: 'local',
      kind: terminal.kind,
      state: 'running',
      lastActivityAt: Date.now(),
      cwd: terminal.cwd,
      pid: terminal.pid,
    }));
    const panes = sessions.map((session) => ({ id: `pane-${crypto.randomUUID()}`, sessionId: session.id }));
    return {
      workspacePath: fallbackWorkspace,
      sessions,
      panes,
      layout: tiledLayout(
        panes.map((pane) => pane.id),
        'horizontal',
      ),
      activePane: panes[0].id,
      focusMode: false,
      arrangement: 'horizontal',
    };
  }

  return createInitialState(fallbackWorkspace);
}

function restoreRelayState(
  snapshot: RelaySnapshot | WorkspaceSnapshot | null,
  liveTerminals: LiveTerminal[],
  fallbackWorkspace?: string,
): RelayState {
  if (snapshot?.version === WORKSPACE_STATE_VERSION && snapshot.workspaces.length > 0) {
    const workspaces = snapshot.workspaces.map((workspace) => ({
      id: workspace.id,
      ...restoreWorkspace(workspace, liveTerminals, workspace.workspacePath ?? undefined),
    }));
    const activeWorkspaceId = workspaces.some((workspace) => workspace.id === snapshot.activeWorkspaceId)
      ? snapshot.activeWorkspaceId
      : workspaces[0].id;
    return { activeWorkspaceId, workspaces };
  }

  if (snapshot?.version === 1) {
    const workspace = {
      id: `workspace-${crypto.randomUUID()}`,
      ...restoreWorkspace(snapshot, liveTerminals, fallbackWorkspace),
    };
    return { activeWorkspaceId: workspace.id, workspaces: [workspace] };
  }

  const workspace = {
    id: `workspace-${crypto.randomUUID()}`,
    ...restoreWorkspace(null, liveTerminals, fallbackWorkspace),
  };
  return { activeWorkspaceId: workspace.id, workspaces: [workspace] };
}

function projectWorkspaceSnapshot(state: ProjectWorkspace): ProjectWorkspaceSnapshot {
  return {
    id: state.id,
    workspacePath: state.workspacePath ?? null,
    sessions: state.sessions.map(({ pid: _pid, exitCode: _exitCode, ...session }) => session),
    panes: state.panes,
    layout: state.layout,
    activePane: state.activePane,
    focusMode: state.focusMode,
    arrangement: state.arrangement,
  };
}

function relaySnapshot(workspaces: ProjectWorkspace[], activeWorkspaceId: string): RelaySnapshot {
  return {
    version: WORKSPACE_STATE_VERSION,
    activeWorkspaceId,
    workspaces: workspaces.map(projectWorkspaceSnapshot),
  };
}

function resolveStateAction<T>(action: React.SetStateAction<T>, current: T): T {
  return typeof action === 'function'
    ? (action as (previous: T) => T)(current)
    : action;
}

function RenameInput({
  value,
  ariaLabel,
  className = '',
  onChange,
  onCommit,
  onCancel,
}: {
  value: string;
  ariaLabel: string;
  className?: string;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurCommitRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <input
      ref={inputRef}
      className={`rename-input ${className}`}
      value={value}
      aria-label={ariaLabel}
      maxLength={64}
      spellCheck={false}
      draggable={false}
      onChange={(event) => onChange(event.target.value)}
      onBlur={() => {
        if (skipBlurCommitRef.current) {
          skipBlurCommitRef.current = false;
          return;
        }
        onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onDragStart={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          onCommit();
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          skipBlurCommitRef.current = true;
          onCancel();
        }
      }}
    />
  );
}

function commandMatchScore(primary: string, fields: Array<string | undefined>, query: string) {
  if (!query) return 0;
  const normalizedPrimary = primary.toLowerCase();
  const words = normalizedPrimary.split(/\s+/);
  const searchable = fields.filter(Boolean).join(' ').toLowerCase();

  if (normalizedPrimary === query) return 1000;
  if (normalizedPrimary.startsWith(query)) return 850;
  if (words.some((word) => word === query)) return 750;
  if (words.some((word) => word.startsWith(query))) return 650;
  if (normalizedPrimary.includes(query)) return 550;
  if (searchable.includes(query)) return 300;
  return -1;
}

function ShortcutKeys({ keys }: { keys: string[] }) {
  return (
    <span className="shortcut-keys" aria-label={keys.join(' plus ')}>
      {keys.map((key, index) => (
        <React.Fragment key={`${key}-${index}`}>
          {index > 0 && <span aria-hidden="true">+</span>}
          <kbd>{key}</kbd>
        </React.Fragment>
      ))}
    </span>
  );
}

function CommandCenter({
  open,
  query,
  sessions,
  activeSessionId,
  agentDependencies,
  onQueryChange,
  onLaunch,
  onSelectSession,
  onAddWorkspace,
  onClose,
}: {
  open: boolean;
  query: string;
  sessions: Session[];
  activeSessionId?: string;
  agentDependencies: AgentDependencies | null;
  onQueryChange: (value: string) => void;
  onLaunch: (launcher: Launcher) => void;
  onSelectSession: (sessionId: string) => void;
  onAddWorkspace: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const normalizedQuery = query.trim().toLowerCase();
  const commandGroups = useMemo<CommandCenterGroup[]>(() => {
    const matchingLaunchers = launchers
      .map((launcher, index) => ({
        launcher,
        index,
        score: commandMatchScore(
          launcher.title,
          [launcher.title, launcher.description, launcher.command, launcher.kind],
          normalizedQuery,
        ),
      }))
      .filter((match) => match.score >= 0)
      .sort((first, second) => second.score - first.score || first.index - second.index)
      .map<CommandCenterResult>(({ launcher }) => ({
        id: `launcher-${launcher.kind}`,
        type: 'launcher',
        launcher,
      }));

    const matchingSessions = sessions
      .map((session) => ({
        session,
        score: commandMatchScore(
          session.title,
          [session.title, session.command, session.cwd, kindLabel[session.kind]],
          normalizedQuery,
        ),
      }))
      .filter((match) => match.score >= 0)
      .sort(
        (first, second) =>
          second.score - first.score || second.session.lastActivityAt - first.session.lastActivityAt,
      )
      .map<CommandCenterResult>(({ session }) => ({
        id: `session-${session.id}`,
        type: 'session',
        session,
      }));

    const startGroup: CommandCenterGroup = {
      id: 'start',
      label: 'Start',
      results: matchingLaunchers,
    };
    const sessionsGroup: CommandCenterGroup = {
      id: 'sessions',
      label: 'Open sessions',
      results: matchingSessions,
    };

    // Once someone types and an existing session matches, switching is the
    // safer default. Within that group, exact title matches and recent
    // activity outrank broad command or path matches.
    const ordered = normalizedQuery && matchingSessions.length > 0
      ? [sessionsGroup, startGroup]
      : [startGroup, sessionsGroup];
    return ordered.filter((group) => group.results.length > 0);
  }, [normalizedQuery, sessions]);
  const commandResults = useMemo(
    () => commandGroups.flatMap((group) => group.results),
    [commandGroups],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => searchRef.current?.focus());
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (open) setActiveResultIndex(0);
  }, [normalizedQuery, open]);

  useEffect(() => {
    setActiveResultIndex((current) =>
      commandResults.length === 0 ? 0 : Math.min(current, commandResults.length - 1),
    );
  }, [commandResults.length]);

  useEffect(() => {
    if (!open || commandResults.length === 0) return;
    dialogRef.current
      ?.querySelector<HTMLElement>(`[data-command-index="${activeResultIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeResultIndex, commandResults.length, open]);

  const runResult = (result?: CommandCenterResult) => {
    if (!result || commandResultUnavailable(result, agentDependencies)) return;
    if (result.type === 'launcher') onLaunch(result.launcher);
    else onSelectSession(result.session.id);
  };

  const moveSelection = (step: 1 | -1) => {
    if (commandResults.length === 0) return;
    setActiveResultIndex((current) => (current + step + commandResults.length) % commandResults.length);
  };

  return (
    <dialog
      ref={dialogRef}
      className="command-center"
      aria-label="Quick open"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onClose={onClose}
    >
      <form
        className="command-surface"
        onSubmit={(event) => {
          event.preventDefault();
          runResult(commandResults[activeResultIndex] ?? commandResults[0]);
        }}
      >
        <label className="command-search">
          <Icon name="search" size={18} />
          <span className="sr-only">Search sessions and commands</span>
          <input
            ref={searchRef}
            value={query}
            placeholder="Start a session or jump to one…"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                moveSelection(1);
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                moveSelection(-1);
              } else if (event.key === 'Home') {
                event.preventDefault();
                setActiveResultIndex(0);
              } else if (event.key === 'End') {
                event.preventDefault();
                setActiveResultIndex(Math.max(0, commandResults.length - 1));
              }
            }}
            role="combobox"
            aria-label="Search sessions and commands"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-haspopup="listbox"
            aria-controls="command-results"
            aria-activedescendant={
              commandResults.length > 0 ? `command-result-${activeResultIndex}` : undefined
            }
          />
          <kbd>Esc</kbd>
        </label>

        <div
          className="command-results"
          id="command-results"
          role="listbox"
          aria-label="Sessions and commands"
        >
          {commandGroups.map((group) => (
            <section key={group.id} role="group" aria-labelledby={`command-${group.id}-heading`}>
              <div className="command-section-heading">
                <h2 id={`command-${group.id}-heading`}>{group.label}</h2>
                <span>{group.results.length}</span>
              </div>
              <div className="command-list">
                {group.results.map((result) => {
                  const resultIndex = commandResults.findIndex((candidate) => candidate.id === result.id);
                  const selected = resultIndex === activeResultIndex;
                  const current = result.type === 'session' && result.session.id === activeSessionId;
                  const dependency =
                    result.type === 'launcher' && result.launcher.dependency
                      ? agentDependencies?.[result.launcher.dependency]
                      : null;
                  const dependencyMissing = dependency?.available === false;
                  return (
                    <button
                      key={result.id}
                      id={`command-result-${resultIndex}`}
                      data-command-index={resultIndex}
                      data-kind={result.type === 'launcher' ? result.launcher.kind : result.session.kind}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      aria-current={current ? 'true' : undefined}
                      aria-disabled={dependencyMissing || undefined}
                      className={`command-result ${selected ? 'active' : ''} ${current ? 'current' : ''} ${
                        dependencyMissing ? 'dependency-missing' : ''
                      }`}
                      title={
                        result.type === 'launcher' && dependencyMissing
                          ? `${result.launcher.title} CLI is not installed`
                          : undefined
                      }
                      onMouseEnter={() => setActiveResultIndex(resultIndex)}
                      onFocus={() => setActiveResultIndex(resultIndex)}
                      onClick={() => runResult(result)}
                    >
                      <span className="command-result-icon">
                        <Icon
                          name={result.type === 'launcher' ? result.launcher.icon : kindIcon[result.session.kind]}
                        />
                      </span>
                      <span>
                        <strong>{result.type === 'launcher' ? result.launcher.title : result.session.title}</strong>
                        <small>
                          {result.type === 'launcher'
                            ? dependencyMissing
                              ? `${result.launcher.title} CLI not found — install it, then restart Relay`
                              : result.launcher.description
                            : compactPath(result.session.cwd)}
                        </small>
                      </span>
                      {result.type === 'launcher' ? (
                        <code>{dependencyMissing ? 'Not installed' : result.launcher.command}</code>
                      ) : (
                        <span className={`command-status ${result.session.state}`}>
                          <span className={`dot ${result.session.state}`} />
                          {sessionStatusLabel(result.session)}
                        </span>
                      )}
                      {selected && !dependencyMissing && <kbd>↵</kbd>}
                    </button>
                  );
                })}
              </div>
            </section>
          ))}

          {commandResults.length === 0 && (
            <div className="command-empty">
              <Icon name="search" size={22} />
              <strong>No matching command</strong>
              <p>Try a session name, tool, or command.</p>
            </div>
          )}
        </div>

        <footer className="command-footer">
          <button
            type="button"
            onClick={() => {
              onAddWorkspace();
              onClose();
            }}
          >
            <Icon name="plus" />
            Add workspace
          </button>
          <span className="command-hints">
            <span>
              <kbd>↑</kbd>
              <kbd>↓</kbd> navigate
            </span>
            <span>
              <kbd>↵</kbd> open
            </span>
          </span>
        </footer>
      </form>
    </dialog>
  );
}

const missionTaskLabel: Record<AgentTask['state'], string> = {
  queued: 'Queued',
  ready: 'Ready',
  running: 'Working',
  waiting: 'Needs review',
  blocked: 'Blocked',
  completed: 'Verified',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function MissionControl({
  open,
  runs,
  activeRunId,
  agentDependencies,
  onClose,
  onSelectRun,
  onStart,
  onDispatch,
  onResolve,
  onRetry,
  onCancel,
  onOpenSession,
}: {
  open: boolean;
  runs: GoalRun[];
  activeRunId: string | null;
  agentDependencies: AgentDependencies | null;
  onClose: () => void;
  onSelectRun: (runId: string) => void;
  onStart: (options: {
    objective: string;
    templateId: RunTemplateId;
    providerPreference?: AgentProvider;
    maxIterations: number;
  }) => void;
  onDispatch: (runId: string, taskId: string) => void;
  onResolve: (runId: string, taskId: string) => void;
  onRetry: (runId: string, taskId: string) => void;
  onCancel: (runId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const [objective, setObjective] = useState('');
  const [templateId, setTemplateId] = useState<RunTemplateId>('ship');
  const [provider, setProvider] = useState<'mixed' | AgentProvider>('mixed');
  const [maxIterations, setMaxIterations] = useState(4);
  const objectiveRef = useRef<HTMLTextAreaElement | null>(null);
  const activeRun = runs.find((run) => run.id === activeRunId) ?? runs[0];
  const progress = activeRun ? selectRunProgress(activeRun) : null;

  useEffect(() => {
    if (open && runs.length === 0) requestAnimationFrame(() => objectiveRef.current?.focus());
  }, [open, runs.length]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  const startRun = () => {
    if (!objective.trim()) {
      objectiveRef.current?.focus();
      return;
    }
    onStart({
      objective,
      templateId,
      providerPreference: provider === 'mixed' ? undefined : provider,
      maxIterations,
    });
    setObjective('');
  };

  return (
    <div className="mission-layer">
      <button className="mission-scrim" type="button" aria-label="Close Mission Control" onClick={onClose} />
      <aside className="mission-control" role="dialog" aria-modal="true" aria-label="Mission Control">
        <header className="mission-header">
          <div className="mission-title">
            <span className="mission-mark"><Icon name="relay" size={17} /></span>
            <span>
              <strong>Mission Control</strong>
              <small>Bounded, local multi-agent runs</small>
            </span>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close Mission Control">
            <Icon name="close" size={15} />
          </button>
        </header>

        <section className="mission-compose" aria-labelledby="mission-objective-label">
          <div className="mission-section-heading">
            <span id="mission-objective-label">Objective</span>
            <small>Agents run in parallel where dependencies allow</small>
          </div>
          <textarea
            ref={objectiveRef}
            value={objective}
            rows={3}
            placeholder="Describe the outcome, constraints, and proof you expect…"
            onChange={(event) => setObjective(event.target.value)}
          />
          <div className="mission-template-grid" role="radiogroup" aria-label="Run strategy">
            {RUN_TEMPLATES.map((template) => (
              <button
                key={template.id}
                type="button"
                role="radio"
                aria-checked={templateId === template.id}
                className={templateId === template.id ? 'selected' : ''}
                onClick={() => setTemplateId(template.id)}
              >
                <strong>{template.name}</strong>
                <span>{template.description}</span>
              </button>
            ))}
          </div>
          <div className="mission-options">
            <label>
              <span>Agents</span>
              <select value={provider} onChange={(event) => setProvider(event.target.value as typeof provider)}>
                <option value="mixed">Codex + Claude</option>
                <option value="codex" disabled={agentDependencies?.codex.available === false}>Codex only</option>
                <option value="claude" disabled={agentDependencies?.claude.available === false}>Claude only</option>
              </select>
            </label>
            <label>
              <span>Loop limit</span>
              <select value={maxIterations} onChange={(event) => setMaxIterations(Number(event.target.value))}>
                {[2, 4, 6, 8].map((value) => <option key={value} value={value}>{value} iterations</option>)}
              </select>
            </label>
            <button type="button" className="mission-start" disabled={!objective.trim()} onClick={startRun}>
              <Icon name="play" size={14} />
              Start run
            </button>
          </div>
        </section>

        {runs.length > 0 && (
          <section className="mission-runs" aria-label="Runs">
            <div className="mission-run-tabs" role="tablist" aria-label="Mission history">
              {runs.slice(0, 5).map((run, index) => (
                <button
                  key={run.id}
                  type="button"
                  role="tab"
                  aria-selected={run.id === activeRun?.id}
                  onClick={() => onSelectRun(run.id)}
                >
                  <span className={`mission-run-dot state-${run.state}`} />
                  Run {runs.length - index}
                </button>
              ))}
            </div>

            {activeRun && progress && (
              <div className="mission-run-detail">
                <div className="mission-run-summary">
                  <div>
                    <span className="mission-eyebrow">{RUN_TEMPLATES.find((item) => item.id === activeRun.templateId)?.name}</span>
                    <h2>{activeRun.objective}</h2>
                  </div>
                  <span className={`mission-run-state state-${activeRun.state}`}>{activeRun.state}</span>
                </div>
                <div className="mission-progress" aria-label={`${progress.percent}% verified`}>
                  <span style={{ transform: `scaleX(${progress.percent / 100})` }} />
                </div>
                <div className="mission-progress-copy">
                  <span>{progress.completed}/{progress.total} verified</span>
                  <span>{progress.active} active</span>
                  {progress.attention > 0 && <span className="needs-attention">{progress.attention} need attention</span>}
                </div>

                <div className="mission-task-list">
                  {activeRun.tasks.map((task, index) => (
                    <article key={task.id} className={`mission-task state-${task.state}`}>
                      <span className="mission-task-index">{String(index + 1).padStart(2, '0')}</span>
                      <div className="mission-task-copy">
                        <div>
                          <strong>{task.title}</strong>
                          <span>{task.role} · {task.provider}</span>
                        </div>
                        {task.attention && <p>{task.attention.message}</p>}
                        {task.state === 'queued' && <p>Waiting for {task.dependsOn.length} dependencies.</p>}
                      </div>
                      <div className="mission-task-actions">
                        <span className={`mission-task-state state-${task.state}`}>{missionTaskLabel[task.state]}</span>
                        {task.sessionId && (
                          <button type="button" onClick={() => onOpenSession(task.sessionId!)}>Open</button>
                        )}
                        {task.state === 'ready' && !task.sessionId && (
                          <button type="button" onClick={() => onDispatch(activeRun.id, task.id)}>Launch</button>
                        )}
                        {task.state === 'waiting' && (
                          <button type="button" className="task-resolve" onClick={() => onResolve(activeRun.id, task.id)}>
                            Verify
                          </button>
                        )}
                        {(task.state === 'failed' || task.state === 'blocked') && task.attempt < task.maxAttempts && (
                          <button type="button" onClick={() => onRetry(activeRun.id, task.id)}>Retry</button>
                        )}
                      </div>
                    </article>
                  ))}
                </div>

                {!['completed', 'cancelled'].includes(activeRun.state) && (
                  <footer className="mission-run-footer">
                    <span>Loop {activeRun.iteration + 1} of {activeRun.maxIterations}</span>
                    <button type="button" onClick={() => onCancel(activeRun.id)}>Cancel run</button>
                  </footer>
                )}
              </div>
            )}
          </section>
        )}
      </aside>
    </div>
  );
}

function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="shortcuts-dialog"
      aria-label="Keyboard shortcuts"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onClose={onClose}
    >
      <div className="shortcuts-surface">
        <header className="shortcuts-header">
          <div className="shortcuts-title">
            <span className="shortcuts-mark">
              <Icon name="command" size={16} />
            </span>
            <span>
              <strong>Keyboard shortcuts</strong>
              <small>Navigate workspaces, panes, terminals, and prompts without leaving the keyboard.</small>
            </span>
          </div>
          <button type="button" className="shortcuts-close" onClick={onClose} aria-label="Close shortcuts">
            <Icon name="close" size={14} />
          </button>
        </header>

        <div className="shortcuts-grid">
          {shortcutGroups.map((group) => {
            const sectionId = `shortcuts-${group.label.toLowerCase().replace(/\s+/g, '-')}`;
            return (
              <section key={group.label} className="shortcuts-section" aria-labelledby={sectionId}>
                <div className="shortcuts-section-heading">
                  <h2 id={sectionId}>{group.label}</h2>
                  <span>{group.items.length}</span>
                </div>
                <div className="shortcuts-list">
                  {group.items.map((item) => (
                    <div key={`${group.label}-${item.description}`} className="shortcut-row">
                      <ShortcutKeys keys={item.keys} />
                      <p>{item.description}</p>
                    </div>
                  ))}
                </div>
              </section>
            );
          })}
        </div>

        <footer className="shortcuts-footer">
          <p>Resize pane separators with the arrow keys; press <kbd>Enter</kbd> to balance adjacent panes.</p>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </dialog>
  );
}

function StoppedSurface({ session, onRestart }: { session: Session; onRestart: () => void }) {
  const processLabel = kindLabel[session.kind].toLocaleLowerCase();
  return (
    <div className="stopped-surface">
      <span className="stopped-mark" aria-hidden="true">
        <Icon name="terminal" size={18} />
      </span>
      <div className="stopped-copy">
        <strong>Session stopped</strong>
        <p>
          {session.exitCode === undefined ? (
            <>The {processLabel} process is no longer running.</>
          ) : (
            <>Exited with code <code>{session.exitCode}</code>.</>
          )}
        </p>
      </div>
      <button type="button" onClick={onRestart}>
        <Icon name="restart" size={14} />
        Restart session
      </button>
    </div>
  );
}

function TerminalLoadingSurface({ session }: { session: Session }) {
  return (
    <div
      className="terminal-surface terminal-loading"
      role="status"
      aria-label={`Restoring ${session.title} terminal`}
    >
      <span className="terminal-loading-caret" aria-hidden="true" />
      <span>
        Restoring <strong>{session.title}</strong>…
      </span>
    </div>
  );
}

type SpeechPlaybackState = 'idle' | 'speaking' | 'paused';

function normalizeSpeechText(value: string) {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u2500-\u257f]+/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function speechChunks(value: string) {
  const chunks: string[] = [];
  let current = '';

  const flush = () => {
    const text = current.trim();
    if (text) chunks.push(text);
    current = '';
  };

  for (const paragraph of value.split(/\n+/).map((part) => part.trim()).filter(Boolean)) {
    let remaining = paragraph;
    while (remaining.length > 0) {
      const separator = current ? ' ' : '';
      const available = SPEECH_CHUNK_SIZE - current.length - separator.length;
      if (remaining.length <= available) {
        current = `${current}${separator}${remaining}`;
        remaining = '';
        continue;
      }

      if (available < 40) {
        flush();
        continue;
      }

      let splitAt = remaining.lastIndexOf(' ', available);
      if (splitAt < 40) splitAt = available;
      current = `${current}${separator}${remaining.slice(0, splitAt)}`;
      remaining = remaining.slice(splitAt).trimStart();
      flush();
    }

    if (current.length >= SPEECH_CHUNK_SIZE * 0.65) flush();
  }
  flush();
  return chunks;
}

function speechErrorMessage(error: string) {
  if (error === 'not-allowed') return 'Speech is blocked by the operating system.';
  if (error === 'voice-unavailable' || error === 'language-unavailable') {
    return 'That system voice is unavailable.';
  }
  if (error === 'audio-busy') return 'Audio output is busy. Try again in a moment.';
  return 'Relay could not read this selection.';
}

function TerminalSpeechControls({
  session,
  active,
  selection,
  searchOpen,
  onNotice,
  onUseSelection,
}: {
  session: Session;
  active: boolean;
  selection: string;
  searchOpen: boolean;
  onNotice: (message: string) => void;
  onUseSelection: (action: 'ask' | 'improve', selection: string) => void;
}) {
  const speechSupported =
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    'SpeechSynthesisUtterance' in window;
  const [playback, setPlayback] = useState<SpeechPlaybackState>('idle');
  const [speechError, setSpeechError] = useState('');
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voiceUri, setVoiceUri] = useState(storedSpeechVoice);
  const [rate, setRate] = useState(storedSpeechRate);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
  const settingsPopoverRef = useRef<HTMLDivElement | null>(null);
  const speechRunRef = useRef(0);
  const speechQueueRef = useRef<string[]>([]);
  const speechIndexRef = useRef(0);
  const activeUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const ownsSpeechRef = useRef(false);
  const queueNextRef = useRef<(runId: number) => void>(() => undefined);
  const settingsId = useMemo(
    () => `speech-settings-${session.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
    [session.id],
  );

  const availableVoices = useMemo(() => {
    const localVoices = voices.filter((voice) => voice.localService);
    const candidates = localVoices.length > 0 ? localVoices : voices;
    return [...candidates].sort((first, second) => {
      if (first.default !== second.default) return first.default ? -1 : 1;
      const languageOrder = first.lang.localeCompare(second.lang);
      return languageOrder || first.name.localeCompare(second.name);
    });
  }, [voices]);

  const selectedVoice = useMemo(
    () => availableVoices.find((voice) => voice.voiceURI === voiceUri),
    [availableVoices, voiceUri],
  );

  useEffect(() => {
    if (!speechSupported) return;
    const synth = window.speechSynthesis;
    const loadVoices = () => setVoices(synth.getVoices());
    loadVoices();
    synth.addEventListener('voiceschanged', loadVoices);
    return () => synth.removeEventListener('voiceschanged', loadVoices);
  }, [speechSupported]);

  const speakNext = useCallback(
    (runId: number) => {
      if (!speechSupported || runId !== speechRunRef.current || !ownsSpeechRef.current) return;
      const chunk = speechQueueRef.current[speechIndexRef.current];
      if (!chunk) {
        activeUtteranceRef.current = null;
        ownsSpeechRef.current = false;
        setPlayback('idle');
        onNotice(`Finished reading the selection from ${session.title}.`);
        return;
      }

      const utterance = new SpeechSynthesisUtterance(chunk);
      if (selectedVoice) utterance.voice = selectedVoice;
      utterance.rate = rate;
      utterance.onend = () => {
        if (runId !== speechRunRef.current || !ownsSpeechRef.current) return;
        speechIndexRef.current += 1;
        queueNextRef.current(runId);
      };
      utterance.onerror = (event) => {
        if (runId !== speechRunRef.current || !ownsSpeechRef.current) return;
        if (event.error === 'canceled' || event.error === 'interrupted') {
          ownsSpeechRef.current = false;
          activeUtteranceRef.current = null;
          setPlayback('idle');
          return;
        }
        const message = speechErrorMessage(event.error);
        ownsSpeechRef.current = false;
        activeUtteranceRef.current = null;
        setPlayback('idle');
        setSpeechError(message);
        onNotice(message);
      };
      activeUtteranceRef.current = utterance;
      window.speechSynthesis.speak(utterance);
    },
    [onNotice, rate, selectedVoice, session.title, speechSupported],
  );

  useEffect(() => {
    queueNextRef.current = speakNext;
  }, [speakNext]);

  const startSpeech = useCallback(() => {
    if (!speechSupported) {
      const message = 'System speech is unavailable in this build of Relay.';
      setSpeechError(message);
      onNotice(message);
      return;
    }

    const normalized = normalizeSpeechText(selection);
    if (!normalized) {
      onNotice('Select terminal text before starting speech.');
      return;
    }

    const truncated = normalized.length > MAX_SPEECH_CHARACTERS;
    const text = normalized.slice(0, MAX_SPEECH_CHARACTERS);
    const chunks = speechChunks(text);
    if (chunks.length === 0) return;

    window.dispatchEvent(new CustomEvent(SPEECH_OWNER_EVENT, { detail: { sessionId: session.id } }));
    speechRunRef.current += 1;
    const runId = speechRunRef.current;
    window.speechSynthesis.cancel();
    speechQueueRef.current = chunks;
    speechIndexRef.current = 0;
    ownsSpeechRef.current = true;
    setSpeechError('');
    setPlayback('speaking');
    onNotice(
      truncated
        ? `Reading the first ${MAX_SPEECH_CHARACTERS.toLocaleString()} characters from ${session.title}.`
        : `Reading the selection from ${session.title}.`,
    );
    queueNextRef.current(runId);
  }, [onNotice, selection, session.id, session.title, speechSupported]);

  const pauseSpeech = useCallback(() => {
    if (!speechSupported || !ownsSpeechRef.current || playback !== 'speaking') return;
    window.speechSynthesis.pause();
    setPlayback('paused');
    onNotice('Speech paused.');
  }, [onNotice, playback, speechSupported]);

  const resumeSpeech = useCallback(() => {
    if (!speechSupported || !ownsSpeechRef.current || playback !== 'paused') return;
    window.speechSynthesis.resume();
    setPlayback('speaking');
    onNotice('Speech resumed.');
  }, [onNotice, playback, speechSupported]);

  const stopSpeech = useCallback(() => {
    if (!speechSupported) return;
    const wasActive = ownsSpeechRef.current;
    speechRunRef.current += 1;
    ownsSpeechRef.current = false;
    speechQueueRef.current = [];
    activeUtteranceRef.current = null;
    window.speechSynthesis.cancel();
    setPlayback('idle');
    setSpeechError('');
    if (wasActive) onNotice('Speech stopped.');
  }, [onNotice, speechSupported]);

  const togglePlayback = useCallback(() => {
    if (playback === 'speaking') pauseSpeech();
    else if (playback === 'paused') resumeSpeech();
    else startSpeech();
  }, [pauseSpeech, playback, resumeSpeech, startSpeech]);

  useEffect(() => {
    const handleOwnerChange = (event: Event) => {
      const nextOwner = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (nextOwner === session.id || !ownsSpeechRef.current) return;
      speechRunRef.current += 1;
      ownsSpeechRef.current = false;
      speechQueueRef.current = [];
      activeUtteranceRef.current = null;
      setPlayback('idle');
      setSpeechError('');
    };
    window.addEventListener(SPEECH_OWNER_EVENT, handleOwnerChange);
    return () => window.removeEventListener(SPEECH_OWNER_EVENT, handleOwnerChange);
  }, [session.id]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (!active || event.key.toLowerCase() !== 'r' || !event.altKey || !(event.metaKey || event.ctrlKey)) {
        return;
      }
      if (event.shiftKey || document.querySelector('dialog[open]')) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest('.editable-prompt, .prompt-editor, .terminal-search, .rename-input, .speech-settings')
      ) {
        return;
      }
      event.preventDefault();
      togglePlayback();
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [active, togglePlayback]);

  const positionSettings = useCallback(() => {
    const trigger = settingsButtonRef.current;
    const popover = settingsPopoverRef.current;
    if (!trigger || !popover || !popover.matches(':popover-open')) return;
    const triggerRect = trigger.getBoundingClientRect();
    const viewportMargin = 12;
    const width = Math.min(288, window.innerWidth - viewportMargin * 2);
    popover.style.width = `${width}px`;
    const left = Math.min(
      window.innerWidth - width - viewportMargin,
      Math.max(viewportMargin, triggerRect.right - width),
    );
    popover.style.left = `${left}px`;
    popover.style.top = `${triggerRect.bottom + 8}px`;
    requestAnimationFrame(() => {
      if (!popover.matches(':popover-open')) return;
      const height = popover.getBoundingClientRect().height;
      const below = triggerRect.bottom + 8;
      const top =
        below + height <= window.innerHeight - viewportMargin
          ? below
          : Math.max(viewportMargin, triggerRect.top - height - 8);
      popover.style.top = `${top}px`;
    });
  }, []);

  const toggleSettings = useCallback(() => {
    const popover = settingsPopoverRef.current;
    if (!popover) return;
    if (popover.matches(':popover-open')) {
      popover.hidePopover();
      return;
    }
    popover.showPopover();
    positionSettings();
  }, [positionSettings]);

  useEffect(() => {
    const popover = settingsPopoverRef.current;
    if (!popover) return;
    const handleToggle = () => setSettingsOpen(popover.matches(':popover-open'));
    popover.addEventListener('toggle', handleToggle);
    return () => popover.removeEventListener('toggle', handleToggle);
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    window.addEventListener('resize', positionSettings);
    return () => window.removeEventListener('resize', positionSettings);
  }, [positionSettings, settingsOpen]);

  useEffect(() => {
    if (selection.trim() || playback !== 'idle') return;
    const popover = settingsPopoverRef.current;
    if (popover?.matches(':popover-open')) popover.hidePopover();
    if (speechError) setSpeechError('');
  }, [playback, selection, speechError]);

  useEffect(
    () => () => {
      speechRunRef.current += 1;
      if (ownsSpeechRef.current && speechSupported) window.speechSynthesis.cancel();
      ownsSpeechRef.current = false;
    },
    [speechSupported],
  );

  const hasSelection = Boolean(selection.trim());
  if (!hasSelection && playback === 'idle' && !speechError && !settingsOpen) return null;

  const primaryLabel =
    playback === 'speaking' ? 'Pause' : playback === 'paused' ? 'Resume' : 'Read selection';
  const primaryIcon: IconName =
    playback === 'speaking' ? 'pause' : playback === 'paused' ? 'play' : 'volume';
  const shortcutLabel = `${MOD_KEY === '⌘' ? '⌥⌘' : 'Alt+Ctrl+'}R`;
  const voiceValue = selectedVoice?.voiceURI ?? '';

  return (
    <div
      className={`speech-controls ${playback} ${speechError ? 'has-error' : ''} ${
        searchOpen ? 'below-search' : ''
      }`}
      aria-label="Text to speech controls"
      onClick={(event) => event.stopPropagation()}
    >
      {isAgentSession(session) && hasSelection && (
        <>
          <button
            type="button"
            className="selection-agent-action"
            onClick={() => onUseSelection('ask', selection)}
            title="Ask about selected terminal output"
          >
            <Icon name="question" size={14} />
            <span>Ask</span>
          </button>
          <button
            type="button"
            className="selection-agent-action selection-improve"
            onClick={() => onUseSelection('improve', selection)}
            title="Improve selected code"
          >
            <Icon name="sparkles" size={14} />
            <span>Improve</span>
          </button>
          <span className="selection-actions-divider" aria-hidden="true" />
        </>
      )}
      <button
        type="button"
        className="speech-primary"
        disabled={!speechSupported || (playback === 'idle' && !hasSelection)}
        onClick={togglePlayback}
        title={`${primaryLabel} (${shortcutLabel})`}
      >
        <Icon name={primaryIcon} size={14} />
        <span>{speechError || primaryLabel}</span>
      </button>
      {playback !== 'idle' && (
        <button type="button" className="speech-stop" onClick={stopSpeech} title="Stop" aria-label="Stop speech">
          <Icon name="stop" size={13} />
        </button>
      )}
      <button
        ref={settingsButtonRef}
        type="button"
        className="speech-settings-trigger"
        onClick={toggleSettings}
        title="Speech voice and speed"
        aria-label="Speech voice and speed"
        aria-expanded={settingsOpen}
        aria-controls={settingsId}
      >
        <Icon name="sliders" size={13} />
      </button>

      <div
        ref={settingsPopoverRef}
        id={settingsId}
        className="speech-settings"
        popover="auto"
        aria-label="Speech settings"
      >
        <header>
          <span>
            <Icon name="volume" size={15} />
            Speech
          </span>
          <small>System voices</small>
        </header>
        <label>
          <span>Voice</span>
          <select
            value={voiceValue}
            onChange={(event) => {
              const value = event.target.value;
              setVoiceUri(value);
              try {
                if (value) window.localStorage.setItem(SPEECH_VOICE_STORAGE_KEY, value);
                else window.localStorage.removeItem(SPEECH_VOICE_STORAGE_KEY);
              } catch {
                // The selection applies for this run even if storage is unavailable.
              }
            }}
          >
            <option value="">System default</option>
            {availableVoices.map((voice) => (
              <option key={voice.voiceURI} value={voice.voiceURI}>
                {voice.name} · {voice.lang}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>
            Speed <output>{rate.toFixed(2).replace(/0$/, '')}×</output>
          </span>
          <input
            type="range"
            min={MIN_SPEECH_RATE}
            max={MAX_SPEECH_RATE}
            step="0.05"
            value={rate}
            onChange={(event) => {
              const value = Number(event.target.value);
              setRate(value);
              try {
                window.localStorage.setItem(SPEECH_RATE_STORAGE_KEY, String(value));
              } catch {
                // The speed applies for this run even if storage is unavailable.
              }
            }}
          />
        </label>
        <p>No speech model is loaded by Relay.</p>
      </div>
    </div>
  );
}

function sourceSelectionFromDocument(root: HTMLElement): SourceSelection | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const anchorNode = selection.anchorNode;
  const focusNode = selection.focusNode;
  if (!anchorNode || !focusNode || !root.contains(anchorNode) || !root.contains(focusNode)) return null;

  const lineForNode = (node: Node) => {
    const element = node instanceof Element ? node : node.parentElement;
    return Number(element?.closest<HTMLElement>('[data-line]')?.dataset.line);
  };
  const anchorLine = lineForNode(anchorNode);
  const focusLine = lineForNode(focusNode);
  const text = selection.toString().trimEnd();
  if (!text || !Number.isInteger(anchorLine) || !Number.isInteger(focusLine)) return null;
  return {
    text,
    startLine: Math.min(anchorLine, focusLine),
    endLine: Math.max(anchorLine, focusLine),
  };
}

function SourceInspector({
  preview,
  agentAvailable,
  onClose,
  onUseSelection,
}: {
  preview: SourcePreview;
  agentAvailable: boolean;
  onClose: () => void;
  onUseSelection: (action: 'ask' | 'improve', selection: SourceSelection) => void;
}) {
  const codeRef = useRef<HTMLOListElement | null>(null);
  const lines = useMemo(() => preview.content.replace(/\r\n/g, '\n').split('\n'), [preview.content]);
  const referencedSelection = useMemo<SourceSelection>(() => {
    const startLine = Math.min(lines.length, Math.max(1, preview.line));
    const endLine = Math.min(lines.length, Math.max(startLine, preview.endLine));
    return {
      text: lines.slice(startLine - 1, endLine).join('\n'),
      startLine,
      endLine,
    };
  }, [lines, preview.endLine, preview.line]);
  const [selection, setSelection] = useState<SourceSelection>(referencedSelection);

  useEffect(() => {
    setSelection(referencedSelection);
    const frame = requestAnimationFrame(() => {
      codeRef.current
        ?.querySelector<HTMLElement>(`[data-line="${referencedSelection.startLine}"]`)
        ?.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [preview.path, referencedSelection]);

  const captureSelection = useCallback(() => {
    if (!codeRef.current) return;
    const next = sourceSelectionFromDocument(codeRef.current);
    if (next) setSelection(next);
  }, []);

  const selectionLabel =
    selection.startLine === selection.endLine
      ? `Line ${selection.startLine}`
      : `Lines ${selection.startLine}–${selection.endLine}`;

  return (
    <aside className="source-inspector" aria-label={`Source preview for ${preview.relativePath}`}>
      <header className="source-inspector-header">
        <span className="source-file-icon">
          <Icon name="file" size={15} />
        </span>
        <span className="source-file-title" title={preview.path}>
          <strong>{pathName(preview.relativePath)}</strong>
          <small>{preview.relativePath}</small>
        </span>
        <button type="button" aria-label="Close source preview" title="Close source preview" onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </header>
      <div className="source-inspector-meta">
        <span>{sourceLanguage(preview.path) || 'text'}</span>
        <span>{lines.length.toLocaleString()} lines</span>
        <span className="source-selection-label">{selectionLabel}</span>
      </div>
      <ol
        ref={codeRef}
        className="source-code"
        aria-label={`${preview.relativePath} source code`}
        tabIndex={0}
        onMouseUp={captureSelection}
        onKeyUp={captureSelection}
      >
        {lines.map((line, index) => {
          const lineNumber = index + 1;
          const referenced = lineNumber >= preview.line && lineNumber <= preview.endLine;
          return (
            <li key={lineNumber} data-line={lineNumber} className={referenced ? 'referenced' : undefined}>
              <span className="source-line-number" aria-hidden="true">{lineNumber}</span>
              <code>{line || ' '}</code>
            </li>
          );
        })}
      </ol>
      <footer className="source-actions">
        <span>Select any code, then send it to the agent.</span>
        <div>
          <button
            type="button"
            disabled={!agentAvailable || !selection.text.trim()}
            onClick={() => onUseSelection('ask', selection)}
          >
            <Icon name="question" size={14} />
            Ask
          </button>
          <button
            type="button"
            className="source-improve"
            disabled={!agentAvailable || !selection.text.trim()}
            onClick={() => onUseSelection('improve', selection)}
          >
            <Icon name="sparkles" size={14} />
            Improve
          </button>
        </div>
      </footer>
    </aside>
  );
}

function TerminalSurface({
  session,
  active,
  appTheme,
  onActivate,
  onStarted,
  onExit,
  onStopped,
  onAgentSubmitted,
  onAgentReady,
  onAgentKindChange,
  onCwdChange,
  onActivity,
  onDropNotice,
}: {
  session: Session;
  active: boolean;
  appTheme: AppTheme;
  onActivate: () => void;
  onStarted: (sessionId: string, pid: number, cwd: string) => void;
  onExit: (sessionId: string, exitCode: number, title: string) => void;
  onStopped: (sessionId: string) => void;
  onAgentSubmitted: (sessionId: string) => void;
  onAgentReady: (sessionId: string) => void;
  onAgentKindChange: (sessionId: string, kind: SessionKind) => void;
  onCwdChange: (sessionId: string, cwd: string) => void;
  onActivity: (sessionId: string, timestamp: number) => void;
  onDropNotice: (message: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef(false);
  const readyTimerRef = useRef<number | null>(null);
  const fileDragDepthRef = useRef(0);
  const waitingForAgentRef = useRef(false);
  const sawAgentOutputRef = useRef(false);
  const lastAgentScreenRef = useRef('');
  const terminalTitleRef = useRef('');
  const agentBusySignalRef = useRef(false);
  const lastActivityNoticeRef = useRef(0);
  const lastLocalInputAtRef = useRef(0);
  const agentTrackingRef = useRef(isAgentSession(session));
  const [promptDraft, setPromptDraft] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<DroppedFileReference[]>([]);
  const [fileDropActive, setFileDropActive] = useState(false);
  const [draggedFileCount, setDraggedFileCount] = useState(0);
  const [submittingPrompt, setSubmittingPrompt] = useState(false);
  const [promptError, setPromptError] = useState('');
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [agentInputMode, setAgentInputMode] = useState<'relay' | 'terminal'>('relay');
  const expandedPromptRef = useRef<HTMLTextAreaElement | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [terminalSelection, setTerminalSelection] = useState('');
  const [sourcePreview, setSourcePreview] = useState<SourcePreview | null>(null);
  const openFileReferenceRef = useRef<(reference: TerminalFileReference) => void>(() => undefined);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  agentTrackingRef.current = isAgentSession(session);
  activeRef.current = active;

  openFileReferenceRef.current = (reference) => {
    const readFileReference = window.relay?.readFileReference;
    if (!readFileReference) {
      onDropNotice('Restart Relay to enable source previews.');
      return;
    }
    void readFileReference({ terminalId: sessionRef.current.id, ...reference })
      .then((preview) => {
        setSourcePreview(preview);
        onDropNotice(`Opened ${preview.relativePath} at line ${preview.line}.`);
      })
      .catch((error: unknown) => {
        onDropNotice(error instanceof Error ? error.message : 'Relay could not open that file reference.');
      });
  };

  const useSourceSelection = useCallback(
    (action: 'ask' | 'improve', selection: SourceSelection) => {
      if (!sourcePreview) return;
      const selectedCode = selection.text.slice(0, 30_000);
      const lines =
        selection.startLine === selection.endLine
          ? `line ${selection.startLine}`
          : `lines ${selection.startLine}-${selection.endLine}`;
      const fence = selectedCode.includes('```') ? '````' : '```';
      const codeContext = `${fence}${sourceLanguage(sourcePreview.path)}\n${selectedCode}\n${fence}`;
      const nextPrompt =
        action === 'ask'
          ? `I have a question about \`${sourcePreview.relativePath}\` at ${lines}.\n\n${codeContext}\n\nQuestion: `
          : `Improve \`${sourcePreview.relativePath}\` at ${lines}. Make the change in the file while preserving the surrounding behavior. Focus on correctness, clarity, and maintainability.\n\n${codeContext}`;
      setPromptDraft((current) => (current.trim() ? `${current.trimEnd()}\n\n${nextPrompt}` : nextPrompt));
      setPromptExpanded(true);
      onDropNotice(`${action === 'ask' ? 'Question' : 'Improvement'} context added from ${sourcePreview.relativePath}.`);
    },
    [onDropNotice, sourcePreview],
  );

  const useTerminalSelection = useCallback(
    (action: 'ask' | 'improve', selection: string) => {
      const selectedText = selection.trim().slice(0, 30_000);
      if (!selectedText) return;
      const fence = selectedText.includes('```') ? '````' : '```';
      const context = `${fence}\n${selectedText}\n${fence}`;
      const nextPrompt =
        action === 'ask'
          ? `I have a question about this selected agent output:\n\n${context}\n\nQuestion: `
          : `Improve the code in this selected agent output. Identify the relevant workspace file, make the change there, and preserve the surrounding behavior.\n\n${context}`;
      setPromptDraft((current) => (current.trim() ? `${current.trimEnd()}\n\n${nextPrompt}` : nextPrompt));
      setPromptExpanded(true);
      onDropNotice(`${action === 'ask' ? 'Question' : 'Improvement'} context added from the terminal selection.`);
    },
    [onDropNotice],
  );

  const adjustFontSize = useCallback((delta: number | null) => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    const current = terminal.options.fontSize ?? DEFAULT_TERMINAL_FONT_SIZE;
    const next =
      delta === null
        ? DEFAULT_TERMINAL_FONT_SIZE
        : Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, current + delta));
    if (next === current) return;
    terminal.options.fontSize = next;
    try {
      window.localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(next));
    } catch {
      // Persistence is a convenience; the size still applies for this run.
    }
    try {
      fitRef.current?.fit();
      window.relay?.resizeTerminal(sessionRef.current.id, terminal.cols, terminal.rows);
    } catch {
      // xterm can throw while the element is between layout states.
    }
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
    searchAddonRef.current?.clearDecorations();
    terminalRef.current?.focus();
  }, []);

  const runSearch = useCallback((query: string, direction: 'next' | 'previous', incremental = false) => {
    const searchAddon = searchAddonRef.current;
    if (!searchAddon || !query) return;
    if (direction === 'previous') searchAddon.findPrevious(query);
    else searchAddon.findNext(query, { incremental });
  }, []);

  const clearReadyTimer = useCallback(() => {
    if (readyTimerRef.current === null) return;
    window.clearTimeout(readyTimerRef.current);
    readyTimerRef.current = null;
  }, []);

  const markActivity = useCallback(() => {
    const now = Date.now();
    if (now - lastActivityNoticeRef.current < 15_000) return;
    lastActivityNoticeRef.current = now;
    onActivity(sessionRef.current.id, now);
  }, [onActivity]);

  const markAgentSubmitted = useCallback(() => {
    if (!agentTrackingRef.current) return;
    waitingForAgentRef.current = true;
    sawAgentOutputRef.current = false;
    lastAgentScreenRef.current = terminalRef.current
      ? terminalScreenSnapshot(terminalRef.current)
      : '';
    clearReadyTimer();
    onAgentSubmitted(sessionRef.current.id);
  }, [clearReadyTimer, onAgentSubmitted]);

  const scheduleAgentReadyCheck = useCallback(() => {
    if (!agentTrackingRef.current || !waitingForAgentRef.current) return;
    if (agentBusySignalRef.current) {
      clearReadyTimer();
      return;
    }
    clearReadyTimer();
    const runReadyCheck = () => {
      readyTimerRef.current = null;
      if (
        !waitingForAgentRef.current ||
        !sawAgentOutputRef.current ||
        agentBusySignalRef.current
      ) {
        return;
      }
      const screen = terminalRef.current ? terminalScreenSnapshot(terminalRef.current) : '';
      if (terminalScreenShowsAgentWorking(sessionRef.current.kind, screen)) {
        // The screen went quiet but the busy hint is still visible, so the
        // agent is mid-turn. Keep polling instead of settling into
        // "Needs input".
        readyTimerRef.current = window.setTimeout(runReadyCheck, AGENT_READY_IDLE_MS);
        return;
      }
      waitingForAgentRef.current = false;
      onAgentReady(sessionRef.current.id);
    };
    readyTimerRef.current = window.setTimeout(runReadyCheck, AGENT_READY_IDLE_MS);
  }, [clearReadyTimer, onAgentReady]);

  const syncAgentTracking = useCallback(
    (kind: SessionKind) => {
      const shouldTrack = agentKinds.has(kind);
      if (shouldTrack === agentTrackingRef.current) return;

      agentTrackingRef.current = shouldTrack;
      clearReadyTimer();
      waitingForAgentRef.current = shouldTrack;
      sawAgentOutputRef.current = false;
      agentBusySignalRef.current =
        shouldTrack && terminalTitleShowsAgentWorking(kind, terminalTitleRef.current);
      lastAgentScreenRef.current = terminalRef.current
        ? terminalScreenSnapshot(terminalRef.current)
        : '';

      // A shell can finish rendering the agent TUI before the process poll
      // observes it. Treat its existing visible screen as activity so the
      // normal quiet-period check can still settle it into "Needs input".
      if (shouldTrack && (lastAgentScreenRef.current || agentBusySignalRef.current)) {
        sawAgentOutputRef.current = true;
        scheduleAgentReadyCheck();
      }
    },
    [clearReadyTimer, scheduleAgentReadyCheck],
  );

  const sendPromptDraft = useCallback(async () => {
    const instruction = promptDraft.trimEnd();
    if ((!instruction && attachedFiles.length === 0) || !window.relay || submittingPrompt) return;
    const submittedPaths = new Set(attachedFiles.map((file) => file.path));
    const fileContext = attachedFiles.length
      ? `Files from Finder:\n${attachedFiles.map((file) => `- ${JSON.stringify(file.path)}`).join('\n')}`
      : '';
    const text = instruction
      ? [instruction, fileContext].filter(Boolean).join('\n\n')
      : `Please inspect the following ${attachedFiles.length === 1 ? 'file' : 'files'}:\n${attachedFiles
          .map((file) => `- ${JSON.stringify(file.path)}`)
          .join('\n')}`;

    setSubmittingPrompt(true);
    setPromptError('');
    try {
      await window.relay.submitTerminal(sessionRef.current.id, text);
      setPromptDraft((currentDraft) => (currentDraft === promptDraft ? '' : currentDraft));
      setAttachedFiles((current) => current.filter((file) => !submittedPaths.has(file.path)));
      setPromptExpanded(false);
      markAgentSubmitted();
    } catch (error) {
      setPromptError(error instanceof Error ? error.message : 'Message could not be sent.');
    } finally {
      setSubmittingPrompt(false);
    }
  }, [attachedFiles, markAgentSubmitted, promptDraft, submittingPrompt]);

  const closePromptEditor = useCallback(() => {
    setPromptExpanded(false);
    requestAnimationFrame(() => promptRef.current?.focus());
  }, []);

  // Moving between the inline composer and the expanded editor must never
  // lose the caret; focus follows the draft into whichever surface opened.
  useEffect(() => {
    if (!promptExpanded) return;
    const editor = expandedPromptRef.current;
    if (!editor) return;
    editor.focus();
    const end = editor.value.length;
    editor.setSelectionRange(end, end);
  }, [promptExpanded]);

  const handleFinderDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasFinderItems(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      fileDragDepthRef.current = 0;
      setFileDropActive(false);
      setDraggedFileCount(0);
      onActivate();

      const files = Array.from(event.dataTransfer.files);
      const getPathForFile = window.relay?.getPathForFile;
      if (!getPathForFile) {
        onDropNotice('Restart Relay to enable Finder file drops.');
        return;
      }

      const references = files.flatMap((file) => {
        const path = getPathForFile(file);
        return path ? [{ name: file.name || pathName(path), path }] : [];
      });

      if (references.length === 0) {
        onDropNotice('Relay could not read a local path from that Finder drop.');
        return;
      }

      if (isAgentSession(sessionRef.current) && agentInputMode === 'relay') {
        setAttachedFiles((current) => {
          const paths = new Set(current.map((file) => file.path));
          return [...current, ...references.filter((file) => !paths.has(file.path))];
        });
        requestAnimationFrame(() => promptRef.current?.focus());
        onDropNotice(
          `${references.length} ${references.length === 1 ? 'item' : 'items'} attached to ${sessionRef.current.title}.`,
        );
        return;
      }

      const terminal = terminalRef.current;
      if (!terminal) {
        onDropNotice(`${sessionRef.current.title} is not ready for a file drop yet.`);
        return;
      }
      const pastedPaths = references.map((file) => quotePathForTerminal(file.path)).join(' ');
      terminal.paste(`${pastedPaths} `);
      terminal.focus();
      onDropNotice(
        `${references.length} safely quoted ${references.length === 1 ? 'path' : 'paths'} pasted into ${
          isAgentSession(sessionRef.current) ? `${sessionRef.current.title}'s CLI input` : sessionRef.current.title
        }.`,
      );
    },
    [agentInputMode, onActivate, onDropNotice],
  );

  const handleFinderDragEnter = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasFinderItems(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      fileDragDepthRef.current += 1;
      const count = Array.from(event.dataTransfer.items).filter((item) => item.kind === 'file').length;
      setDraggedFileCount(count);
      setFileDropActive(true);
      onActivate();
    },
    [onActivate],
  );

  const handleFinderDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!hasFinderItems(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleFinderDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (fileDragDepthRef.current === 0) return;
    event.preventDefault();
    event.stopPropagation();
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (fileDragDepthRef.current === 0) {
      setFileDropActive(false);
      setDraggedFileCount(0);
    }
  }, []);

  useEffect(() => {
    if (!containerRef.current || terminalRef.current) return;

    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontFamily: '"SFMono-Regular", "Cascadia Code", "Liberation Mono", Consolas, monospace',
      fontSize: storedFontSize(),
      lineHeight: 1.45,
      letterSpacing: 0.1,
      scrollback: 5000,
      theme: terminalTheme(appTheme, session.kind),
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    const search = new SearchAddon();
    terminal.loadAddon(search);
    terminal.loadAddon(
      new WebLinksAddon((event, uri) => {
        event.preventDefault();
        if (window.relay?.openExternal) {
          void window.relay.openExternal(uri);
        } else {
          window.open(uri, '_blank', 'noopener,noreferrer');
        }
      }),
    );
    terminal.open(containerRef.current);
    const fileLinkDisposable = terminal.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const line = terminal.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true) ?? '';
        const references = terminalFileReferences(line);
        callback(
          references.length > 0
            ? references.map((reference) => ({
                range: {
                  start: { x: reference.start + 1, y: bufferLineNumber },
                  end: { x: reference.start + reference.length, y: bufferLineNumber },
                },
                text: reference.text,
                decorations: { pointerCursor: true, underline: true },
                activate(event: MouseEvent) {
                  event.preventDefault();
                  openFileReferenceRef.current({
                    path: reference.path,
                    ...(reference.line ? { line: reference.line } : {}),
                    ...(reference.endLine ? { endLine: reference.endLine } : {}),
                    ...(reference.column ? { column: reference.column } : {}),
                  });
                },
              }))
            : undefined,
        );
      },
    });
    let webgl: WebglAddon | null = null;
    try {
      webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        webgl?.dispose();
        webgl = null;
      });
      terminal.loadAddon(webgl);
    } catch {
      // No GPU context available; xterm falls back to its DOM renderer.
      webgl = null;
    }
    const fitTerminal = () => {
      try {
        fit.fit();
        window.relay?.resizeTerminal(session.id, terminal.cols, terminal.rows);
      } catch {
        // xterm can throw while the element is between layout states.
      }
    };
    requestAnimationFrame(fitTerminal);
    terminal.focus();

    if (agentTrackingRef.current) {
      // Agent processes remain alive while waiting for another prompt. Track
      // their initial render so startup can settle into the ready state too.
      waitingForAgentRef.current = true;
      sawAgentOutputRef.current = false;
      lastAgentScreenRef.current = '';
    }

    let disposed = false;
    let connectionReady = false;
    let lastSequence = 0;
    const pendingData: Array<{ data: string; sequence: number }> = [];

    terminalRef.current = terminal;
    fitRef.current = fit;
    searchAddonRef.current = search;

    const writeIncomingData = (data: string) => {
      markActivity();
      terminal.write(data, () => {
        if (!agentTrackingRef.current) return;

        // Interactive agent TUIs keep sending cursor movement and redraw
        // sequences while idle. Only a visible screen change represents agent
        // activity; otherwise those control bytes can keep the status "Working"
        // forever even though the agent is waiting for input.
        const nextScreen = terminalScreenSnapshot(terminal);
        if (nextScreen === lastAgentScreenRef.current) return;
        lastAgentScreenRef.current = nextScreen;

        if (!waitingForAgentRef.current) {
          // A quiet stretch mid-turn (long think, slow tool call) can settle
          // the session into "Needs input" while the agent is still working.
          // Fresh output that isn't the echo of local typing means the agent
          // is actually running, so repair the state instead of leaving it
          // stuck until the next keystroke.
          if (Date.now() - lastLocalInputAtRef.current < LOCAL_ECHO_GRACE_MS) return;
          waitingForAgentRef.current = true;
          onAgentSubmitted(sessionRef.current.id);
        }

        sawAgentOutputRef.current = true;
        scheduleAgentReadyCheck();
      });
    };

    const titleDisposable = terminal.onTitleChange((title) => {
      terminalTitleRef.current = title;
      if (!agentTrackingRef.current) return;

      const titleShowsWorking = terminalTitleShowsAgentWorking(
        sessionRef.current.kind,
        title,
      );
      if (titleShowsWorking) {
        const startedWorking = !agentBusySignalRef.current;
        agentBusySignalRef.current = true;
        waitingForAgentRef.current = true;
        sawAgentOutputRef.current = true;
        clearReadyTimer();

        // Replaying a still-running Codex terminal after a renderer reload can
        // restore a stale "Needs input" snapshot. The live busy title repairs
        // that state immediately instead of waiting for another keystroke.
        if (startedWorking) onAgentSubmitted(sessionRef.current.id);
        return;
      }

      if (!agentBusySignalRef.current) return;
      agentBusySignalRef.current = false;
      sawAgentOutputRef.current = true;
      scheduleAgentReadyCheck();
    });

    const removeDataListener = window.relay?.onTerminalData(({ id, data, sequence }) => {
      if (id !== session.id) return;
      if (!connectionReady) {
        pendingData.push({ data, sequence });
        return;
      }
      if (sequence <= lastSequence) return;
      lastSequence = sequence;
      writeIncomingData(data);
    });
    const removeProcessListener = window.relay?.onTerminalProcess(({ id, kind }) => {
      if (id !== session.id) return;
      syncAgentTracking(kind);
      if (kind !== sessionRef.current.kind) onAgentKindChange(sessionRef.current.id, kind);
    });
    const removeCwdListener = window.relay?.onTerminalCwd(({ id, cwd }) => {
      if (id !== session.id || cwd === sessionRef.current.cwd) return;
      onCwdChange(sessionRef.current.id, cwd);
    });
    const removeExitListener = window.relay?.onTerminalExit(({ id, exitCode }) => {
      if (id !== session.id) return;
      terminal.writeln('');
      terminal.writeln(exitCode === 0 ? '[process completed]' : `[process exited with code ${exitCode}]`);
      onExit(session.id, exitCode, sessionRef.current.title);
    });

    const dataDisposable = terminal.onData((data) => {
      markActivity();
      lastLocalInputAtRef.current = Date.now();
      if (agentTrackingRef.current && (data.includes('\r') || data.includes('\n'))) {
        markAgentSubmitted();
      }
      window.relay?.writeTerminal(session.id, data);
    });
    const resizeDisposable = terminal.onResize(({ cols, rows }) => {
      window.relay?.resizeTerminal(session.id, cols, rows);
    });
    const selectionDisposable = terminal.onSelectionChange(() => {
      setTerminalSelection(terminal.getSelection());
    });

    if (!window.relay) {
      terminal.writeln('Relay desktop runtime is unavailable.');
      terminal.writeln('Run this app with Electron to use real terminals.');
    } else {
      const connection =
        sessionRef.current.state === 'starting'
          ? window.relay.createTerminal({
              id: session.id,
              command: sessionRef.current.command,
              cwd: sessionRef.current.cwd,
              kind: sessionRef.current.kind,
              title: sessionRef.current.title,
              cols: terminal.cols,
              rows: terminal.rows,
            })
          : window.relay.attachTerminal(session.id);

      connection
        .then((created) => {
          if (disposed) {
            if (created) window.relay?.detachTerminal(session.id);
            return;
          }
          if (!created) {
            onStopped(session.id);
            return;
          }

          syncAgentTracking(created.kind);
          if (created.kind !== sessionRef.current.kind) {
            onAgentKindChange(sessionRef.current.id, created.kind);
          }
          lastSequence = created.sequence;
          if (created.replay) {
            terminal.write(created.replay, () => {
              if (!agentTrackingRef.current || !waitingForAgentRef.current) return;
              lastAgentScreenRef.current = terminalScreenSnapshot(terminal);
              sawAgentOutputRef.current = true;
              scheduleAgentReadyCheck();
            });
          }
          connectionReady = true;
          pendingData
            .sort((first, second) => first.sequence - second.sequence)
            .forEach((payload) => {
              if (payload.sequence <= lastSequence) return;
              lastSequence = payload.sequence;
              writeIncomingData(payload.data);
            });
          pendingData.length = 0;
          onStarted(session.id, created.pid, created.cwd);
        })
        .catch((error: Error) => {
          if (disposed) return;
          terminal.writeln(`Failed to connect terminal: ${error.message}`);
          if (sessionRef.current.state === 'starting') {
            onExit(session.id, 1, sessionRef.current.title);
          }
          else onStopped(session.id);
        });
    }

    window.addEventListener('resize', fitTerminal);
    // Panes also resize without a window resize (adding/closing/resizing
    // sibling panes). rAF-debounce keeps the observer from feeding back.
    let fitFrame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(fitTerminal);
    });
    observer.observe(containerRef.current);

    return () => {
      disposed = true;
      window.removeEventListener('resize', fitTerminal);
      observer.disconnect();
      cancelAnimationFrame(fitFrame);
      clearReadyTimer();
      dataDisposable.dispose();
      resizeDisposable.dispose();
      selectionDisposable.dispose();
      titleDisposable.dispose();
      fileLinkDisposable.dispose();
      removeDataListener?.();
      removeProcessListener?.();
      removeCwdListener?.();
      removeExitListener?.();
      window.relay?.detachTerminal(session.id);
      terminal.dispose();
      terminalRef.current = null;
      fitRef.current = null;
      searchAddonRef.current = null;
      setSearchOpen(false);
      setSearchQuery('');
      setTerminalSelection('');
    };
    // Depend only on session.id: cwd/pid updates from onStarted must not
    // kill and respawn the live PTY.
  }, [
    clearReadyTimer,
    markActivity,
    markAgentSubmitted,
    onAgentKindChange,
    onCwdChange,
    onActivity,
    onAgentSubmitted,
    onExit,
    onStarted,
    onStopped,
    scheduleAgentReadyCheck,
    session.id,
    syncAgentTracking,
  ]);

  useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.theme = terminalTheme(appTheme, session.kind);
  }, [appTheme, session.kind]);

  useEffect(() => {
    if (active) terminalRef.current?.focus();
  }, [active]);

  // The effect above only fires when `active` changes; clicking an
  // already-active pane (toolbar, padding) must still refocus the terminal.
  useEffect(() => {
    const pane = containerRef.current?.closest('.terminal-pane');
    if (!pane) return;
    const focusTerminal = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest('.editable-prompt, .prompt-editor, .source-inspector')) return;
      if (target instanceof Element && target.closest('.rename-input, .rename-trigger')) return;
      if (target instanceof Element && target.closest('button, input, textarea')) return;
      terminalRef.current?.focus();
    };
    pane.addEventListener('click', focusTerminal);
    return () => pane.removeEventListener('click', focusTerminal);
  }, []);

  // Find-in-terminal and font sizing act on the active pane, even while the
  // xterm textarea holds focus (its keydown events bubble to window).
  useEffect(() => {
    const handleKeys = (event: KeyboardEvent) => {
      if (!activeRef.current) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (document.querySelector('dialog[open]')) return;
      const key = event.key.toLowerCase();
      if (key === 'e' && event.shiftKey && isAgentSession(sessionRef.current)) {
        event.preventDefault();
        setAgentInputMode('relay');
        setPromptExpanded(true);
        return;
      }
      if (key === 'f' && !event.shiftKey) {
        event.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }
      if (event.key === '=' || event.key === '+') {
        event.preventDefault();
        adjustFontSize(1);
        return;
      }
      if (event.key === '-') {
        event.preventDefault();
        adjustFontSize(-1);
        return;
      }
      if (event.key === '0') {
        event.preventDefault();
        adjustFontSize(null);
      }
    };
    window.addEventListener('keydown', handleKeys);
    return () => window.removeEventListener('keydown', handleKeys);
  }, [adjustFontSize]);

  const relayInputActive = active && isAgentSession(session) && agentInputMode === 'relay';

  return (
    <div
      className={`terminal-surface ${fileDropActive ? 'file-drop-active' : ''} ${
        relayInputActive ? 'relay-input-active' : ''
      } ${sourcePreview ? 'source-preview-active' : ''}`}
      onDragEnter={handleFinderDragEnter}
      onDragOver={handleFinderDragOver}
      onDragLeave={handleFinderDragLeave}
      onDrop={handleFinderDrop}
    >
      <div className={`terminal-stage ${sourcePreview ? 'has-source-preview' : ''}`}>
        <div className="xterm-host" ref={containerRef} />
        {relayInputActive && <div className="agent-cli-input-mask" aria-hidden="true" />}
        <TerminalSpeechControls
          session={session}
          active={active}
          selection={terminalSelection}
          searchOpen={searchOpen}
          onNotice={onDropNotice}
          onUseSelection={useTerminalSelection}
        />
        {searchOpen && (
          <div className="terminal-search" role="search" aria-label={`Find in ${session.title}`}>
            <Icon name="search" size={14} />
            <input
              ref={searchInputRef}
              value={searchQuery}
              placeholder="Find in terminal"
              autoComplete="off"
              spellCheck={false}
              aria-label="Search terminal output"
              onChange={(event) => {
                setSearchQuery(event.target.value);
                runSearch(event.target.value, 'next', true);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  runSearch(searchQuery, event.shiftKey ? 'previous' : 'next');
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  closeSearch();
                }
              }}
            />
            <button
              type="button"
              aria-label="Previous match"
              title="Previous match (Shift+↵)"
              onClick={() => runSearch(searchQuery, 'previous')}
            >
              <Icon name="chevron" size={13} className="rotate-up" />
            </button>
            <button
              type="button"
              aria-label="Next match"
              title="Next match (↵)"
              onClick={() => runSearch(searchQuery, 'next')}
            >
              <Icon name="chevron" size={13} className="rotate-down" />
            </button>
            <button type="button" aria-label="Close search" title="Close (Esc)" onClick={closeSearch}>
              <Icon name="close" size={13} />
            </button>
          </div>
        )}
        {sourcePreview && (
          <SourceInspector
            preview={sourcePreview}
            agentAvailable={isAgentSession(session)}
            onClose={() => {
              setSourcePreview(null);
              requestAnimationFrame(() => terminalRef.current?.focus());
            }}
            onUseSelection={useSourceSelection}
          />
        )}
      </div>
      {relayInputActive && (
        <form
          className="editable-prompt"
          onSubmit={(event) => {
            event.preventDefault();
            void sendPromptDraft();
          }}
        >
          {attachedFiles.length > 0 && (
            <div className="prompt-attachments" aria-label="Files attached from Finder">
              {attachedFiles.map((file) => (
                <span className="prompt-attachment" key={file.path} title={file.path}>
                  <Icon name="file" size={13} />
                  <span>{file.name}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${file.name}`}
                    onClick={() => {
                      setAttachedFiles((current) => current.filter((item) => item.path !== file.path));
                      promptRef.current?.focus();
                    }}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <label htmlFor={`prompt-${session.id}`}>
            <Icon name="sparkles" size={15} />
            <span>Message {session.title}</span>
          </label>
          <textarea
            ref={promptRef}
            id={`prompt-${session.id}`}
            value={promptDraft}
            aria-label={`Message ${session.title}`}
            placeholder="Ask for a change, paste an error, or describe the next step…"
            maxLength={MAX_PROMPT_LENGTH}
            rows={2}
            onChange={(event) => {
              setPromptDraft(event.target.value);
              if (promptError) setPromptError('');
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'e') {
                event.preventDefault();
                setPromptExpanded(true);
                return;
              }
              if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
              event.preventDefault();
              void sendPromptDraft();
            }}
          />
          <span className={`prompt-shortcut ${promptError ? 'error' : ''}`} role={promptError ? 'alert' : undefined}>
            {promptError || 'Shift+↵ for newline'}
          </span>
          <button
            type="button"
            className="prompt-terminal-toggle"
            aria-label={`Show ${session.title} CLI input`}
            title="Show native CLI input"
            onClick={() => {
              setPromptExpanded(false);
              setAgentInputMode('terminal');
              requestAnimationFrame(() => terminalRef.current?.focus());
            }}
          >
            <Icon name="terminal" size={14} />
          </button>
          <button
            type="button"
            className="prompt-expand"
            aria-label={`Expand editor for ${session.title}`}
            title="Expand editor (⇧⌘E)"
            onClick={() => setPromptExpanded(true)}
          >
            <Icon name="expand" size={14} />
          </button>
          <button
            type="submit"
            disabled={(!promptDraft.trim() && attachedFiles.length === 0) || submittingPrompt}
            aria-label={submittingPrompt ? `Sending message to ${session.title}` : `Send message to ${session.title}`}
            aria-busy={submittingPrompt || undefined}
          >
            <span>{submittingPrompt ? 'Sending…' : 'Send'}</span>
            {submittingPrompt ? (
              <span className="prompt-send-progress" aria-hidden="true" />
            ) : (
              <Icon name="send" size={14} />
            )}
          </button>
        </form>
      )}
      {active && isAgentSession(session) && agentInputMode === 'terminal' && (
        <div className="native-agent-input-bar">
          <span>
            <Icon name="terminal" size={13} />
            CLI input visible
          </span>
          <button
            type="button"
            onClick={() => {
              setAgentInputMode('relay');
              requestAnimationFrame(() => promptRef.current?.focus());
            }}
          >
            <Icon name="sparkles" size={13} />
            Use Relay input
          </button>
        </div>
      )}
      {active && isAgentSession(session) && agentInputMode === 'relay' && promptExpanded && (
        <div className="prompt-editor" role="dialog" aria-label={`Compose message to ${session.title}`}>
          <header className="prompt-editor-bar">
            <Icon name="sparkles" size={15} />
            <span>Message {session.title}</span>
            <button
              type="button"
              aria-label="Collapse editor"
              title="Collapse editor (Esc)"
              onClick={closePromptEditor}
            >
              <Icon name="close" size={14} />
            </button>
          </header>
          <div className="prompt-editor-page">
            <textarea
              ref={expandedPromptRef}
              value={promptDraft}
              aria-label={`Message ${session.title}`}
              placeholder="Write a detailed instruction. Markdown, pasted logs, and line breaks are welcome."
              maxLength={MAX_PROMPT_LENGTH}
              spellCheck
              onChange={(event) => {
                setPromptDraft(event.target.value);
                if (promptError) setPromptError('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  closePromptEditor();
                  return;
                }
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void sendPromptDraft();
                }
              }}
            />
          </div>
          <footer className="prompt-editor-bar">
            <span className={`prompt-editor-hint ${promptError ? 'error' : ''}`} role={promptError ? 'alert' : undefined}>
              {promptError || '↵ for newline · ⌘↵ to send · Esc to collapse'}
            </span>
            <button
              type="button"
              className="prompt-editor-send"
              disabled={(!promptDraft.trim() && attachedFiles.length === 0) || submittingPrompt}
              aria-label={submittingPrompt ? `Sending message to ${session.title}` : `Send message to ${session.title}`}
              aria-busy={submittingPrompt || undefined}
              onClick={() => void sendPromptDraft()}
            >
              <span>{submittingPrompt ? 'Sending…' : 'Send'}</span>
              {submittingPrompt ? (
                <span className="prompt-send-progress" aria-hidden="true" />
              ) : (
                <Icon name="send" size={14} />
              )}
            </button>
          </footer>
        </div>
      )}
      {fileDropActive && (
        <div className="file-drop-overlay" aria-hidden="true">
          <span className="file-drop-icon">
            <Icon name="file" size={22} />
          </span>
          <strong>{isAgentSession(session) ? `Attach to ${session.title}` : `Paste into ${session.title}`}</strong>
          <span>
            {isAgentSession(session)
              ? draggedFileCount > 0
                ? `Release to add ${draggedFileCount} ${draggedFileCount === 1 ? 'item' : 'items'} to the message`
                : 'Release to add Finder items to the message'
              : 'Paths are safely quoted and never run automatically'}
          </span>
        </div>
      )}
    </div>
  );
}

function App() {
  const [initialWorkspace] = useState<string | undefined>(() => {
    try {
      return window.localStorage.getItem(WORKSPACE_STORAGE_KEY) || undefined;
    } catch {
      return undefined;
    }
  });
  const [initialState] = useState<RelayState>(() => {
    const workspace = createProjectWorkspace(initialWorkspace);
    return { activeWorkspaceId: workspace.id, workspaces: [workspace] };
  });
  const [workspaces, setWorkspaces] = useState<ProjectWorkspace[]>(initialState.workspaces);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState(initialState.activeWorkspaceId);
  const activeWorkspace = (workspaces.find((workspace) => workspace.id === activeWorkspaceId) ?? workspaces[0])!;
  const {
    workspacePath,
    sessions,
    panes,
    layout,
    activePane,
    focusMode,
    arrangement,
  } = activeWorkspace;

  const updateActiveWorkspace = useCallback(
    (update: (workspace: ProjectWorkspace) => ProjectWorkspace) => {
      setWorkspaces((items) =>
        items.map((workspace) => (workspace.id === activeWorkspaceId ? update(workspace) : workspace)),
      );
    },
    [activeWorkspaceId],
  );
  const setSessions = useCallback<React.Dispatch<React.SetStateAction<Session[]>>>(
    (action) => updateActiveWorkspace((workspace) => ({
      ...workspace,
      sessions: resolveStateAction(action, workspace.sessions),
    })),
    [updateActiveWorkspace],
  );
  const setPanes = useCallback<React.Dispatch<React.SetStateAction<Pane[]>>>(
    (action) => updateActiveWorkspace((workspace) => ({
      ...workspace,
      panes: resolveStateAction(action, workspace.panes),
    })),
    [updateActiveWorkspace],
  );
  const setLayout = useCallback<React.Dispatch<React.SetStateAction<LayoutNode>>>(
    (action) => updateActiveWorkspace((workspace) => ({
      ...workspace,
      layout: resolveStateAction(action, workspace.layout),
    })),
    [updateActiveWorkspace],
  );
  const setActivePane = useCallback<React.Dispatch<React.SetStateAction<string>>>(
    (action) => updateActiveWorkspace((workspace) => ({
      ...workspace,
      activePane: resolveStateAction(action, workspace.activePane),
    })),
    [updateActiveWorkspace],
  );
  const setFocusMode = useCallback<React.Dispatch<React.SetStateAction<boolean>>>(
    (action) => updateActiveWorkspace((workspace) => ({
      ...workspace,
      focusMode: resolveStateAction(action, workspace.focusMode),
    })),
    [updateActiveWorkspace],
  );
  const setArrangement = useCallback<React.Dispatch<React.SetStateAction<PaneArrangement>>>(
    (action) => updateActiveWorkspace((workspace) => ({
      ...workspace,
      arrangement: resolveStateAction(action, workspace.arrangement),
    })),
    [updateActiveWorkspace],
  );
  const [hydrated, setHydrated] = useState(!window.relay);
  const [draggedPane, setDraggedPane] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ paneId: string; zone: DropZone } | null>(null);
  const [paneResize, setPaneResize] = useState<{ id: string; direction: SplitDirection } | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [commandOpen, setCommandOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [missionOpen, setMissionOpen] = useState(false);
  const [goalRuns, setGoalRuns] = useState<GoalRun[]>(storedGoalRuns);
  const [activeRunId, setActiveRunId] = useState<string | null>(() => storedGoalRuns()[0]?.id ?? null);
  const [missionPrompts, setMissionPrompts] = useState<Record<string, string>>({});
  const [commandQuery, setCommandQuery] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const [activityClock, setActivityClock] = useState(Date.now());
  const [notificationsEnabled, setNotificationsEnabled] = useState(storedNotificationPreference);
  const [agentDependencies, setAgentDependencies] = useState<AgentDependencies | null>(null);
  const [appTheme, setAppTheme] = useState<AppTheme>(storedTheme);
  const [railCollapsed, setRailCollapsed] = useState(storedRailCollapsed);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [collapsedSessionGroups, setCollapsedSessionGroups] = useState<Set<SessionGroupKey>>(
    storedCollapsedSessionGroups,
  );
  const draggedPaneRef = useRef<string | null>(null);
  const paneDeckRef = useRef<HTMLElement | null>(null);
  const paneResizeRef = useRef<PaneResizeSession | null>(null);
  const previousSessionStatesRef = useRef<Map<string, SessionState>>(new Map());
  const notificationTrackingReadyRef = useRef(false);
  const activeSession = useMemo(() => {
    const pane = panes.find((item) => item.id === activePane);
    return sessions.find((session) => session.id === pane?.sessionId) ?? sessions[0];
  }, [activePane, panes, sessions]);

  useEffect(() => {
    if (!window.relay) return;
    let cancelled = false;

    window.relay
      .bootstrapWorkspace()
      .then(({ snapshot, liveTerminals }) => {
        if (cancelled) return;
        const restored = restoreRelayState(
          snapshot as RelaySnapshot | WorkspaceSnapshot | null,
          liveTerminals,
          initialWorkspace,
        );
        setWorkspaces(restored.workspaces);
        setActiveWorkspaceId(restored.activeWorkspaceId);
        setHydrated(true);
      })
      .catch((error: Error) => {
        if (cancelled) return;
        console.error('Failed to restore Relay workspace', error);
        setAnnouncement('Previous workspace could not be restored.');
        setHydrated(true);
      });

    return () => {
      cancelled = true;
    };
  }, [initialWorkspace]);

  useEffect(() => {
    if (!window.relay?.getAgentDependencies) return;
    let cancelled = false;
    void window.relay
      .getAgentDependencies()
      .then((dependencies) => {
        if (!cancelled) setAgentDependencies(dependencies);
      })
      .catch((error: Error) => console.error('Failed to check agent CLI dependencies', error));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!hydrated || !window.relay || paneResize) return;
    const snapshot = relaySnapshot(workspaces, activeWorkspaceId);
    void window.relay.saveWorkspace(snapshot).catch((error: Error) => {
      console.error('Failed to save Relay workspace', error);
    });
  }, [activeWorkspaceId, hydrated, paneResize, workspaces]);

  useEffect(() => {
    try {
      if (activeWorkspace.workspacePath) {
        window.localStorage.setItem(WORKSPACE_STORAGE_KEY, activeWorkspace.workspacePath);
      } else {
        window.localStorage.removeItem(WORKSPACE_STORAGE_KEY);
      }
    } catch {
      // Persistence is optional; the active workspace still changes for this run.
    }
  }, [activeWorkspace.workspacePath]);

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, appTheme);
    } catch {
      // Persistence is optional; the chosen theme still applies for this run.
    }
  }, [appTheme]);

  useEffect(() => {
    try {
      window.localStorage.setItem(RAIL_COLLAPSED_STORAGE_KEY, String(railCollapsed));
    } catch {
      // Persistence is optional; the rail still changes for this run.
    }
  }, [railCollapsed]);

  useEffect(() => {
    try {
      window.localStorage.setItem(RUNS_STORAGE_KEY, JSON.stringify(goalRuns.slice(0, 20)));
    } catch {
      // Mission history is a convenience; active terminals remain usable.
    }
  }, [goalRuns]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        COLLAPSED_GROUPS_STORAGE_KEY,
        JSON.stringify([...collapsedSessionGroups]),
      );
    } catch {
      // Persistence is optional; disclosure state still applies for this run.
    }
  }, [collapsedSessionGroups]);

  useEffect(() => {
    let followupFrame = 0;
    const layoutFrame = requestAnimationFrame(() => {
      followupFrame = requestAnimationFrame(() => {
        window.dispatchEvent(new Event('resize'));
      });
    });
    return () => {
      cancelAnimationFrame(layoutFrame);
      cancelAnimationFrame(followupFrame);
    };
  }, [focusMode, layout, railCollapsed]);

  useEffect(() => {
    const interval = window.setInterval(() => setActivityClock(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!hydrated || !window.relay?.getGitBranch || !activeSession) return;
    const sessionId = activeSession.id;
    const cwd = activeSession.cwd ?? workspacePath;
    if (!cwd) return;

    let cancelled = false;
    void window.relay
      .getGitBranch(cwd)
      .then((branch) => {
        if (cancelled) return;
        const nextBranch = branch ?? 'local';
        setSessions((items) =>
          items.map((session) =>
            session.id === sessionId && session.branch !== nextBranch
              ? { ...session, branch: nextBranch }
              : session,
          ),
        );
      })
      .catch((error: Error) => console.error('Failed to inspect Git branch', error));

    return () => {
      cancelled = true;
    };
  }, [activityClock, activeSession?.cwd, activeSession?.id, hydrated, workspacePath]);

  useEffect(() => {
    if (!announcement) return;
    const timeout = window.setTimeout(() => setAnnouncement(''), 3600);
    return () => window.clearTimeout(timeout);
  }, [announcement]);

  useEffect(() => {
    paneResizeRef.current = null;
    setPaneResize(null);
  }, [activeWorkspaceId]);

  const { paneRects, splitHandles } = useMemo(() => getLayoutGeometry(layout), [layout]);

  const sessionGroups = useMemo<SessionGroup[]>(() => {
    const recentFirst = [...sessions].sort(
      (first, second) => second.lastActivityAt - first.lastActivityAt,
    );
    const groups: SessionGroup[] = [
      { key: 'needs-input', label: 'Needs input', sessions: [] },
      { key: 'failed', label: 'Failed', sessions: [] },
      { key: 'working', label: 'Working', sessions: [] },
      { key: 'other', label: 'Local sessions', sessions: [] },
    ];
    const groupByKey = new Map(groups.map((group) => [group.key, group]));
    recentFirst.forEach((session) => groupByKey.get(sessionGroupKey(session))?.sessions.push(session));
    return groups.filter((group) => group.sessions.length > 0);
  }, [sessions]);
  const railSessions = useMemo(
    () =>
      sessionGroups
        .filter((group) => !collapsedSessionGroups.has(group.key))
        .flatMap((group) => group.sessions),
    [collapsedSessionGroups, sessionGroups],
  );
  const attentionCount = useMemo(
    () =>
      sessionGroups
        .filter((group) => group.key === 'needs-input' || group.key === 'failed')
        .reduce((total, group) => total + group.sessions.length, 0),
    [sessionGroups],
  );
  const workspaceGoalRuns = useMemo(
    () => goalRuns.filter((run) => run.workspaceId === activeWorkspaceId),
    [activeWorkspaceId, goalRuns],
  );
  const activeGoalRun =
    workspaceGoalRuns.find((run) => run.id === activeRunId) ?? workspaceGoalRuns[0];
  const missionAttentionCount = workspaceGoalRuns.reduce(
    (total, run) => total + selectRunProgress(run).attention,
    0,
  );
  const previousSessionGroupsRef = useRef<Map<string, SessionGroupKey> | null>(null);
  const previousSessionGroupWorkspaceRef = useRef(activeWorkspaceId);

  useEffect(() => {
    const nextGroups = new Map(sessions.map((session) => [session.id, sessionGroupKey(session)]));
    const workspaceChanged = previousSessionGroupWorkspaceRef.current !== activeWorkspaceId;

    if (!hydrated || previousSessionGroupsRef.current === null || workspaceChanged) {
      previousSessionGroupsRef.current = hydrated ? nextGroups : null;
      previousSessionGroupWorkspaceRef.current = activeWorkspaceId;
      return;
    }

    const revealedGroups = new Set<SessionGroupKey>();
    nextGroups.forEach((groupKey, sessionId) => {
      if (previousSessionGroupsRef.current?.get(sessionId) !== groupKey) {
        revealedGroups.add(groupKey);
      }
    });

    previousSessionGroupsRef.current = nextGroups;
    if (revealedGroups.size === 0) return;

    setCollapsedSessionGroups((current) => {
      if (![...revealedGroups].some((groupKey) => current.has(groupKey))) return current;
      const next = new Set(current);
      revealedGroups.forEach((groupKey) => next.delete(groupKey));
      return next;
    });
  }, [activeWorkspaceId, hydrated, sessions]);

  const stoppedCount = useMemo(
    () => sessions.filter((session) => session.state === 'stopped').length,
    [sessions],
  );

  const workspaceName = workspacePath ? pathName(workspacePath) : 'Local workspace';

  const openCommandCenter = useCallback(() => {
    setCommandQuery('');
    setShortcutsOpen(false);
    setMissionOpen(false);
    setCommandOpen(true);
  }, []);

  const openShortcuts = useCallback(() => {
    setCommandOpen(false);
    setMissionOpen(false);
    setShortcutsOpen(true);
  }, []);

  const openMissionControl = useCallback(() => {
    setCommandOpen(false);
    setShortcutsOpen(false);
    setMobileRailOpen(false);
    setActiveRunId((current) =>
      workspaceGoalRuns.some((run) => run.id === current) ? current : workspaceGoalRuns[0]?.id ?? null,
    );
    setMissionOpen(true);
  }, [workspaceGoalRuns]);

  const startRenaming = useCallback((session: Session) => {
    setRenamingSessionId(session.id);
    setRenameDraft(session.title);
  }, []);

  const cancelRenaming = useCallback(() => {
    setRenamingSessionId(null);
    setRenameDraft('');
  }, []);

  const commitRename = useCallback(() => {
    if (!renamingSessionId) return;
    const title = renameDraft.trim();
    if (title) {
      setSessions((items) =>
        items.map((session) => (session.id === renamingSessionId ? { ...session, title } : session)),
      );
      setAnnouncement(`Session renamed to ${title}.`);
    }
    setRenamingSessionId(null);
    setRenameDraft('');
  }, [activeWorkspaceId, renameDraft, renamingSessionId]);

  const addPane = useCallback(
    (launcher: Launcher = launchers[0]) => {
      const session = createSession(
        launcher.kind,
        nextSessionTitle(launcher, sessions),
        launcher.command,
        workspacePath,
      );
      const paneId = `pane-${crypto.randomUUID()}`;
      setSessions((items) => [...items, session]);
      setPanes((items) => [...items, { id: paneId, sessionId: session.id }]);
      setLayout((current) => {
        const targetPaneId = layoutContainsPane(current, activePane)
          ? activePane
          : paneIdsInLayout(current).at(-1)!;
        // Split the active pane along its longer axis. Repeating one fixed
        // direction makes a busy workspace devolve into unusably thin panes;
        // this keeps terminals, titles, and the agent composer readable as
        // sessions accumulate.
        const targetRect = paneRects.get(targetPaneId);
        const splitDirection =
          targetRect && targetRect.height > targetRect.width ? 'vertical' : 'horizontal';
        return insertPaneAtTarget(current, targetPaneId, paneId, splitDirection, false);
      });
      setArrangement('custom');
      setActivePane(paneId);
      setAnnouncement(`${session.title} started.`);
      return { session, paneId };
    },
    [activePane, activeWorkspaceId, paneRects, sessions, workspacePath],
  );

  const selectWorkspace = useCallback((workspaceId: string) => {
    const nextWorkspace = workspaces.find((workspace) => workspace.id === workspaceId);
    if (!nextWorkspace || nextWorkspace.id === activeWorkspaceId) return;

    setActiveWorkspaceId(nextWorkspace.id);
    setRenamingSessionId(null);
    setRenameDraft('');
    setDraggedPane(null);
    setDropTarget(null);
    draggedPaneRef.current = null;
    setCommandOpen(false);
    setShortcutsOpen(false);
    setCommandQuery('');
    const nextWorkspaceName = nextWorkspace.workspacePath
      ? pathName(nextWorkspace.workspacePath)
      : 'Local workspace';
    setAnnouncement(
      `${nextWorkspaceName} opened with ${nextWorkspace.sessions.length} ${
        nextWorkspace.sessions.length === 1 ? 'terminal' : 'terminals'
      }.`,
    );
  }, [activeWorkspaceId, workspaces]);

  const addWorkspace = useCallback(async () => {
    if (!window.relay) {
      setAnnouncement('Folder selection is available in the Relay desktop app.');
      return;
    }
    let folder: string | null;
    try {
      folder = await window.relay.chooseFolder();
    } catch (error) {
      setAnnouncement(
        error instanceof Error ? error.message : 'Relay could not open the folder picker.',
      );
      return;
    }
    if (!folder) return;

    const existing = workspaces.find((workspace) => workspace.workspacePath === folder);
    if (existing) {
      selectWorkspace(existing.id);
      setAnnouncement(`${pathName(folder)} is already open.`);
      return;
    }

    const workspace = createProjectWorkspace(folder);
    setWorkspaces((items) => [...items, workspace]);
    setActiveWorkspaceId(workspace.id);
    setRenamingSessionId(null);
    setRenameDraft('');
    setDraggedPane(null);
    setDropTarget(null);
    draggedPaneRef.current = null;
    setCommandOpen(false);
    setShortcutsOpen(false);
    setCommandQuery('');
    setAnnouncement(`${pathName(folder)} added with a fresh shell.`);
  }, [selectWorkspace, workspaces]);

  const closeWorkspace = useCallback((workspaceId: string) => {
    const workspace = workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;

    if (workspaces.length === 1) {
      setAnnouncement('Relay keeps one workspace open at all times.');
      return;
    }

    const activeWork = workspace.sessions.filter(
      (session) => session.state === 'starting' || session.state === 'running' || isAgentSession(session),
    );
    if (
      activeWork.length > 0 &&
      !window.confirm(
        `Close ${workspace.workspacePath ? pathName(workspace.workspacePath) : 'this workspace'} and stop ${
          activeWork.length
        } active ${activeWork.length === 1 ? 'session' : 'sessions'}?`,
      )
    ) {
      return;
    }

    const workspaceIndex = workspaces.findIndex((item) => item.id === workspaceId);
    const remaining = workspaces.filter((item) => item.id !== workspaceId);
    const fallbackWorkspace =
      remaining[Math.min(workspaceIndex, remaining.length - 1)] ?? remaining[0];

    workspace.sessions.forEach((session) => window.relay?.killTerminal(session.id));
    setWorkspaces(remaining);
    if (activeWorkspaceId === workspaceId && fallbackWorkspace) {
      setActiveWorkspaceId(fallbackWorkspace.id);
    }

    const removedSessionIds = new Set(workspace.sessions.map((session) => session.id));
    if (renamingSessionId && removedSessionIds.has(renamingSessionId)) cancelRenaming();
    if (activeWorkspaceId === workspaceId) {
      setDraggedPane(null);
      setDropTarget(null);
      draggedPaneRef.current = null;
      setCommandOpen(false);
      setShortcutsOpen(false);
      setCommandQuery('');
    }

    const closedWorkspaceName = workspace.workspacePath
      ? pathName(workspace.workspacePath)
      : 'Local workspace';
    setAnnouncement(
      `${closedWorkspaceName} closed and ${workspace.sessions.length} ${
        workspace.sessions.length === 1 ? 'session was' : 'sessions were'
      } stopped.`,
    );
  }, [activeWorkspaceId, cancelRenaming, renamingSessionId, workspaces]);

  const selectSession = useCallback(
    (sessionId: string) => {
      const pane = panes.find((item) => item.sessionId === sessionId);
      const session = sessions.find((item) => item.id === sessionId);
      if (pane) setActivePane(pane.id);
      if (session) {
        const groupKey = sessionGroupKey(session);
        setCollapsedSessionGroups((current) => {
          if (!current.has(groupKey)) return current;
          const next = new Set(current);
          next.delete(groupKey);
          return next;
        });
      }
      setCommandOpen(false);
      setShortcutsOpen(false);
      setCommandQuery('');
    },
    [activeWorkspaceId, panes, sessions],
  );

  const toggleSessionGroup = useCallback((groupKey: SessionGroupKey) => {
    setCollapsedSessionGroups((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const toggleAgentNotifications = useCallback(async () => {
    if (notificationsEnabled) {
      setNotificationsEnabled(false);
      try {
        window.localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, 'false');
      } catch {
        // The preference still applies for this run.
      }
      setAnnouncement('Agent notifications turned off.');
      return;
    }

    if (!('Notification' in window)) {
      setAnnouncement('Desktop notifications are not available in this environment.');
      return;
    }

    let permission: NotificationPermission;
    try {
      permission =
        Notification.permission === 'default'
          ? await Notification.requestPermission()
          : Notification.permission;
    } catch {
      setAnnouncement('Relay could not request desktop notification permission.');
      return;
    }
    if (permission !== 'granted') {
      setAnnouncement('Desktop notification permission was not granted.');
      return;
    }

    setNotificationsEnabled(true);
    try {
      window.localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, 'true');
    } catch {
      // The preference still applies for this run.
    }
    setAnnouncement('Agent notifications turned on.');
  }, [notificationsEnabled]);

  useEffect(() => {
    const nextStates = new Map(sessions.map((session) => [session.id, session.state]));
    if (!hydrated || !notificationTrackingReadyRef.current) {
      previousSessionStatesRef.current = nextStates;
      if (hydrated) notificationTrackingReadyRef.current = true;
      return;
    }

    const canNotify =
      notificationsEnabled &&
      'Notification' in window &&
      Notification.permission === 'granted' &&
      (document.visibilityState === 'hidden' || !document.hasFocus());

    if (canNotify) {
      sessions.forEach((session) => {
        const previousState = previousSessionStatesRef.current.get(session.id);
        const needsInput =
          isAgentSession(session) &&
          session.state === 'done' &&
          session.exitCode === undefined &&
          previousState !== 'done';
        const failed = session.state === 'failed' && previousState !== 'failed';
        if (!previousState || (!needsInput && !failed)) return;

        const notification = new Notification(
          needsInput ? `${session.title} needs input` : `${session.title} failed`,
          {
            body: needsInput
              ? `Ready for your next instruction · ${compactPath(session.cwd ?? workspacePath)}`
              : `${session.command}${session.exitCode === undefined ? '' : ` · exit ${session.exitCode}`}`,
            tag: `relay-${session.id}-${session.state}`,
          },
        );
        notification.onclick = () => {
          window.focus();
          selectSession(session.id);
          notification.close();
        };
      });
    }

    previousSessionStatesRef.current = nextStates;
  }, [hydrated, notificationsEnabled, selectSession, sessions, workspacePath]);

  const closePane = useCallback(
    (paneId: string) => {
      if (panes.length === 1) {
        setAnnouncement('Relay keeps one session open at all times.');
        return;
      }

      const paneIndex = panes.findIndex((item) => item.id === paneId);
      const pane = panes[paneIndex];
      const closedSession = pane
        ? sessions.find((session) => session.id === pane.sessionId)
        : undefined;
      if (
        closedSession &&
        (closedSession.state === 'starting' ||
          closedSession.state === 'running' ||
          isAgentSession(closedSession)) &&
        !window.confirm(`Close ${closedSession.title} and stop its process?`)
      ) {
        return;
      }
      if (pane) window.relay?.killTerminal(pane.sessionId);
      if (pane) setSessions((items) => items.filter((session) => session.id !== pane.sessionId));
      if (pane?.sessionId === renamingSessionId) cancelRenaming();

      const next = panes.filter((item) => item.id !== paneId);
      setPanes(next);
      setLayout((current) => removePaneFromLayout(current, paneId) ?? current);
      setArrangement('custom');

      if (activePane === paneId) {
        setActivePane(next[Math.min(paneIndex, next.length - 1)]?.id ?? next[0].id);
      }
      if (pane) setAnnouncement(`${closedSession?.title ?? 'Session'} closed.`);
    },
    [activePane, activeWorkspaceId, cancelRenaming, panes, renamingSessionId, sessions],
  );

  const restartSession = useCallback((paneId: string, previous: Session) => {
    window.relay?.killTerminal(previous.id);
    const replacement = createSession(
      baseSessionKind(previous.command, previous.kind),
      previous.title,
      previous.command,
      previous.cwd,
    );
    setSessions((items) => items.map((session) => (session.id === previous.id ? replacement : session)));
    setPanes((items) => items.map((pane) => (pane.id === paneId ? { ...pane, sessionId: replacement.id } : pane)));
    setActivePane(paneId);
    setAnnouncement(`${replacement.title} restarted.`);
  }, [activeWorkspaceId]);

  const restoreStoppedSessions = useCallback(() => {
    const replacements = new Map(
      sessions
        .filter((session) => session.state === 'stopped')
        .map((session) => [
          session.id,
          createSession(
            baseSessionKind(session.command, session.kind),
            session.title,
            session.command,
            session.cwd,
          ),
        ]),
    );
    if (replacements.size === 0) return;
    setSessions((items) => items.map((session) => replacements.get(session.id) ?? session));
    setPanes((items) =>
      items.map((pane) => {
        const replacement = replacements.get(pane.sessionId);
        return replacement ? { ...pane, sessionId: replacement.id } : pane;
      }),
    );
    setAnnouncement(`${replacements.size} ${replacements.size === 1 ? 'session' : 'sessions'} restored.`);
  }, [activeWorkspaceId, sessions]);

  const cycleActivePane = useCallback(
    (step: 1 | -1) => {
      const ordered = paneIdsInLayout(layout);
      if (ordered.length < 2) return;
      const index = ordered.indexOf(activePane);
      const next = ordered[(index + step + ordered.length) % ordered.length];
      setActivePane(next);
    },
    [activePane, activeWorkspaceId, layout],
  );

  const tilePanes = useCallback((arrangement: Exclude<PaneArrangement, 'custom'>) => {
    setLayout((current) => {
      const paneIds = paneIdsInLayout(current);
      return arrangement === 'grid' ? balancedGridLayout(paneIds) : tiledLayout(paneIds, arrangement);
    });
    setArrangement(arrangement);
  }, [activeWorkspaceId]);

  const beginPaneResize = (
    event: React.PointerEvent<HTMLDivElement>,
    handle: SplitHandle,
  ) => {
    if (event.button !== 0 || draggedPaneRef.current) return;

    const deck = paneDeckRef.current;
    const node = layoutNodeAtPath(layout, handle.path);
    if (!deck || node?.type !== 'split') return;

    const deckBounds = deck.getBoundingClientRect();
    const splitAxisSize =
      handle.direction === 'horizontal'
        ? deckBounds.width * (handle.rect.width / 100)
        : deckBounds.height * (handle.rect.height / 100);
    if (splitAxisSize <= 0) return;

    const startWeights = splitWeights(node);
    const pairTotal =
      startWeights[handle.dividerIndex] + startWeights[handle.dividerIndex + 1];
    const minimumPixels =
      handle.direction === 'horizontal' ? MIN_PANE_WIDTH_PX : MIN_PANE_HEIGHT_PX;

    paneResizeRef.current = {
      pointerId: event.pointerId,
      handleId: handle.id,
      path: handle.path,
      dividerIndex: handle.dividerIndex,
      direction: handle.direction,
      startPointer: handle.direction === 'horizontal' ? event.clientX : event.clientY,
      splitAxisSize,
      minWeight: Math.min(minimumPixels / splitAxisSize, pairTotal / 2),
      startWeights,
    };
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setPaneResize({ id: handle.id, direction: handle.direction });
    setArrangement('custom');
  };

  const continuePaneResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const resize = paneResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;

    event.preventDefault();
    const pointer = resize.direction === 'horizontal' ? event.clientX : event.clientY;
    const delta = (pointer - resize.startPointer) / resize.splitAxisSize;
    const weights = [...resize.startWeights];
    const pairTotal =
      weights[resize.dividerIndex] + weights[resize.dividerIndex + 1];
    const nextBefore = Math.min(
      pairTotal - resize.minWeight,
      Math.max(resize.minWeight, weights[resize.dividerIndex] + delta),
    );
    weights[resize.dividerIndex] = nextBefore;
    weights[resize.dividerIndex + 1] = pairTotal - nextBefore;
    setLayout((current) =>
      updateSplitWeightsAtPath(current, resize.path, weights),
    );
  };

  const finishPaneResize = (
    event: React.PointerEvent<HTMLDivElement>,
    announce = true,
  ) => {
    const resize = paneResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;

    paneResizeRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setPaneResize(null);
    if (announce) setAnnouncement('Pane sizes updated.');
  };

  const resizePaneWithKeyboard = (
    event: React.KeyboardEvent<HTMLDivElement>,
    handle: SplitHandle,
  ) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      setLayout((current) =>
        balanceSplitDivider(current, handle.path, handle.dividerIndex),
      );
      setArrangement('custom');
      setAnnouncement('Adjacent panes balanced.');
      return;
    }

    const decreaseKey = handle.direction === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
    const increaseKey = handle.direction === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
    if (event.key !== decreaseKey && event.key !== increaseKey) return;

    event.preventDefault();
    const step = KEYBOARD_RESIZE_STEP * (event.shiftKey ? 4 : 1);
    const deckBounds = paneDeckRef.current?.getBoundingClientRect();
    const splitAxisSize = deckBounds
      ? handle.direction === 'horizontal'
        ? deckBounds.width * (handle.rect.width / 100)
        : deckBounds.height * (handle.rect.height / 100)
      : 0;
    const minimumPixels =
      handle.direction === 'horizontal' ? MIN_PANE_WIDTH_PX : MIN_PANE_HEIGHT_PX;
    const minimumWeight =
      splitAxisSize > 0 ? minimumPixels / splitAxisSize : KEYBOARD_RESIZE_STEP;
    setLayout((current) =>
      resizeSplitDivider(
        current,
        handle.path,
        handle.dividerIndex,
        event.key === decreaseKey ? -step : step,
        minimumWeight,
      ),
    );
    setArrangement('custom');
  };

  const finishPaneDrag = useCallback(() => {
    draggedPaneRef.current = null;
    setDraggedPane(null);
    setDropTarget(null);
  }, [activeWorkspaceId]);

  const dropPane = (event: React.DragEvent<HTMLElement>, targetPaneId: string) => {
    event.preventDefault();
    event.stopPropagation();
    const sourcePaneId = draggedPaneRef.current || event.dataTransfer.getData('text/plain');
    if (!sourcePaneId || sourcePaneId === targetPaneId) {
      finishPaneDrag();
      return;
    }

    const zone = dropZoneForPointer(event);
    setLayout((current) => movePaneInLayout(current, sourcePaneId, targetPaneId, zone));
    setArrangement('custom');
    setActivePane(sourcePaneId);
    finishPaneDrag();
  };

  const onStarted = useCallback((sessionId: string, pid: number, cwd: string) => {
    setSessions((items) =>
      items.map((session) =>
        session.id === sessionId
          ? {
              ...session,
              pid,
              cwd,
              state: session.state === 'starting' ? 'running' : session.state,
              lastActivityAt: session.state === 'starting' ? Date.now() : session.lastActivityAt,
            }
          : session,
      ),
    );
  }, [activeWorkspaceId]);

  const onExit = useCallback((sessionId: string, exitCode: number, title: string) => {
    setSessions((items) =>
      items.map((session) =>
        session.id === sessionId
          ? {
              ...session,
              state: exitCode === 0 ? 'done' : 'failed',
              exitCode,
              lastActivityAt: Date.now(),
            }
          : session,
        ),
    );
    setAnnouncement(
      exitCode === 0 ? `${title} finished.` : `${title} failed with exit code ${exitCode}.`,
    );
  }, [activeWorkspaceId]);

  const onStopped = useCallback((sessionId: string) => {
    setSessions((items) =>
      items.map((session) =>
        session.id === sessionId
          ? {
              ...session,
              state: 'stopped',
              lastActivityAt: Date.now(),
              pid: undefined,
              exitCode: undefined,
            }
          : session,
      ),
    );
  }, [activeWorkspaceId]);

  const onAgentKindChange = useCallback((sessionId: string, kind: SessionKind) => {
    setSessions((items) =>
      items.map((session) => {
        if (session.id !== sessionId || session.kind === kind) return session;

        const wasAgent = isAgentSession(session);
        const isAgent = agentKinds.has(kind);
        const state = isAgent
          ? session.state === 'failed' || session.state === 'stopped'
            ? session.state
            : 'running'
          : wasAgent && (session.state === 'done' || session.state === 'starting')
            ? 'running'
            : session.state;

        return {
          ...session,
          kind,
          state,
          lastActivityAt: Date.now(),
          exitCode: isAgent ? undefined : session.exitCode,
        };
      }),
    );
  }, [activeWorkspaceId]);

  const onCwdChange = useCallback((sessionId: string, cwd: string) => {
    setSessions((items) =>
      items.map((session) =>
        session.id === sessionId && session.cwd !== cwd ? { ...session, cwd } : session,
      ),
    );
  }, [activeWorkspaceId]);

  const onAgentSubmitted = useCallback((sessionId: string) => {
    setSessions((items) =>
      items.map((session) =>
        session.id === sessionId && isAgentSession(session) && session.state !== 'failed'
          ? { ...session, state: 'running', exitCode: undefined, lastActivityAt: Date.now() }
          : session,
      ),
    );
  }, [activeWorkspaceId]);

  const onAgentReady = useCallback((sessionId: string) => {
    setSessions((items) =>
      items.map((session) =>
        session.id === sessionId &&
          isAgentSession(session) &&
          (session.state === 'running' || session.state === 'starting')
          ? { ...session, state: 'done', exitCode: undefined, lastActivityAt: Date.now() }
          : session,
      ),
    );
  }, [activeWorkspaceId]);

  const onActivity = useCallback((sessionId: string, timestamp: number) => {
    setSessions((items) =>
      items.map((session) =>
        session.id === sessionId && timestamp > session.lastActivityAt
          ? { ...session, lastActivityAt: timestamp }
          : session,
      ),
    );
  }, [activeWorkspaceId]);

  const toggleRail = useCallback(() => {
    if (window.matchMedia('(max-width: 56rem)').matches) {
      setRailCollapsed(false);
      setMobileRailOpen((value) => !value);
      return;
    }
    setMobileRailOpen(false);
    setRailCollapsed((value) => !value);
  }, []);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const modifier = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      const target = event.target;
      const editingTarget =
        target instanceof HTMLElement
          ? target.closest('input, textarea, [contenteditable=\"true\"]')
          : null;
      // xterm uses a hidden textarea for all terminal keystrokes. Treating it
      // like a regular form field makes Relay's advertised pane shortcuts
      // unavailable during normal terminal use.
      const isEditing = Boolean(editingTarget && !editingTarget.closest('.xterm-helper-textarea'));

      if (modifier && key === 'k') {
        event.preventDefault();
        setCommandOpen((value) => {
          if (!value) setCommandQuery('');
          return !value;
        });
        setShortcutsOpen(false);
        return;
      }

      if (modifier && event.key === '/') {
        event.preventDefault();
        setCommandOpen(false);
        setShortcutsOpen((value) => !value);
        return;
      }

      if (commandOpen || shortcutsOpen) return;

      if (modifier && !event.shiftKey && key === 'b') {
        event.preventDefault();
        toggleRail();
        return;
      }

      if (event.key === 'Escape' && mobileRailOpen) {
        event.preventDefault();
        setMobileRailOpen(false);
        return;
      }

      if (event.key === 'Escape' && focusMode) {
        event.preventDefault();
        setFocusMode(false);
        return;
      }

      // Preserve native editing behavior inside rename and agent prompt fields.
      // The xterm helper textarea is excluded above, so pane management still
      // works while a terminal owns focus.
      if (isEditing) return;

      if (modifier && event.shiftKey && key === 'g') {
        event.preventDefault();
        tilePanes('grid');
        setAnnouncement('Panes arranged in a balanced grid.');
        return;
      }

      if (modifier && key === 'd' && !event.shiftKey) {
        event.preventDefault();
        addPane(launchers[0]);
        return;
      }

      if (modifier && event.shiftKey && key === 'w') {
        event.preventDefault();
        closePane(activePane);
        return;
      }

      if (modifier && (event.key === ']' || event.key === '[')) {
        event.preventDefault();
        cycleActivePane(event.key === ']' ? 1 : -1);
        return;
      }

      if (modifier && key === 't') {
        event.preventDefault();
        addPane(launchers[0]);
        return;
      }

      if (modifier && event.shiftKey && key === 'f') {
        event.preventDefault();
        setFocusMode((value) => !value);
        return;
      }

      if (modifier && /^[1-9]$/.test(event.key)) {
        const session = railSessions[Number(event.key) - 1];
        if (!session) return;
        event.preventDefault();
        selectSession(session.id);
      }
    };

    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [activePane, addPane, closePane, commandOpen, cycleActivePane, focusMode, mobileRailOpen, railSessions, selectSession, shortcutsOpen, tilePanes, toggleRail]);

  return (
    <>
      <a className="skip-link" href="#terminal-workspace">
        Skip to terminal workspace
      </a>

      <main
        className={`app-shell ${focusMode ? 'focus-mode' : ''} ${railCollapsed ? 'rail-collapsed' : ''} ${
          mobileRailOpen ? 'rail-mobile-open' : ''
        }`}
        data-theme={appTheme}
      >
        {!focusMode && (!railCollapsed || mobileRailOpen) && (
          <aside className="rail" aria-label="Workspace navigation">
            <header className="rail-brand">
              <div className="brand-lockup" aria-label="Relay">
                <span className="brand-mark">
                  <Icon name="relay" size={20} />
                </span>
                <strong>Relay</strong>
              </div>
            </header>

            <section className="rail-section workspace-section" aria-labelledby="workspaces-label">
              <div className="section-heading">
                <p className="section-label" id="workspaces-label">
                  Workspaces
                </p>
                <span className="section-count">{workspaces.length}</span>
                <button
                  type="button"
                  className="section-action"
                  onClick={() => void addWorkspace()}
                  aria-label="Add workspace"
                  title="Add a project workspace"
                >
                  <Icon name="plus" size={14} />
                </button>
              </div>

              <div className="workspace-list" role="list">
                {workspaces.map((workspace) => {
                  const selected = workspace.id === activeWorkspaceId;
                  const workspaceAttention = workspace.sessions.filter((session) => {
                    const group = sessionGroupKey(session);
                    return group === 'needs-input' || group === 'failed';
                  }).length;
                  return (
                    <div
                      className={`workspace-row ${workspaces.length > 1 ? 'closable' : ''}`}
                      role="listitem"
                      key={workspace.id}
                    >
                      <button
                        type="button"
                        className={`workspace-select ${selected ? 'selected' : ''}`}
                        aria-current={selected ? 'page' : undefined}
                        title={`${workspace.workspacePath ?? 'Home directory'} · ${workspace.sessions.length} ${
                          workspace.sessions.length === 1 ? 'terminal' : 'terminals'
                        }${workspaceAttention > 0 ? ` · ${workspaceAttention} need attention` : ''}`}
                        onClick={() => {
                          selectWorkspace(workspace.id);
                          setMobileRailOpen(false);
                        }}
                      >
                        <span className="workspace-icon">
                          <Icon name="folder" size={15} />
                        </span>
                        <span className="workspace-copy">
                          <strong>{workspace.workspacePath ? pathName(workspace.workspacePath) : 'Local workspace'}</strong>
                          <small>{compactPath(workspace.workspacePath)}</small>
                        </span>
                        <span
                          className={`workspace-tally ${workspaceAttention > 0 ? 'has-attention' : ''}`}
                          aria-label={`${workspace.sessions.length} ${
                            workspace.sessions.length === 1 ? 'terminal' : 'terminals'
                          }${workspaceAttention > 0 ? `, ${workspaceAttention} need attention` : ''}`}
                        >
                          {workspaceAttention > 0 ? workspaceAttention : workspace.sessions.length}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="workspace-row-action"
                        aria-label={`Close ${workspace.workspacePath ? pathName(workspace.workspacePath) : 'local'} workspace`}
                        title={
                          workspaces.length === 1
                            ? 'Keep at least one workspace open'
                            : `Close ${workspace.workspacePath ? pathName(workspace.workspacePath) : 'local'} workspace`
                        }
                        disabled={workspaces.length === 1}
                        onClick={() => closeWorkspace(workspace.id)}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="rail-section launch-section">
              <button
                className="new-session-button"
                type="button"
                onClick={openCommandCenter}
                title={`Start a session or open one (${MOD_KEY}K)`}
              >
                <Icon name="plus" size={16} />
                <span>New session</span>
              </button>
            </section>

            <section className="rail-section session-section grow" aria-labelledby="sessions-label">
              <div className="section-heading">
                <p className="section-label" id="sessions-label">
                  Agent queue
                </p>
                {attentionCount > 0 && (
                  <span
                    className="section-count attention-count has-attention"
                    title={`${attentionCount} ${attentionCount === 1 ? 'session needs' : 'sessions need'} attention`}
                    aria-label={`${attentionCount} ${attentionCount === 1 ? 'session needs' : 'sessions need'} attention`}
                  >
                    {attentionCount}
                  </span>
                )}
                <span className="section-actions">
                  <button
                    type="button"
                    className={`section-action notification-toggle ${notificationsEnabled ? 'enabled' : ''}`}
                    onClick={toggleAgentNotifications}
                    aria-label={`${notificationsEnabled ? 'Turn off' : 'Turn on'} agent notifications`}
                    aria-pressed={notificationsEnabled}
                    title={`${notificationsEnabled ? 'Turn off' : 'Turn on'} desktop notifications`}
                  >
                    <Icon name="bell" size={14} />
                  </button>
                  <button
                    type="button"
                    className="section-action"
                    onClick={openCommandCenter}
                    aria-label="Search sessions"
                    title="Search sessions"
                  >
                    <Icon name="search" size={14} />
                  </button>
                </span>
              </div>

              <div className="session-groups">
                {sessionGroups.map((group) => {
                  const collapsed = collapsedSessionGroups.has(group.key);
                  const groupLabelId = `session-group-${group.key}`;
                  const groupListId = `${groupLabelId}-list`;
                  return (
                    <section
                      key={group.key}
                      className={`session-group group-${group.key} ${group.sessions.length === 0 ? 'is-empty' : ''} ${collapsed ? 'is-collapsed' : ''}`}
                      aria-labelledby={groupLabelId}
                    >
                      <button
                        type="button"
                        className="session-group-heading"
                        disabled={group.sessions.length === 0}
                        aria-expanded={group.sessions.length > 0 ? !collapsed : undefined}
                        aria-controls={group.sessions.length > 0 ? groupListId : undefined}
                        onClick={() => toggleSessionGroup(group.key)}
                      >
                        <span className="session-group-marker" aria-hidden="true" />
                        <span className="session-group-title" id={groupLabelId}>{group.label}</span>
                        <span className="session-group-count">{group.sessions.length}</span>
                        <Icon name="chevron" size={13} className="session-group-chevron" />
                      </button>

                    {group.sessions.length > 0 && !collapsed && (
                      <div className="session-list" id={groupListId} role="list">
                        {group.sessions.map((session) => {
                          const index = railSessions.findIndex((item) => item.id === session.id);
                          const selected = activeSession?.id === session.id;
                          const renaming = renamingSessionId === session.id;
                          const sessionPane = panes.find((pane) => pane.sessionId === session.id);
                          return (
                            <div
                              key={session.id}
                              data-kind={session.kind}
                              className={`session-row ${selected ? 'selected' : ''} ${renaming ? 'renaming' : ''} ${
                                isAgentSession(session) && session.state === 'done' ? 'agent-ready' : ''
                              }`}
                              role="listitem"
                            >
                              {renaming ? (
                                <div className="session-rename-row">
                                  <span className="session-kind-icon">
                                    <Icon name={kindIcon[session.kind]} size={15} />
                                  </span>
                                  <RenameInput
                                    className="session-rename-input"
                                    value={renameDraft}
                                    ariaLabel={`Rename ${session.title}`}
                                    onChange={setRenameDraft}
                                    onCommit={commitRename}
                                    onCancel={cancelRenaming}
                                  />
                                </div>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="session-select"
                                    title={`Open ${session.title} · ${sessionStatusLabel(session)} · last activity ${activityDateLabel(session.lastActivityAt)}`}
                                    onClick={() => selectSession(session.id)}
                                    onDoubleClick={() => startRenaming(session)}
                                  >
                                    <span className="session-kind-icon">
                                      <Icon name={kindIcon[session.kind]} size={15} />
                                    </span>
                                    <span className="session-copy">
                                      <strong>{session.title}</strong>
                                      <small className="session-meta">
                                        <span className="session-path">
                                          {compactPath(session.cwd ?? workspacePath)}
                                        </span>
                                        <time
                                          dateTime={new Date(session.lastActivityAt).toISOString()}
                                          title={`Last activity ${activityDateLabel(session.lastActivityAt)}`}
                                        >
                                          {relativeActivityLabel(session.lastActivityAt, activityClock)}
                                        </time>
                                      </small>
                                    </span>
                                    <span
                                      className={`session-state-dot ${session.state}`}
                                      title={sessionStatusLabel(session)}
                                      aria-label={`Status: ${sessionStatusLabel(session)}`}
                                    >
                                      <span className={`dot ${session.state}`} />
                                    </span>
                                    {index < 9 && (
                                      <kbd className="session-shortcut">
                                        {MOD_KEY}{index + 1}
                                      </kbd>
                                    )}
                                  </button>
                                  <div
                                    className="session-row-actions"
                                    role="group"
                                    aria-label={`${session.title} actions`}
                                  >
                                    <button
                                      className="session-row-action rename-trigger"
                                      type="button"
                                      title={`Rename ${session.title}`}
                                      aria-label={`Rename ${session.title}`}
                                      onClick={() => startRenaming(session)}
                                    >
                                      <Icon name="pencil" size={14} />
                                    </button>
                                    {panes.length > 1 && sessionPane && (
                                      <button
                                        className="session-row-action close-session-trigger"
                                        type="button"
                                        title={`Close ${session.title}`}
                                        aria-label={`Close ${session.title}`}
                                        onClick={() => closePane(sessionPane.id)}
                                      >
                                        <Icon name="close" size={14} />
                                      </button>
                                    )}
                                  </div>
                                </>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                  );
                })}
              </div>
            </section>
          </aside>
        )}

        {mobileRailOpen && (
          <button
            type="button"
            className="rail-scrim"
            aria-label="Close workspace navigation"
            onClick={() => setMobileRailOpen(false)}
          />
        )}

        <section className="workspace" id="terminal-workspace" tabIndex={-1}>
          <header className="workspace-topbar">
            <div className="active-context">
              <div className="active-title-row">
                <h1>{workspaceName}</h1>
              </div>
              <p title={activeSession?.cwd ?? workspacePath}>
                <Icon name="branch" size={12} />
                <span>{activeSession?.branch ?? 'local'}</span>
                <span aria-hidden="true">·</span>
                <code>{compactPath(activeSession?.cwd ?? workspacePath)}</code>
              </p>
            </div>

            <div className="topbar-actions">
              {!focusMode && (
                <button
                  type="button"
                  className="toolbar-button sidebar-button"
                  onClick={toggleRail}
                  aria-pressed={mobileRailOpen || !railCollapsed}
                  aria-label={mobileRailOpen || !railCollapsed ? 'Hide workspace rail' : 'Show workspace rail'}
                  title={`${mobileRailOpen || !railCollapsed ? 'Hide' : 'Show'} workspace rail (${MOD_KEY}B)`}
                >
                  <Icon name="sidebar" />
                </button>
              )}
              {stoppedCount > 1 && (
                <button
                  type="button"
                  className="restore-all-button"
                  onClick={restoreStoppedSessions}
                  title="Restart stopped sessions"
                >
                  <Icon name="restart" size={14} />
                  Restore {stoppedCount}
                </button>
              )}
              <button
                type="button"
                className="toolbar-button quick-open-button"
                onClick={openCommandCenter}
                aria-label="Open command center"
                title={`Open command center (${MOD_KEY}K)`}
              >
                <Icon name="search" />
              </button>
              <button
                type="button"
                className="toolbar-button"
                onClick={openShortcuts}
                aria-label="Show keyboard shortcuts"
                title={`Show keyboard shortcuts (${MOD_KEY}/)`}
              >
                <Icon name="command" />
              </button>
              <div className="theme-switcher" role="group" aria-label="App color theme">
                <button
                  type="button"
                  className="toolbar-button"
                  onClick={() => setAppTheme('blue')}
                  aria-pressed={appTheme === 'blue'}
                  aria-label="Use blue theme"
                  title="Use blue theme"
                >
                  <span className="theme-swatch blue" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="toolbar-button"
                  onClick={() => setAppTheme('orange')}
                  aria-pressed={appTheme === 'orange'}
                  aria-label="Use orange theme"
                  title="Use orange theme"
                >
                  <span className="theme-swatch orange" aria-hidden="true" />
                </button>
              </div>

              {!focusMode && (
                <div className="layout-switcher" role="group" aria-label="Pane arrangement">
                  <button
                    type="button"
                    onClick={() => tilePanes('horizontal')}
                    aria-label="Arrange panes in columns"
                    aria-pressed={arrangement === 'horizontal'}
                    title="Arrange panes in columns"
                  >
                    <Icon name="columns" />
                  </button>
                  <button
                    type="button"
                    onClick={() => tilePanes('vertical')}
                    aria-label="Arrange panes in rows"
                    aria-pressed={arrangement === 'vertical'}
                    title="Arrange panes in rows"
                  >
                    <Icon name="rows" />
                  </button>
                  <button
                    type="button"
                    onClick={() => tilePanes('grid')}
                    aria-label="Arrange panes in a balanced grid"
                    aria-pressed={arrangement === 'grid'}
                    title="Arrange panes in a balanced grid"
                  >
                    <Icon name="grid" />
                  </button>
                </div>
              )}

              <button
                type="button"
                className="toolbar-button focus-button"
                onClick={() => setFocusMode((value) => !value)}
                aria-pressed={focusMode}
                title={`Toggle focus mode (${MOD_KEY}\u21e7F)`}
                aria-label={focusMode ? 'Exit focus mode' : 'Enter focus mode'}
              >
                <Icon name="focus" />
              </button>

              <button
                type="button"
                className="toolbar-button primary-action"
                onClick={() => addPane(launchers[0])}
                aria-label="New shell"
                title={`New shell (${MOD_KEY}T)`}
              >
                <Icon name="plus" />
              </button>
            </div>
          </header>

          <div className={`work-grid ${focusMode ? 'focus' : ''}`}>
            <section
              ref={paneDeckRef}
              className={[
                'pane-deck',
                paneResize ? 'resizing-' + paneResize.direction : '',
                draggedPane ? 'moving-pane' : '',
              ].filter(Boolean).join(' ')}
              aria-label="Terminal panes"
            >
              {panes.map((pane) => {
                const session = sessions.find((item) => item.id === pane.sessionId) ?? sessions[0];
                const isActive = pane.id === activePane;
                const rect = paneRects.get(pane.id);
                const paneDropTarget = dropTarget?.paneId === pane.id ? dropTarget : null;

                return (
                  <article
                    key={`${activeWorkspaceId}:${pane.id}`}
                    data-kind={session.kind}
                    className={`terminal-pane state-${session.state} ${isActive ? 'active' : ''} ${
                      session.state === 'done' ? 'done-pane' : ''
                    } ${
                      isAgentSession(session) && session.state === 'done' ? 'agent-ready' : ''
                    } ${draggedPane === pane.id ? 'dragging' : ''} ${paneDropTarget ? 'drop-target' : ''}`}
                    style={rect ? paneRectStyle(rect) : undefined}
                    aria-label={`${session.title} terminal`}
                    onClick={() => setActivePane(pane.id)}
                    onDragOver={(event) => {
                      const sourcePaneId = draggedPaneRef.current;
                      if (!sourcePaneId || sourcePaneId === pane.id) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'move';
                      const zone = dropZoneForPointer(event);
                      setDropTarget((current) =>
                        current?.paneId === pane.id && current.zone === zone
                          ? current
                          : { paneId: pane.id, zone },
                      );
                    }}
                    onDragLeave={(event) => {
                      const nextTarget = event.relatedTarget;
                      if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
                      setDropTarget((current) => (current?.paneId === pane.id ? null : current));
                    }}
                    onDrop={(event) => dropPane(event, pane.id)}
                  >
                    <div className="pane-toolbar">
                      <button
                        type="button"
                        className="drag-handle"
                        draggable
                        aria-label={`Move ${session.title}`}
                        aria-pressed={draggedPane === pane.id}
                        onClick={(event) => event.stopPropagation()}
                        onDragStart={(event) => {
                          draggedPaneRef.current = pane.id;
                          setDraggedPane(pane.id);
                          event.dataTransfer.effectAllowed = 'move';
                          event.dataTransfer.setData('text/plain', pane.id);
                        }}
                        onDragEnd={finishPaneDrag}
                        title="Drag to another pane edge to rearrange"
                      >
                        <Icon name="grip" size={17} />
                      </button>

                      <div className="pane-title">
                        <span className="pane-kind-icon">
                          <Icon name={kindIcon[session.kind]} size={15} />
                        </span>
                        <span className="pane-title-copy">
                          {focusMode && renamingSessionId === session.id ? (
                            <RenameInput
                              className="pane-rename-input"
                              value={renameDraft}
                              ariaLabel={`Rename ${session.title}`}
                              onChange={setRenameDraft}
                              onCommit={commitRename}
                              onCancel={cancelRenaming}
                            />
                          ) : (
                            <button
                              className="pane-title-button rename-trigger"
                              type="button"
                              draggable={false}
                              title={`Rename session · ${session.command}${session.pid ? ` · PID ${session.pid}` : ''}`}
                              aria-label={`Rename ${session.title}`}
                              onClick={(event) => {
                                event.stopPropagation();
                                startRenaming(session);
                              }}
                            >
                              <strong>{session.title}</strong>
                            </button>
                          )}
                          <span className="pane-cwd" title={session.cwd ?? workspacePath}>
                            {compactPath(session.cwd ?? workspacePath)}
                          </span>
                        </span>
                      </div>

                      <span
                        className={`status ${session.state}`}
                        title={sessionStatusLabel(session)}
                        aria-label={`Status: ${sessionStatusLabel(session)}`}
                      >
                        <span className={`dot ${session.state}`} />
                        {sessionStatusLabel(session)}
                      </span>

                      <div className="pane-actions">
                        {(session.state === 'failed' ||
                          (session.state === 'done' && session.exitCode !== undefined)) && (
                          <button
                            type="button"
                            className="icon-button restart-pane-button"
                            draggable={false}
                            onClick={(event) => {
                              event.stopPropagation();
                              restartSession(pane.id, session);
                            }}
                            title={`Restart · ${session.command}`}
                            aria-label={`Restart ${session.title}`}
                          >
                            <Icon name="restart" size={15} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-button close-pane-button"
                          draggable={false}
                          disabled={panes.length === 1}
                          onClick={(event) => {
                            event.stopPropagation();
                            closePane(pane.id);
                          }}
                          title={panes.length === 1 ? 'Keep at least one session open' : 'Close session'}
                          aria-label={`Close ${session.title}`}
                        >
                          <Icon name="close" size={15} />
                        </button>
                      </div>
                    </div>

                    {!hydrated ? (
                      <TerminalLoadingSurface session={session} />
                    ) : session.state === 'stopped' ? (
                      <StoppedSurface
                        session={session}
                        onRestart={() => restartSession(pane.id, session)}
                      />
                    ) : (
                      <TerminalSurface
                        session={session}
                        active={isActive}
                        appTheme={appTheme}
                        onActivate={() => setActivePane(pane.id)}
                        onStarted={onStarted}
                        onExit={onExit}
                        onStopped={onStopped}
                        onAgentSubmitted={onAgentSubmitted}
                        onAgentReady={onAgentReady}
                        onAgentKindChange={onAgentKindChange}
                        onCwdChange={onCwdChange}
                        onActivity={onActivity}
                        onDropNotice={setAnnouncement}
                      />
                    )}

                    {paneDropTarget && (
                      <div className={`drop-preview drop-${paneDropTarget.zone}`} aria-hidden="true">
                        <span>
                          {paneDropTarget.zone === 'center'
                            ? 'Swap positions'
                            : `Place ${paneDropTarget.zone}`}
                        </span>
                      </div>
                    )}
                  </article>
                );
              })}

              {!focusMode && !draggedPane && splitHandles.map((handle) => {
                const pairTotal = handle.beforeWeight + handle.afterWeight;
                const dividerValue = Math.round((handle.beforeWeight / pairTotal) * 100);
                const isResizing = paneResize?.id === handle.id;

                return (
                  <div
                    key={handle.id}
                    className={[
                      'pane-resizer',
                      'pane-resizer-' + handle.direction,
                      isResizing ? 'active' : '',
                    ].filter(Boolean).join(' ')}
                    style={splitHandleStyle(handle)}
                    role="separator"
                    tabIndex={0}
                    aria-label={
                      handle.direction === 'horizontal'
                        ? 'Resize panes to the left and right'
                        : 'Resize panes above and below'
                    }
                    aria-orientation={handle.direction === 'horizontal' ? 'vertical' : 'horizontal'}
                    aria-valuemin={5}
                    aria-valuemax={95}
                    aria-valuenow={dividerValue}
                    title="Drag to resize · Double-click or press Enter to balance"
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setLayout((current) =>
                        balanceSplitDivider(current, handle.path, handle.dividerIndex),
                      );
                      setArrangement('custom');
                      setAnnouncement('Adjacent panes balanced.');
                    }}
                    onKeyDown={(event) => resizePaneWithKeyboard(event, handle)}
                    onPointerDown={(event) => beginPaneResize(event, handle)}
                    onPointerMove={continuePaneResize}
                    onPointerUp={(event) => finishPaneResize(event)}
                    onPointerCancel={(event) => finishPaneResize(event, false)}
                    onLostPointerCapture={(event) => finishPaneResize(event, false)}
                  >
                    <span className="pane-resizer-line" aria-hidden="true" />
                  </div>
                );
              })}
            </section>
          </div>
        </section>
      </main>

      <CommandCenter
        open={commandOpen}
        query={commandQuery}
        sessions={sessions}
        activeSessionId={activeSession?.id}
        agentDependencies={agentDependencies}
        onQueryChange={setCommandQuery}
        onLaunch={(launcher) => {
          addPane(launcher);
          setCommandOpen(false);
          setCommandQuery('');
        }}
        onSelectSession={selectSession}
        onAddWorkspace={addWorkspace}
        onClose={() => setCommandOpen(false)}
      />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <div
        className={`app-toast ${announcement ? 'visible' : ''}`}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {announcement && (
          <>
            <span className="app-toast-dot" aria-hidden="true" />
            <span>{announcement}</span>
          </>
        )}
      </div>
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);

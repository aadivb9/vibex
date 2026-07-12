export {};

type RelaySessionKind = 'codex' | 'claude' | 'shell' | 'server' | 'git';
type RelaySessionState = 'starting' | 'running' | 'done' | 'idle' | 'failed' | 'stopped';
type RelayLayoutNode =
  | { type: 'pane'; paneId: string }
  | {
      type: 'split';
      direction: 'horizontal' | 'vertical';
      children: RelayLayoutNode[];
      weights?: number[];
    };

type RelayWorkspaceContents = {
  workspacePath: string | null;
  sessions: Array<{
    id: string;
    title: string;
    command: string;
    branch: string;
    kind: RelaySessionKind;
    state: RelaySessionState;
    lastActivityAt?: number;
    cwd?: string;
  }>;
  panes: Array<{ id: string; sessionId: string }>;
  layout: RelayLayoutNode;
  activePane: string;
  focusMode: boolean;
  arrangement: 'custom' | 'horizontal' | 'vertical' | 'grid';
};

type RelayLegacyWorkspaceSnapshot = RelayWorkspaceContents & { version: 1 };
type RelayProjectWorkspaceSnapshot = RelayWorkspaceContents & { id: string };
type RelaySnapshot = {
  version: 2;
  activeWorkspaceId: string;
  workspaces: RelayProjectWorkspaceSnapshot[];
};
type RelayPersistedSnapshot = RelayLegacyWorkspaceSnapshot | RelaySnapshot;

type RelayTerminalConnection = {
  id: string;
  pid: number;
  cwd: string;
  shell: string;
  command: string;
  kind: RelaySessionKind;
  title: string;
  sequence: number;
  replay: string;
  reused: boolean;
};

type RelayLiveTerminal = Omit<RelayTerminalConnection, 'replay'>;
type RelayAgentDependency = { available: boolean; executable: string | null };

declare global {
  interface Window {
    relay?: {
      chooseFolder: () => Promise<string | null>;
      bootstrapWorkspace: () => Promise<{
        snapshot: RelayPersistedSnapshot | null;
        liveTerminals: RelayLiveTerminal[];
      }>;
      saveWorkspace: (snapshot: RelayPersistedSnapshot) => Promise<boolean>;
      getAgentDependencies: () => Promise<{
        codex: RelayAgentDependency;
        claude: RelayAgentDependency;
      }>;
      getGitBranch: (cwd: string) => Promise<string | null>;
      openExternal: (url: string) => Promise<boolean>;
      readFileReference: (reference: {
        terminalId: string;
        path: string;
        line?: number;
        endLine?: number;
        column?: number;
      }) => Promise<{
        path: string;
        relativePath: string;
        content: string;
        line: number;
        endLine: number;
        column: number;
      }>;
      getPathForFile: (file: File) => string | null;
      createTerminal: (options: {
        id: string;
        command?: string;
        cwd?: string;
        kind?: RelaySessionKind;
        title?: string;
        cols?: number;
        rows?: number;
      }) => Promise<RelayTerminalConnection>;
      attachTerminal: (id: string) => Promise<RelayTerminalConnection | null>;
      detachTerminal: (id: string) => void;
      writeTerminal: (id: string, data: string) => void;
      submitTerminal: (id: string, text: string) => Promise<void>;
      resizeTerminal: (id: string, cols: number, rows: number) => void;
      killTerminal: (id: string) => void;
      onTerminalData: (callback: (payload: { id: string; data: string; sequence: number }) => void) => () => void;
      onTerminalExit: (
        callback: (payload: { id: string; exitCode: number; signal?: number }) => void,
      ) => () => void;
      onTerminalProcess: (
        callback: (payload: { id: string; process: string; kind: RelaySessionKind }) => void,
      ) => () => void;
      onTerminalCwd: (
        callback: (payload: { id: string; cwd: string }) => void,
      ) => () => void;
    };
  }
}

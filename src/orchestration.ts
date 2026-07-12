export type AgentProvider = 'codex' | 'claude';
export type AgentRole = 'lead' | 'builder' | 'reviewer' | 'tester' | 'investigator';
export type TaskState =
  | 'queued'
  | 'ready'
  | 'running'
  | 'waiting'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type RunState = 'draft' | 'running' | 'attention' | 'verifying' | 'completed' | 'failed' | 'cancelled';
export type AttentionKind = 'input' | 'approval' | 'blocked' | 'failure';
export type RunTemplateId = 'ship' | 'investigate' | 'review';

export type TaskAttention = {
  kind: AttentionKind;
  message: string;
  createdAt: number;
};

export type AgentTask = {
  id: string;
  title: string;
  instruction: string;
  role: AgentRole;
  provider: AgentProvider;
  state: TaskState;
  progress: number;
  dependsOn: string[];
  sessionId?: string;
  attention?: TaskAttention;
  attempt: number;
  maxAttempts: number;
  createdAt: number;
  updatedAt: number;
};

export type GoalRun = {
  version: 1;
  id: string;
  objective: string;
  workspaceId: string;
  templateId: RunTemplateId;
  state: RunState;
  tasks: AgentTask[];
  iteration: number;
  maxIterations: number;
  createdAt: number;
  updatedAt: number;
};

export type RunTemplate = {
  id: RunTemplateId;
  name: string;
  description: string;
  tasks: Array<{
    key: string;
    title: string;
    role: AgentRole;
    provider: AgentProvider;
    instruction: string;
    dependsOn?: string[];
  }>;
};

export type SessionProjection<T> = {
  id: (session: T) => string;
  state: (session: T) => 'starting' | 'running' | 'done' | 'idle' | 'failed' | 'stopped';
};

export type RunProgress = {
  completed: number;
  active: number;
  attention: number;
  total: number;
  percent: number;
};

export const RUN_TEMPLATES: RunTemplate[] = [
  {
    id: 'ship',
    name: 'Build + verify',
    description: 'Implementation and test strategy run in parallel, then an independent reviewer closes the loop.',
    tasks: [
      {
        key: 'build',
        title: 'Implement the objective',
        role: 'builder',
        provider: 'codex',
        instruction:
          'Own the implementation. Inspect the repository, make the requested changes, preserve unrelated work, and run focused verification. Report changed files and evidence.',
      },
      {
        key: 'tests',
        title: 'Design verification',
        role: 'tester',
        provider: 'claude',
        instruction:
          'Independently inspect the objective and repository. Identify edge cases, propose focused verification, and run safe read-only checks while implementation proceeds. Do not overwrite unrelated changes.',
      },
      {
        key: 'review',
        title: 'Review the result',
        role: 'reviewer',
        provider: 'codex',
        dependsOn: ['build', 'tests'],
        instruction:
          'Review the completed implementation against the objective. Inspect the diff, run the most relevant checks, fix high-confidence defects, and provide an evidence-backed verdict.',
      },
    ],
  },
  {
    id: 'investigate',
    name: 'Investigate',
    description: 'Two independent investigators explore competing causes before a lead synthesizes the answer.',
    tasks: [
      {
        key: 'trace',
        title: 'Trace the behavior',
        role: 'investigator',
        provider: 'codex',
        instruction: 'Trace the relevant runtime and data flow. Reproduce the issue if safe and return concrete evidence with file references.',
      },
      {
        key: 'challenge',
        title: 'Challenge assumptions',
        role: 'investigator',
        provider: 'claude',
        instruction: 'Investigate independently, look for counterexamples and edge cases, and rank plausible causes using repository evidence.',
      },
      {
        key: 'synthesis',
        title: 'Synthesize findings',
        role: 'lead',
        provider: 'codex',
        dependsOn: ['trace', 'challenge'],
        instruction: 'Synthesize the investigators’ evidence, resolve disagreements, and produce the smallest high-confidence fix or recommendation.',
      },
    ],
  },
  {
    id: 'review',
    name: 'Parallel review',
    description: 'Correctness, resilience, and UX reviewers inspect the same change from distinct angles.',
    tasks: [
      {
        key: 'correctness',
        title: 'Correctness review',
        role: 'reviewer',
        provider: 'codex',
        instruction: 'Review for correctness, regressions, state races, and missing tests. Fix only high-confidence issues and cite evidence.',
      },
      {
        key: 'resilience',
        title: 'Resilience review',
        role: 'reviewer',
        provider: 'claude',
        instruction: 'Review security boundaries, failure handling, performance, accessibility, and edge cases. Rank findings by impact.',
      },
      {
        key: 'verdict',
        title: 'Release verdict',
        role: 'lead',
        provider: 'codex',
        dependsOn: ['correctness', 'resilience'],
        instruction: 'Reconcile both reviews, run final verification, address release-blocking issues, and give a concise ship/no-ship verdict.',
      },
    ],
  },
];

const terminalStates = new Set(['completed', 'failed', 'cancelled'] satisfies TaskState[]);

function uid(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function nextRunState(run: GoalRun): RunState {
  if (run.tasks.every((task) => task.state === 'completed' || task.state === 'cancelled')) return 'completed';
  if (run.tasks.some((task) => task.attention || task.state === 'blocked' || task.state === 'failed')) return 'attention';
  if (run.tasks.some((task) => task.state === 'running' || task.state === 'waiting')) return 'running';
  if (run.tasks.some((task) => task.state === 'ready')) return 'running';
  return run.state;
}

function unlockTasks(tasks: AgentTask[], now: number): AgentTask[] {
  const completed = new Set(tasks.filter((task) => task.state === 'completed').map((task) => task.id));
  return tasks.map((task) =>
    task.state === 'queued' && task.dependsOn.every((dependency) => completed.has(dependency))
      ? { ...task, state: 'ready', updatedAt: now }
      : task,
  );
}

export function createGoalRun(options: {
  objective: string;
  workspaceId: string;
  templateId?: RunTemplateId;
  maxIterations?: number;
  providerPreference?: AgentProvider;
  now?: number;
}): GoalRun {
  const objective = options.objective.trim();
  if (!objective) throw new Error('A mission objective is required.');
  const template = RUN_TEMPLATES.find((candidate) => candidate.id === (options.templateId ?? 'ship'))!;
  const now = options.now ?? Date.now();
  const idByKey = new Map(template.tasks.map((task) => [task.key, uid('task')]));
  const tasks: AgentTask[] = template.tasks.map((task) => ({
    id: idByKey.get(task.key)!,
    title: task.title,
    instruction: `${task.instruction}\n\nMission objective:\n${objective}`,
    role: task.role,
    provider: options.providerPreference ?? task.provider,
    state: task.dependsOn?.length ? 'queued' : 'ready',
    progress: 0,
    dependsOn: (task.dependsOn ?? []).map((key) => idByKey.get(key)!),
    attempt: 0,
    maxAttempts: 2,
    createdAt: now,
    updatedAt: now,
  }));
  return {
    version: 1,
    id: uid('run'),
    objective,
    workspaceId: options.workspaceId,
    templateId: template.id,
    state: 'running',
    tasks,
    iteration: 0,
    maxIterations: Math.max(1, Math.min(12, Math.round(options.maxIterations ?? 4))),
    createdAt: now,
    updatedAt: now,
  };
}

export function bindTaskSession(run: GoalRun, taskId: string, sessionId: string, now = Date.now()): GoalRun {
  const tasks = run.tasks.map((task) =>
    task.id === taskId
      ? { ...task, sessionId, state: 'running' as TaskState, progress: Math.max(5, task.progress), attempt: task.attempt + 1, updatedAt: now }
      : task,
  );
  return { ...run, tasks, state: nextRunState({ ...run, tasks }), updatedAt: now };
}

export function transitionTask(run: GoalRun, taskId: string, state: TaskState, now = Date.now()): GoalRun {
  let tasks = run.tasks.map((task) => {
    if (task.id !== taskId || terminalStates.has(task.state)) return task;
    const attention = state === 'failed'
      ? { kind: 'failure' as AttentionKind, message: `${task.title} failed and needs review.`, createdAt: now }
      : state === 'blocked'
        ? { kind: 'blocked' as AttentionKind, message: `${task.title} is blocked.`, createdAt: now }
        : state === 'waiting'
          ? { kind: 'input' as AttentionKind, message: `${task.title} needs input.`, createdAt: now }
          : undefined;
    return {
      ...task,
      state,
      progress: state === 'completed' ? 100 : state === 'running' ? Math.max(12, task.progress) : task.progress,
      attention,
      updatedAt: now,
    };
  });
  tasks = unlockTasks(tasks, now);
  const next = { ...run, tasks, updatedAt: now };
  return { ...next, state: nextRunState(next) };
}

export function reconcileSessions<T>(run: GoalRun, sessions: T[], projection: SessionProjection<T>, now = Date.now()): GoalRun {
  const byId = new Map(sessions.map((session) => [projection.id(session), projection.state(session)]));
  let next = run;
  run.tasks.forEach((task) => {
    if (!task.sessionId || terminalStates.has(task.state)) return;
    const state = byId.get(task.sessionId);
    if (state === 'failed' || state === 'stopped') next = transitionTask(next, task.id, 'failed', now);
    else if (state === 'done') next = transitionTask(next, task.id, 'waiting', now);
    else if (state === 'starting' || state === 'running') next = transitionTask(next, task.id, 'running', now);
  });
  return next;
}

export function resolveTask(run: GoalRun, taskId: string, now = Date.now()): GoalRun {
  return transitionTask(run, taskId, 'completed', now);
}

export function retryTask(run: GoalRun, taskId: string, now = Date.now()): GoalRun {
  const tasks = run.tasks.map((task) =>
    task.id === taskId && task.attempt < task.maxAttempts
      ? { ...task, state: 'ready' as TaskState, attention: undefined, sessionId: undefined, progress: 0, updatedAt: now }
      : task,
  );
  const next = { ...run, tasks, iteration: Math.min(run.maxIterations, run.iteration + 1), updatedAt: now };
  return { ...next, state: nextRunState(next) };
}

export function cancelRun(run: GoalRun, now = Date.now()): GoalRun {
  return {
    ...run,
    state: 'cancelled',
    tasks: run.tasks.map((task) =>
      terminalStates.has(task.state) ? task : { ...task, state: 'cancelled', attention: undefined, updatedAt: now },
    ),
    updatedAt: now,
  };
}

export function selectDispatchableTasks(run: GoalRun) {
  return run.state === 'cancelled' || run.state === 'completed'
    ? []
    : run.tasks.filter((task) => task.state === 'ready' && !task.sessionId);
}

export function selectRunProgress(run: GoalRun): RunProgress {
  const completed = run.tasks.filter((task) => task.state === 'completed').length;
  const active = run.tasks.filter((task) => task.state === 'running' || task.state === 'ready').length;
  const attention = run.tasks.filter((task) => task.attention).length;
  const total = run.tasks.length;
  return { completed, active, attention, total, percent: total ? Math.round((completed / total) * 100) : 0 };
}

export function serializeGoalRun(run: GoalRun) {
  return JSON.stringify(run);
}

export function restoreGoalRun(input: unknown): GoalRun | null {
  try {
    const value = typeof input === 'string' ? JSON.parse(input) : input;
    if (!value || typeof value !== 'object') return null;
    const run = value as Partial<GoalRun>;
    if (run.version !== 1 || typeof run.id !== 'string' || typeof run.objective !== 'string' || typeof run.workspaceId !== 'string' || !Array.isArray(run.tasks)) return null;
    if (!RUN_TEMPLATES.some((template) => template.id === run.templateId)) return null;
    if (!run.tasks.every((task) => task && typeof task.id === 'string' && typeof task.title === 'string')) return null;
    return run as GoalRun;
  } catch {
    return null;
  }
}

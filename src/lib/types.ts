// Shapes from DESIGN.md section 2. These are the contract between the UI and
// the two backends; nothing here is inferred from a live response.

export type ProjectStatus = 'active' | 'dormant' | 'dead';
export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'abandoned';
export type AgentStatus = 'working' | 'idle' | 'blocked' | 'done' | 'unknown';

export interface TaskCounts {
  queued: number;
  running: number;
  done: number;
  failed: number;
  abandoned: number;
}

export interface Task {
  id: number;
  project_id: number;
  title: string;
  status: TaskStatus;
  session_ref: string;
  result_summary: string;
  created_at: string;
  updated_at: string;
}

export interface SummaryProject {
  id: number;
  name: string;
  description?: string;
  status: ProjectStatus;
  created_at: string;
  updated_at: string;
  /**
   * When anything last happened on this project: the project row, any of its
   * tasks, or any event on those tasks. projtrack computes it and turns a
   * project dormant once it is older than `dormant_after_hours`.
   *
   * Optional because a projtrack from before automatic dormancy does not send
   * it, and the app still has to render against one.
   */
  last_activity?: string;
  running_tasks: Task[];
  open_tasks: Task[];
  task_counts: TaskCounts;
  /** Additive Open Loops enrichment (OPEN-LOOPS-SPEC v8 §4.2). */
  open_loops_count?: number;
  open_loops?: OpenLoop[];
}

export interface Summary {
  generated_at: string;
  status: string;
  /** How long a project may go untouched before projtrack marks it dormant. */
  dormant_after_hours?: number;
  projects_shown: number;
  running_tasks: number;
  queued_tasks: number;
  projects: SummaryProject[];
  /** Additive Open Loops summary fields (OPEN-LOOPS-SPEC v8 §4.2). */
  open_loops_count?: number;
  snoozed_loops_count?: number;
  uncertain_loops_count?: number;
  open_loops?: OpenLoop[];
}

/** Base project row returned by POST /projects and PATCH /projects/:id (no `tasks` array). */
export interface Project {
  id: number;
  name: string;
  description: string;
  status: ProjectStatus;
  created_at: string;
  updated_at: string;
  /** See SummaryProject.last_activity. */
  last_activity?: string;
}

export interface ProjectDetail extends Project {
  tasks: Task[];
}

export interface TaskEvent {
  id: number;
  task_id: number;
  note: string;
  created_at: string;
}

export interface TaskDetail extends Task {
  events: TaskEvent[];
}

export interface Pane {
  /** `w95:p1` on this laptop, `box/w1:p1` on another machine. */
  pane_id: string;
  /** Which machine the pane is on. 'local' is this laptop. */
  machine: string;
  workspace_id: string;
  /** Human-readable Herdr workspace name for grouping on mobile. */
  workspace_label?: string;
  tab_id?: string | null;
  tab_label?: string | null;
  label: string;
  cwd: string;
  agent_status: AgentStatus;
  /**
   * Which agent holds the pane: 'claude', 'codex', 'agy', 'shell', or 'unknown'.
   *
   * Optional because a bridge older than this field simply omits it, and the
   * transcript parser copes with either TUI without being told which it has.
   */
  provider?: string;
  has_agent?: boolean;
  /** Durable occupant identity for guarded pane I/O (Phase 2A/2B). */
  terminal_id?: string;
  occupancy_seq?: number;
  agent_session_id?: string | null;
  /** HTTP runner pane listings use `session_id` for the same agent session identifier. */
  session_id?: string | null;
  /** Unique live Herdr agent name used for atomic guarded writes. */
  agent_name?: string | null;
  git_branch?: string | null;
  state?: FleetPaneState;
}

export interface Workspace {
  workspace_id: string;
  label: string;
  tab_count: number;
  pane_count: number;
  agent_status?: AgentStatus;
  machine: string;
}

export interface WorkspacesResponse {
  /** Present on multi-machine hubs (`GET /workspaces?machine=<host>`). */
  machine?: string;
  workspaces: Workspace[];
}

export type CreatePaneKind = 'shell' | 'claude' | 'codex' | 'agy';

export interface CreatedPane {
  pane_id: string;
  machine: string;
  workspace_id: string;
  tab_id: string | null;
  provider: string;
}

export interface Machine {
  name: string;
  reachable: boolean;
  /** What to call it. For `local` this is the hub's own name, wherever it runs. */
  label?: string | null;
  /** Optional transport type reported by newer hubs (`http`, `socket`, or `local`). */
  transport?: 'http' | 'socket' | 'local';
  is_hub?: boolean;
  /** Optional explicit capability advertisement from newer hubs. */
  can_create_tabs?: boolean;
  features?: string[];
}

export interface MachinesMeta {
  capabilities?: {
    multi_machine_tabs?: boolean;
  };
  features?: string[];
  multi_machine_tabs?: boolean;
}

export interface MachinesResponse extends MachinesMeta {
  machines: Machine[];
}

export interface PaneRead {
  pane_id: string;
  machine?: string;
  agent_status: AgentStatus;
  read_at: string;
  text: string;
  /** Optional fresh occupant identity returned by guarded-I/O hubs (Phase 2A §3.1). */
  terminal_id?: string;
  provider?: string;
  has_agent?: boolean;
  agent_session_id?: string | null;
  session_id?: string | null;
  agent_name?: string | null;
  occupancy_seq?: number;
}

/** Optional guarded-I/O preconditions carried on /send, /keys, and /text. */
export interface PanePreconditions {
  expected_terminal_id?: string;
  expected_provider?: string;
  expected_agent_session_id?: string | null;
  expected_occupancy_seq?: number;
}

// ---------- Unified Fleet (Phase 2A / 2B: GET /projtrack/fleet) ----------

export type ProjectKind = 'repo' | 'personal' | 'unclassified';
export type WorkspaceRole = 'project' | 'unsorted' | 'inbox' | 'ignored';
export type FleetPaneState = 'live' | 'offline';
export type SnapshotStatus =
  | 'never'
  | 'complete'
  | 'partial'
  | 'legacy'
  | 'unreachable'
  | 'herdr_down';

export interface FleetMachine {
  machine: string;
  config_name?: string;
  is_hub?: boolean;
  label?: string | null;
  /** Optional transport mode (`http`, `socket`, or `local`) for capability-aware UI. */
  transport?: 'http' | 'socket' | 'local';
  features?: string[];
  reachable: boolean;
  herdr_available?: boolean;
  last_transport_ok_at?: string | null;
  last_complete_snapshot_at?: string | null;
  last_snapshot_status?: SnapshotStatus;
  grace_until?: string | null;
  last_poll_err?: string;
  workspace_count?: number;
  pane_count?: number;
  updated_at?: string | null;
}

export interface FleetPaneTask {
  id: number;
  title: string;
  status: TaskStatus;
  owns_project_id: number;
  placement_mismatch?: boolean;
}

export interface FleetPane {
  machine: string;
  terminal_id: string;
  pane_id: string;
  bridge_pane_id: string;
  occupancy_seq: number;
  provider: string;
  has_agent: boolean;
  agent_status: AgentStatus;
  agent_session_id?: string | null;
  session_id?: string | null;
  agent_name?: string | null;
  workspace_binding_id?: number | null;
  workspace_id: string;
  workspace_label: string;
  tab_id?: string | null;
  tab_label?: string | null;
  cwd: string;
  git_probe_state?: string;
  git_remote_norm?: string | null;
  repo_slug?: string | null;
  git_branch?: string | null;
  is_worktree?: boolean;
  focused?: boolean;
  state: FleetPaneState;
  dispatch_provenance?: 'dispatched' | 'manual';
  last_active_at?: string | null;
  last_seen_at?: string | null;
  kind?: 'ai' | 'shell';
  guard?: PanePreconditions | null;
  task?: FleetPaneTask | null;
}

export interface FleetWorkspaceSuggestion {
  project_id?: number | null;
  project_name?: string | null;
  reason?: string;
}

export interface FleetWorkspace {
  binding_id?: number;
  id?: number;
  machine: string;
  workspace_id: string;
  generation: number;
  project_id?: number | null;
  role: WorkspaceRole;
  binding_source?: string;
  label: string;
  tab_count: number;
  pane_count: number;
  agent_status?: AgentStatus;
  state: FleetPaneState;
  reachable?: boolean;
  suggestion?: FleetWorkspaceSuggestion | null;
  suggested_project_id?: number | null;
  suggested_project_name?: string | null;
  suggestion_reason?: string;
  last_seen_at?: string | null;
  panes: FleetPane[];
}

export interface FleetQueuedJob {
  id: number;
  request_id?: string;
  project_id: number;
  title: string;
  status: string;
  target_machine?: string | null;
  claimed_by?: string | null;
  needs?: { tools?: string[]; [key: string]: unknown } | null;
  project?: string | null;
  cwd?: string | null;
  created_at?: string;
  updated_at?: string;
  expires_at?: string | null;
}

export interface FleetCheckout {
  id?: number;
  machine: string;
  path: string;
  git_remote_norm?: string | null;
  repo_slug?: string | null;
  is_primary?: boolean;
}

export interface FleetRouting {
  project_kind: ProjectKind;
  preferred_machine?: string | null;
  personal_cwd?: string | null;
  routing_note?: string;
  name_locked?: boolean;
  last_live_activity_at?: string | null;
  checkouts?: FleetCheckout[];
  aliases?: string[];
}

export interface FleetHostGroup {
  machine: string;
  reachable: boolean;
  state: FleetPaneState;
  workspaces: FleetWorkspace[];
  panes: FleetPane[];
  ai_panes: FleetPane[];
  shell_panes: FleetPane[];
}

export interface FleetUnlinkedTask extends Task {
  reason?: string;
}

export interface FleetProject {
  id: number;
  name: string;
  description?: string;
  status: ProjectStatus;
  created_at: string;
  updated_at: string;
  last_activity?: string;
  routing?: FleetRouting | null;
  project_kind?: ProjectKind;
  preferred_machine?: string | null;
  routing_note?: string;
  checkouts?: FleetCheckout[];
  hosts?: string[];
  has_live_work?: boolean;
  workspaces?: FleetWorkspace[];
  host_groups?: FleetHostGroup[];
  panes: FleetPane[];
  queued_jobs?: FleetQueuedJob[];
  queued_tasks?: Task[];
  unlinked_running_tasks?: FleetUnlinkedTask[];
  stale_queued_jobs?: FleetQueuedJob[];
  history?: {
    tasks?: Task[];
    sessions?: HistorySession[];
  };
  task_counts?: TaskCounts;
  counts?: {
    live_panes?: number;
    offline_panes?: number;
    ai_panes?: number;
    shell_panes?: number;
    working?: number;
    blocked?: number;
    cached_offline_blocked?: number;
    shells?: number;
    queued?: number;
    queued_jobs?: number;
    queued_tasks?: number;
    stale_queued_jobs?: number;
    unlinked_running?: number;
    unlinked_running_tasks?: number;
    archived_tasks?: number;
    archived_sessions?: number;
    /** Additive Open Loops counts (OPEN-LOOPS-SPEC v8 §4.2). */
    open_loops?: number;
    snoozed_loops?: number;
    uncertain_loops?: number;
    open_loops_p0?: number;
  };
  /** Additive Open Loops per-project list (OPEN-LOOPS-SPEC v8 §4.2). */
  open_loops?: OpenLoop[];
  /** Optional flat Open Loops enrichment aliases for forward/backward compatibility. */
  open_loops_count?: number;
  open_loops_p0_count?: number;
  open_loops_top?: OpenLoop[];
}

export interface FleetTotals {
  working: number;
  blocked: number;
  cached_offline_blocked?: number;
  queued: number;
  unlinked_running?: number;
  stale_queued?: number;
  live_panes?: number;
  offline_panes?: number;
  unsorted_workspaces?: number;
  ignored_workspaces?: number;
  projects?: number;
  active_projects?: number;
  live_projects?: number;
  /** Additive Open Loops fleet totals (OPEN-LOOPS-SPEC v8 §4.2). */
  open_loops?: number;
  snoozed_loops?: number;
  uncertain_loops?: number;
  open_loops_p0?: number;
}

export interface FleetResponse {
  generated_at: string;
  sync_mode?: string;
  hub_machine?: string;
  passive?: boolean;
  dormant_after_hours?: number;
  totals: FleetTotals;
  machines: FleetMachine[];
  projects: FleetProject[];
  unsorted_workspaces: FleetWorkspace[];
  ignored_workspaces?: FleetWorkspace[];
  unlinked_running_tasks?: FleetUnlinkedTask[];
  stale_queued_jobs?: FleetQueuedJob[];
}

export interface FleetQueryOptions {
  status?: ProjectStatus | 'all';
  machine?: string;
  includeIgnored?: boolean;
  historyLimit?: number;
}

export type WorkspaceTarget =
  | { binding_id: number; machine?: string; workspace_id?: string }
  | { binding_id?: undefined; machine: string; workspace_id: string };

export type LinkWorkspaceRequest = WorkspaceTarget & {
  project_id: number;
  add_alias?: boolean;
  client_op_id?: string;
};

/** `POST /workspaces/rebind` is strictly an alias of `POST /workspaces/link`. */
export type RebindWorkspaceRequest = LinkWorkspaceRequest;

export type CreateProjectFromWorkspaceRequest = WorkspaceTarget & {
  name?: string;
  description?: string;
  project_kind?: ProjectKind;
  preferred_machine?: string | null;
  personal_cwd?: string | null;
  routing_note?: string;
  add_alias?: boolean;
  client_op_id?: string;
};

export type IgnoreWorkspaceRequest = WorkspaceTarget & {
  ignored: boolean;
  client_op_id?: string;
};

export interface CreateProjectRequest {
  name: string;
  description?: string;
}

export interface UpdateProjectRoutingRequest {
  project_kind?: ProjectKind;
  preferred_machine?: string | null;
  personal_cwd?: string | null;
  routing_note?: string;
  name_locked?: boolean;
  client_op_id?: string;
}

export interface LinkWorkspaceResponse {
  ok: boolean;
  action: string;
  workspace: FleetWorkspace;
  project: { id: number; name: string; status: ProjectStatus };
  panes_updated: number;
  alias_added: boolean;
}

/** Project summary returned by POST /workspaces/create-project (Phase 2A §2.2). */
export interface CreatedWorkspaceProject {
  id: number;
  name: string;
  description: string;
  status: ProjectStatus;
  routing?: FleetRouting;
}

export interface CreateProjectFromWorkspaceResponse {
  ok: boolean;
  action: string;
  project: CreatedWorkspaceProject;
  workspace: FleetWorkspace;
  panes_updated: number;
  alias_added: boolean;
}

export interface IgnoreWorkspaceResponse {
  ok: boolean;
  action: string;
  workspace: FleetWorkspace;
  panes_updated: number;
}

export interface UpdateProjectRoutingResponse {
  ok: boolean;
  project_id: number;
  routing: FleetRouting;
}

export interface SyncPaneRecord {
  machine: string;
  terminal_id: string;
  pane_id: string;
  provider: string;
  has_agent: boolean;
  agent_status: AgentStatus;
  agent_session_id?: string | null;
  occupancy_seq: number;
  state: FleetPaneState;
  workspace_id: string;
}

export interface SyncPaneResponse {
  found: boolean;
  sync_mode?: string;
  pane: SyncPaneRecord | null;
}

export interface HistorySession {
  id: number;
  session_key?: string;
  project_id?: number | null;
  task_id?: number | null;
  machine?: string | null;
  provider?: string | null;
  title?: string | null;
  status?: string | null;
  summary?: string | null;
  recorded_at?: string;
  updated_at?: string;
  ended_at?: string | null;
}

export type ChatRole = 'user' | 'orchestrator' | 'event' | 'system';
export type ChatKind = 'text' | 'finished' | 'stalled' | 'ended' | 'error' | 'status';

export interface ChatMessage {
  id: number;
  role: ChatRole;
  kind: ChatKind;
  text: string;
  pane_id: string | null;
  ts: string;
}

export interface ChatState {
  busy: boolean;
  muted: boolean;
  agents: { pane_id: string; label: string; agent_status: AgentStatus; cwd: string }[];
}

// ---------- Open Loops & Triage Queue (OPEN-LOOPS-SPEC v8) ----------

export type LoopKind =
  | 'blocked_prompt'
  | 'ready_to_ship'
  | 'awaiting_approval'
  | 'awaiting_decision'
  | 'needs_review'
  | 'fyi';

export type LoopState = 'open' | 'snoozed' | 'resolved' | 'dismissed';

export type LoopListState = 'open' | 'snoozed' | 'active' | 'resolved' | 'dismissed' | 'all';

export type LoopSource = 'orchestrator' | 'watcher' | 'user' | 'system';

export type LoopPriority = 0 | 1 | 2 | 3;

export type LoopActionType = 'prompt' | 'keys' | 'resolve' | 'dismiss' | 'snooze' | 'reply';

export type LoopApprovedKey = 'Escape' | 'C-c';

export type LoopActor = 'telegram' | 'app' | 'api' | 'system';

export type LoopRunStatus =
  | 'claimed'
  | 'dispatching'
  | 'succeeded'
  | 'conflict'
  | 'failed_before_delivery'
  | 'unknown'
  | 'reconciled';

export type LoopReconcileOutcome = 'delivered' | 'retry_ready';

export type SnoozeTarget =
  | { minutes: number; until?: never }
  | { until: string; minutes?: never };

interface LoopActionBase {
  id: string;
  label: string;
  confirm?: boolean;
  requires_confirmation?: boolean;
  resolves_loop?: boolean;
}

export interface PromptLoopAction extends LoopActionBase {
  type: 'prompt';
  payload: { text: string };
}

export interface KeysLoopAction extends LoopActionBase {
  type: 'keys';
  payload: { keys: LoopApprovedKey[] };
}

export interface SnoozeLoopAction extends LoopActionBase {
  type: 'snooze';
  payload: SnoozeTarget;
}

export interface ResolveLoopAction extends LoopActionBase {
  type: 'resolve';
  payload: { note?: string };
}

export interface DismissLoopAction extends LoopActionBase {
  type: 'dismiss';
  payload: { note?: string };
}

export interface ReplyLoopAction extends LoopActionBase {
  type: 'reply';
  payload: { placeholder?: string };
}

export type LoopAction =
  | PromptLoopAction
  | KeysLoopAction
  | SnoozeLoopAction
  | ResolveLoopAction
  | DismissLoopAction
  | ReplyLoopAction;

export type LoopActionPayload = LoopAction['payload'];

export interface LoopRun {
  id: number;
  loop_id?: number;
  action_id: string;
  action_type: LoopActionType | string;
  status: LoopRunStatus;
  detail: string;
  created_at: string;
  updated_at: string;
}

export interface LoopConfirmation {
  token: string;
  loop_id: number;
  loop_version: number;
  action_id: string;
  payload_sha256?: string;
  actor?: Exclude<LoopActor, 'system'>;
  expires_at: string;
  action?: LoopAction;
  created_at?: string;
}

export interface OpenLoop {
  id: number;
  project_id: number;
  project_name?: string | null;
  task_id: number | null;
  task_status?: TaskStatus | null;
  machine: string | null;
  pane_id: string | null;
  pane_ref: string;
  bridge_pane_id: string | null;
  terminal_id: string | null;
  provider: 'claude' | 'codex' | 'agy' | null;
  agent_session_id: string | null;
  occupancy_seq: number | null;
  guard: PanePreconditions;
  guard_complete: boolean;
  kind: LoopKind;
  state: LoopState;
  effective_state: LoopState;
  priority: LoopPriority;
  stale: boolean;
  headline: string;
  question: string;
  suggested_actions: LoopAction[];
  active_run: LoopRun | null;
  dedup_key: string | null;
  blocked_episode_id: string | null;
  snooze_until: string | null;
  version: number;
  source: LoopSource;
  resolution_note: string;
  telegram_chat_id: number | null;
  telegram_thread_id: number | null;
  /** Optional transport / capability hints for socket-only remote task prompts (OPEN-LOOPS-SPEC v8 §4.4). */
  machine_transport?: 'http' | 'socket' | 'local' | null;
  remote_followup_supported?: boolean;
  capabilities?: {
    prompt?: boolean;
    keys?: boolean;
    [key: string]: unknown;
  };
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface LoopListResponse {
  loops: OpenLoop[];
  count: number;
  total_open: number;
  total_snoozed: number;
  total_uncertain: number;
  next_cursor: string | null;
  generated_at: string;
  passive: boolean;
}

export interface LoopListQuery {
  state?: LoopListState;
  project_id?: number;
  task_id?: number;
  machine?: string;
  telegram_thread_id?: number;
  cursor?: string;
  limit?: number;
}

export interface LoopProtectionResponse {
  complete: boolean;
  passive: boolean;
  machine?: string | null;
  generated_at: string;
  protected_count: number;
  oldest_active_created_at: string | null;
  unresolved_delivery_count: number;
  task_ids: number[];
  terminals: string[];
  sessions: string[];
  recently_resolved: {
    by_task_id: Record<string, string>;
    by_terminal: Record<string, string>;
    by_session: Record<string, string>;
  };
}

export interface CreateLoopRequest {
  project_id: number;
  task_id?: number | null;
  machine?: string | null;
  pane_id?: string | null;
  pane_ref?: string;
  terminal_id?: string | null;
  provider?: 'claude' | 'codex' | 'agy' | null;
  agent_session_id?: string | null;
  occupancy_seq?: number | null;
  kind: LoopKind;
  priority?: LoopPriority;
  headline: string;
  question: string;
  suggested_actions?: LoopAction[];
  dedup_key?: string | null;
  blocked_episode_id?: string | null;
  source?: LoopSource;
  reopen_if_snoozed?: boolean;
  telegram_chat_id?: number | null;
  telegram_thread_id?: number | null;
  client_op_id?: string;
}

export interface CreateLoopResponse {
  deduplicated?: boolean;
  loop: OpenLoop;
}

export interface PatchLoopRequest {
  expected_version: number;
  client_op_id?: string;
  headline?: string;
  question?: string;
  priority?: LoopPriority;
  suggested_actions?: LoopAction[];
  blocked_episode_id?: string | null;
}

export type SnoozeLoopRequest = {
  expected_version: number;
  client_op_id?: string;
} & SnoozeTarget;

export interface ResolveLoopRequest {
  expected_version: number;
  client_op_id?: string;
  note?: string;
}

export interface DismissLoopRequest {
  expected_version: number;
  client_op_id?: string;
  note?: string;
}

export interface ReopenLoopRequest {
  expected_version: number;
  client_op_id?: string;
}

export interface ConfirmLoopActionRequest {
  expected_version: number;
  action_id: string;
  actor?: Exclude<LoopActor, 'system'>;
}

export interface RevokeLoopConfirmRequest {
  token?: string;
  action_id?: string;
  actor?: Exclude<LoopActor, 'system'>;
}

export interface RevokeLoopConfirmResponse {
  ok: boolean;
  revoked?: number;
}

export interface ExecuteLoopActionRequest {
  expected_version: number;
  client_op_id?: string;
  action_id?: string;
  confirmation_token?: string;
}

export interface ExecuteLoopActionResponse {
  ok: boolean;
  idempotent_replay?: boolean;
  reconciled?: boolean;
  delivery_uncertain?: boolean;
  error?: string;
  code?: string;
  run?: LoopRun | null;
  loop?: OpenLoop | null;
}

export interface ReconcileLoopRequest {
  expected_version: number;
  client_op_id?: string;
  run_id: number;
  outcome: LoopReconcileOutcome;
  note?: string;
}

export interface LoopMutationResponse {
  ok?: boolean;
  idempotent_replay?: boolean;
  loop: OpenLoop;
  run?: LoopRun | null;
}

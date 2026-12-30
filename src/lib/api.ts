// HTTP client for the two backends. Base URLs and the bearer token come from
// Settings (section 2); every request carries the token when one is set.

import type {
  ChatMessage,
  ChatState,
  ConfirmLoopActionRequest,
  CreatedPane,
  CreateLoopRequest,
  CreateLoopResponse,
  CreatePaneKind,
  CreateProjectFromWorkspaceRequest,
  CreateProjectFromWorkspaceResponse,
  CreateProjectRequest,
  DismissLoopRequest,
  ExecuteLoopActionRequest,
  ExecuteLoopActionResponse,
  FleetQueryOptions,
  FleetResponse,
  HistorySession,
  IgnoreWorkspaceRequest,
  IgnoreWorkspaceResponse,
  LinkWorkspaceRequest,
  LinkWorkspaceResponse,
  LoopConfirmation,
  LoopListQuery,
  LoopListResponse,
  LoopMutationResponse,
  LoopProtectionResponse,
  MachinesResponse,
  OpenLoop,
  Pane,
  PanePreconditions,
  PaneRead,
  PatchLoopRequest,
  Project,
  ProjectDetail,
  ProjectStatus,
  RebindWorkspaceRequest,
  ReconcileLoopRequest,
  ReopenLoopRequest,
  ResolveLoopRequest,
  RevokeLoopConfirmRequest,
  RevokeLoopConfirmResponse,
  SnoozeLoopRequest,
  Summary,
  SyncPaneResponse,
  Task,
  TaskDetail,
  TaskEvent,
  TaskStatus,
  UpdateProjectRoutingRequest,
  UpdateProjectRoutingResponse,
  WorkspacesResponse,
} from './types';
import type { Settings } from './settings';

/** Thrown for any non-2xx or transport failure; `status` is 0 when the request never landed. */
export class ApiError extends Error {
  status: number;
  code?: string;
  body?: Record<string, unknown>;
  constructor(
    message: string,
    status = 0,
    code?: string,
    body?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** True when a hub rejects a guarded pane send because the pane changed occupant (HTTP 409). */
export function isOccupantChangedError(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  return err.code === 'occupant_changed' || /occupant/i.test(err.message);
}

/** Human-readable detail for a 409 occupant_changed rejection, preferring `body.reason`. */
export function occupantChangedReason(err: unknown): string {
  if (err instanceof ApiError) {
    const reason = err.body?.reason;
    if (typeof reason === 'string' && reason.trim()) return reason.trim();
    if (err.message) return err.message;
  }
  return 'This pane changed occupant — your message was not sent.';
}

/**
 * True when the hub/runner refuses a guarded write with HTTP 501 `guarded_io_unsupported`
 * (e.g., guarded shell command, raw `/text`, unnamed agent, or an older runner without
 * `guarded_pane_io` — Phase 2A contract §3.2).
 */
export function isGuardedIoUnsupportedError(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 501) return false;
  return err.code === 'guarded_io_unsupported' || /guarded_io_unsupported|guarded/i.test(err.message);
}

/** Human-readable explanation for a 501 guarded_io_unsupported refusal. */
export function guardedIoUnsupportedReason(err: unknown): string {
  if (err instanceof ApiError) {
    const reason = err.body?.reason;
    if (typeof reason === 'string' && reason.trim()) return reason.trim();
    if (err.message) return err.message;
  }
  return 'Guarded writes are not supported for this pane operation; nothing was sent.';
}

/**
 * True ONLY when a hub does not implement GET /projtrack/fleet (404/501).
 * 5xx outages and network errors MUST NOT silently downgrade the app to legacy mode.
 */
export function isFleetUnsupportedError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 501);
}

/** Extract machine-readable error code from `err.code` or JSON `body.error`. */
export function apiErrorCode(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return undefined;
  if (err.code) return err.code;
  const raw = err.body?.error;
  if (typeof raw === 'string' && /^[a-z0-9_]+$/.test(raw.trim())) {
    return raw.trim();
  }
  return undefined;
}

/**
 * True ONLY when a hub does not implement Open Loops endpoints (404 or 501
 * without a loop-specific unsupported action code like `socket_remote_followup_unsupported`).
 */
export function isLoopsUnsupportedError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 404) {
    const code = apiErrorCode(err);
    return code !== 'pane_gone' && code !== 'loop_not_found';
  }
  if (err.status === 501) {
    const code = apiErrorCode(err);
    return code !== 'socket_remote_followup_unsupported' && code !== 'guarded_io_unsupported';
  }
  return false;
}

/** True when an Open Loop mutation failed due to optimistic concurrency (`409 loop_state_changed`). */
export function isLoopStateChangedError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && apiErrorCode(err) === 'loop_state_changed';
}

/** True when an Open Loop has an uncertain delivery run blocking mutations or execution. */
export function isDeliveryUncertainError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (apiErrorCode(err) === 'delivery_uncertain') return true;
  return err.body?.delivery_uncertain === true;
}

/** True when another Open Loop action run is currently in flight (`409 action_in_flight`). */
export function isActionInFlightError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && apiErrorCode(err) === 'action_in_flight';
}

/** True when a pane action was rejected because the executing host sees a live blocked dialog. */
export function isPaneBlockedDialogError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status === 409 &&
    apiErrorCode(err) === 'pane_blocked_dialog_unverified'
  );
}

/**
 * True when the backend refuses a remote task prompt on a socket-only remote machine
 * (`501 socket_remote_followup_unsupported`, OPEN-LOOPS-SPEC v8 §4.4).
 */
export function isSocketRemoteUnsupportedError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status === 501 &&
    apiErrorCode(err) === 'socket_remote_followup_unsupported'
  );
}

/** Generate a unique idempotency key (`client_op_id`) for mutating Open Loop requests. */
export function generateClientOpId(prefix = 'app'): string {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') {
    return `${prefix}_${c.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function compactPreconditions(pre?: PanePreconditions): Record<string, unknown> {
  if (!pre) return {};
  const out: Record<string, unknown> = {};
  if (pre.expected_terminal_id?.trim()) {
    out.expected_terminal_id = pre.expected_terminal_id.trim();
  }
  if (pre.expected_provider?.trim()) {
    out.expected_provider = pre.expected_provider.trim().toLowerCase();
  }
  if (pre.expected_agent_session_id?.trim()) {
    out.expected_agent_session_id = pre.expected_agent_session_id.trim();
  }
  if (
    typeof pre.expected_occupancy_seq === 'number' &&
    Number.isInteger(pre.expected_occupancy_seq) &&
    pre.expected_occupancy_seq >= 1
  ) {
    out.expected_occupancy_seq = pre.expected_occupancy_seq;
  }
  return out;
}

const TIMEOUT_MS = 12_000;
/**
 * Guarded loop action execution can perform bounded remote marker lookup (10s)
 * plus quota admission (8s) before pane dispatch (OPEN-LOOPS-SPEC v8 §3.2).
 */
const LOOP_EXECUTE_TIMEOUT_MS = 35_000;

function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + path;
}

/**
 * On Android every request goes through tauri-plugin-http, which performs it in
 * Rust rather than in the WebView.
 *
 * v0.1.0 used the WebView's own `fetch` and could not reach the laptop at all:
 * the app showed "Can't reach projtrack" on a phone whose browser fetched the
 * same URL fine. The WebView's networking is a second implementation with its
 * own version skew and its own rules about what a page may request, and none of
 * it is visible from the host. Going native takes the whole layer out of the
 * path: the request is made by the app process, so what works from a shell on
 * the phone works from the app.
 *
 * The laptop keeps the browser's `fetch`; there is no Tauri there to call.
 */
type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

let nativeFetch: FetchFn | null = null;
let nativeFetchLoaded = false;

async function pickFetch(): Promise<FetchFn> {
  const tauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  if (!tauri) return fetch;
  if (!nativeFetchLoaded) {
    nativeFetchLoaded = true;
    try {
      const mod = await import('@tauri-apps/plugin-http');
      nativeFetch = mod.fetch as unknown as FetchFn;
    } catch {
      // Better a request through the WebView than no request at all.
      nativeFetch = null;
    }
  }
  return nativeFetch ?? fetch;
}

/**
 * A 12 s deadline that does not assume `AbortSignal.timeout`.
 *
 * That method is Chrome 103 and later. minSdk here is 24, and Android System
 * WebView updates independently of the OS, so an older one throws
 * "AbortSignal.timeout is not a function" from inside the try block that wraps
 * the fetch — which the catch then reported as a network error. This is the second
 * half of the same v0.1.0 bug: a working network path presented as an
 * unreachable server.
 */
function deadline(timeoutMs = TIMEOUT_MS): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('Request timed out')), timeoutMs);
  return { signal: ctrl.signal, done: () => clearTimeout(timer) };
}

async function request<T>(
  base: string,
  path: string,
  settings: Settings,
  init: RequestInit = {},
  timeoutMs = TIMEOUT_MS
): Promise<T> {
  if (!base) throw new ApiError('No URL configured');
  const headers: Record<string, string> = { ...((init.headers as Record<string, string>) ?? {}) };
  if (settings.token) headers['Authorization'] = `Bearer ${settings.token}`;
  if (init.body) headers['Content-Type'] = 'application/json';

  const doFetch = await pickFetch();
  const { signal, done } = deadline(timeoutMs);
  let res: Response;
  try {
    res = await doFetch(joinUrl(base, path), { ...init, headers, signal });
  } catch (err) {
    throw new ApiError(err instanceof Error ? err.message : 'Network error', 0);
  } finally {
    done();
  }
  if (!res.ok) {
    const failed = await failureDetails(res);
    throw new ApiError(failed.message, res.status, failed.code, failed.body);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError('Bad JSON in response', res.status);
  }
}

/**
 * The most useful sentence available about a non-2xx answer.
 *
 * Both backends say why in the body — `{"error": "..."}` — and dropping it for
 * the bare status is how "this host serves the app only; set Bridge URL in
 * Settings" reached a reader as "answered HTTP 501". The status stays, because
 * it is what distinguishes a refusal from a misconfiguration; the body is what
 * says which one this is.
 */
const MAX_ERROR_BODY_BYTES = 65_536;
const MAX_ERROR_MESSAGE_CHARS = 400;

async function failureDetails(
  res: Response
): Promise<{ message: string; code?: string; body?: Record<string, unknown> }> {
  const bare = `HTTP ${res.status}`;
  try {
    // Parse the complete JSON response before truncating display text so large
    // structured conflict payloads (409 occupant_changed with expected/actual)
    // never lose their `code` or `reason`.
    const raw = await res.text();
    if (!raw || raw.length > MAX_ERROR_BODY_BYTES) return { message: bare };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { message: bare };
    }
    const said = parsed.error;
    const code =
      typeof parsed.code === 'string' && parsed.code.trim() ? parsed.code.trim() : undefined;
    const trimmed = typeof said === 'string' ? said.trim().slice(0, MAX_ERROR_MESSAGE_CHARS) : '';
    const message = trimmed ? `${bare}: ${trimmed}` : bare;
    return { message, code, body: parsed };
  } catch {
    // A body that is not JSON says nothing a reader can act on: an HTML error
    // page from something in the middle is noise, not a diagnosis.
    return { message: bare };
  }
}

/**
 * What to tell the user about a failed request.
 *
 * Reachability and permission are different failures with different fixes, and
 * the banner used to call every one of them the first: "Can't reach projtrack
 * at http://127.0.0.1:17988 — HTTP 403" sent people to go check a service that
 * had answered them, promptly, to say the bearer token was missing. A status
 * at all means the request landed, so only a transport failure — `status` 0,
 * the one case where nothing came back — still gets the reachability wording.
 *
 * 401 and 403 name the token instead, and say whether the fix is to set one or
 * to correct the one already there, because an empty token and a wrong token
 * are the same HTTP status and not the same mistake.
 */
export function apiFailureText(subject: string, err: unknown, hasToken: boolean): string {
  const status = err instanceof ApiError ? err.status : 0;
  const detail = err instanceof Error ? err.message : 'Request failed';
  if (status === 401 || status === 403) {
    return hasToken
      ? `${subject} rejected the bearer token — check it in Settings (HTTP ${status})`
      : `${subject} needs a bearer token — set one in Settings (HTTP ${status})`;
  }
  // `detail` carries the body when there was one to carry (see failureMessage),
  // and is the bare status otherwise — which is what this used to say alone.
  if (status !== 0) return `${subject} answered ${detail}`;
  return `Can't reach ${subject} — ${detail}`;
}

/** The same distinction as `apiFailureText`, in the few words a field test has room for. */
export function apiFailureLabel(err: unknown, hasToken: boolean): string {
  const status = err instanceof ApiError ? err.status : 0;
  if (status === 401 || status === 403) return hasToken ? 'Token rejected' : 'No token set';
  if (status !== 0) return `HTTP ${status}`;
  return err instanceof Error ? err.message : 'Failed';
}

// ---------- projtrack (section 2.1) ----------
//
// Routed through the bridge's /projtrack proxy rather than called directly.
// projtrack listens on loopback and sends no CORS headers, so neither target can
// reach it from a browser: the phone is not on the host, and the laptop page is
// a different origin. The proxy also means one base URL and one token to
// configure instead of two.

export const projtrack = {
  fleet: (s: Settings, opts: FleetQueryOptions = {}) => {
    const q = new URLSearchParams();
    if (opts.status) q.set('status', opts.status);
    if (opts.machine) q.set('machine', opts.machine);
    if (opts.includeIgnored) q.set('include_ignored', '1');
    if (opts.historyLimit !== undefined) q.set('history_limit', String(opts.historyLimit));
    const qs = q.toString();
    return request<FleetResponse>(s.bridgeUrl, qs ? `/projtrack/fleet?${qs}` : '/projtrack/fleet', s);
  },

  syncPane: (
    s: Settings,
    params: { machine: string; paneId: string; terminalId?: string }
  ) => {
    const q = new URLSearchParams({
      machine: params.machine,
      pane_id: params.paneId,
    });
    if (params.terminalId) q.set('terminal_id', params.terminalId);
    return request<SyncPaneResponse>(s.bridgeUrl, `/projtrack/sync/pane?${q.toString()}`, s);
  },

  linkWorkspace: (s: Settings, body: LinkWorkspaceRequest) =>
    request<LinkWorkspaceResponse>(s.bridgeUrl, '/projtrack/workspaces/link', s, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  createProjectFromWorkspace: (s: Settings, body: CreateProjectFromWorkspaceRequest) =>
    request<CreateProjectFromWorkspaceResponse>(
      s.bridgeUrl,
      '/projtrack/workspaces/create-project',
      s,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  ignoreWorkspace: (s: Settings, body: IgnoreWorkspaceRequest) =>
    request<IgnoreWorkspaceResponse>(s.bridgeUrl, '/projtrack/workspaces/ignore', s, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  rebindWorkspace: (s: Settings, body: RebindWorkspaceRequest) =>
    request<LinkWorkspaceResponse>(s.bridgeUrl, '/projtrack/workspaces/rebind', s, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  createProject: (s: Settings, body: CreateProjectRequest) =>
    request<Project>(s.bridgeUrl, '/projtrack/projects', s, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateProjectRouting: (s: Settings, projectId: number, body: UpdateProjectRoutingRequest) =>
    request<UpdateProjectRoutingResponse>(
      s.bridgeUrl,
      `/projtrack/projects/${projectId}/routing`,
      s,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      }
    ),

  historySessions: (s: Settings, projectId: number) =>
    request<{ sessions: HistorySession[] }>(
      s.bridgeUrl,
      `/projtrack/history/sessions?project_id=${projectId}`,
      s
    ),

  summary: (s: Settings) =>
    request<Summary>(s.bridgeUrl, '/projtrack/summary?status=all', s),

  project: (s: Settings, id: number) =>
    request<ProjectDetail>(s.bridgeUrl, `/projtrack/projects/${id}`, s),

  task: (s: Settings, id: number) =>
    request<TaskDetail>(s.bridgeUrl, `/projtrack/tasks/${id}`, s),

  setProjectStatus: (s: Settings, id: number, status: ProjectStatus) =>
    request<Project>(s.bridgeUrl, `/projtrack/projects/${id}`, s, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  setTaskStatus: (s: Settings, id: number, status: TaskStatus) =>
    request<Task>(s.bridgeUrl, `/projtrack/tasks/${id}`, s, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  addNote: (s: Settings, taskId: number, note: string) =>
    request<TaskEvent>(s.bridgeUrl, `/projtrack/tasks/${taskId}/events`, s, {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),

  health: (s: Settings) => request<unknown>(s.bridgeUrl, '/projtrack/health', s),

  // ---------- Open Loops & Triage Queue (OPEN-LOOPS-SPEC v8 §4) ----------
  loops: {
    list: (s: Settings, opts: LoopListQuery = {}) => {
      const q = new URLSearchParams();
      if (opts.state) q.set('state', opts.state);
      if (opts.project_id !== undefined) q.set('project_id', String(opts.project_id));
      if (opts.task_id !== undefined) q.set('task_id', String(opts.task_id));
      if (opts.machine) q.set('machine', opts.machine);
      if (opts.telegram_thread_id !== undefined) {
        q.set('telegram_thread_id', String(opts.telegram_thread_id));
      }
      if (opts.cursor) q.set('cursor', opts.cursor);
      if (opts.limit !== undefined) q.set('limit', String(opts.limit));
      const qs = q.toString();
      return request<LoopListResponse>(
        s.bridgeUrl,
        qs ? `/projtrack/loops?${qs}` : '/projtrack/loops',
        s
      );
    },

    protection: (s: Settings, machine?: string) => {
      const q = new URLSearchParams();
      if (machine) q.set('machine', machine);
      const qs = q.toString();
      return request<LoopProtectionResponse>(
        s.bridgeUrl,
        qs ? `/projtrack/loops/protection?${qs}` : '/projtrack/loops/protection',
        s
      );
    },

    get: (s: Settings, id: number) =>
      request<OpenLoop>(s.bridgeUrl, `/projtrack/loops/${id}`, s),

    create: (s: Settings, body: CreateLoopRequest) =>
      request<CreateLoopResponse>(s.bridgeUrl, '/projtrack/loops', s, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          client_op_id: body.client_op_id ?? generateClientOpId('loop_create'),
        }),
      }),

    patch: (s: Settings, id: number, body: PatchLoopRequest) =>
      request<LoopMutationResponse>(s.bridgeUrl, `/projtrack/loops/${id}`, s, {
        method: 'PATCH',
        body: JSON.stringify({
          ...body,
          client_op_id: body.client_op_id ?? generateClientOpId('loop_patch'),
        }),
      }),

    snooze: (s: Settings, id: number, body: SnoozeLoopRequest) =>
      request<LoopMutationResponse>(s.bridgeUrl, `/projtrack/loops/${id}/snooze`, s, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          client_op_id: body.client_op_id ?? generateClientOpId('loop_snooze'),
        }),
      }),

    /**
     * Unsnooze a snoozed loop via POST /projtrack/loops/:id/reopen
     * (OPEN-LOOPS-SPEC v8 §4.3: `/reopen` accepts `snoozed`, `resolved`, and `dismissed`).
     */
    unsnooze: (s: Settings, id: number, body: ReopenLoopRequest) =>
      request<LoopMutationResponse>(s.bridgeUrl, `/projtrack/loops/${id}/reopen`, s, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          client_op_id: body.client_op_id ?? generateClientOpId('loop_unsnooze'),
        }),
      }),

    resolve: (s: Settings, id: number, body: ResolveLoopRequest) =>
      request<LoopMutationResponse>(s.bridgeUrl, `/projtrack/loops/${id}/resolve`, s, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          client_op_id: body.client_op_id ?? generateClientOpId('loop_resolve'),
        }),
      }),

    dismiss: (s: Settings, id: number, body: DismissLoopRequest) =>
      request<LoopMutationResponse>(s.bridgeUrl, `/projtrack/loops/${id}/dismiss`, s, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          client_op_id: body.client_op_id ?? generateClientOpId('loop_dismiss'),
        }),
      }),

    reopen: (s: Settings, id: number, body: ReopenLoopRequest) =>
      request<LoopMutationResponse>(s.bridgeUrl, `/projtrack/loops/${id}/reopen`, s, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          client_op_id: body.client_op_id ?? generateClientOpId('loop_reopen'),
        }),
      }),

    confirm: (s: Settings, id: number, body: ConfirmLoopActionRequest) =>
      request<LoopConfirmation>(s.bridgeUrl, `/projtrack/loops/${id}/confirm`, s, {
        method: 'POST',
        body: JSON.stringify({
          actor: 'app',
          ...body,
        }),
      }),

    revokeConfirm: (s: Settings, id: number, body: RevokeLoopConfirmRequest = {}) =>
      request<RevokeLoopConfirmResponse>(
        s.bridgeUrl,
        `/projtrack/loops/${id}/confirm/revoke`,
        s,
        {
          method: 'POST',
          body: JSON.stringify({
            actor: 'app',
            ...body,
          }),
        }
      ),

    /**
     * Execute a loop action through app-api.mjs's guarded loop-executor interception
     * (`POST /projtrack/loops/:id/action`, OPEN-LOOPS-SPEC v8 §2.2 & §4.1).
     * Never sends client `actor` or `resolves_loop` (server assigns `actor = 'app'`).
     */
    execute: (s: Settings, id: number, body: ExecuteLoopActionRequest) =>
      request<ExecuteLoopActionResponse>(
        s.bridgeUrl,
        `/projtrack/loops/${id}/action`,
        s,
        {
          method: 'POST',
          body: JSON.stringify({
            expected_version: body.expected_version,
            client_op_id: body.client_op_id ?? generateClientOpId('loop_action'),
            ...(body.action_id !== undefined ? { action_id: body.action_id } : {}),
            ...(body.confirmation_token !== undefined
              ? { confirmation_token: body.confirmation_token }
              : {}),
          }),
        },
        LOOP_EXECUTE_TIMEOUT_MS
      ),

    reconcile: (s: Settings, id: number, body: ReconcileLoopRequest) =>
      request<LoopMutationResponse>(s.bridgeUrl, `/projtrack/loops/${id}/reconcile`, s, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          client_op_id: body.client_op_id ?? generateClientOpId('loop_reconcile'),
        }),
      }),
  },
};

export type UsageLimit = { name: string; used_percent: number; remaining_percent: number; resets_at: string | null; active?: boolean };
export type UsageAccount = { machines: string[]; subscription?: string | null; plan?: string | null; limits: UsageLimit[]; observed_at?: string };
export type UsageResponse = {
  generated_at: string;
  cached_until: string;
  cache: 'fresh' | 'refreshed' | 'stale';
  stale?: boolean;
  providers: Record<'claude' | 'codex', { source: string; accounts: UsageAccount[] }>;
  local_activity: Record<string, { sessions_24h: number; sessions_7d: number; note: string }>;
  unavailable: { provider: string; machine: string; reason: string }[];
};

export const usage = {
  read: (s: Settings, force = false) => request<UsageResponse>(s.bridgeUrl, `/usage${force ? '?refresh=1' : ''}`, s),
};

// ---------- pane bridge (section 2.2) ----------

/**
 * Lines of pane scrollback a live poll asks for, and the most one can ask for.
 *
 * The steady-state window is deliberately small: on a task screen this is
 * fetched every 2 s over Tailscale, and 200 lines is ~7 KB against ~35 KB for
 * the full window. Tapping "Earlier" swaps this screen's poll to `PANE_LINES_MAX`
 * for the rest of the visit (section 5.3a).
 *
 * `PANE_LINES_MAX` is herdr's ceiling, not ours. The bridge clamps `lines` to
 * 2000, but `herdr pane read --source recent[-unwrapped]` returns at most 1000
 * lines whatever it is asked for (measured against live panes with 1200-2200
 * lines of scrollback on 2026-09-10), so asking for more only inflates the URL.
 */
export const PANE_LINES = 200;
export const PANE_LINES_MAX = 1000;

export const bridge = {
  panes: (s: Settings) => request<{ panes: Pane[] }>(s.bridgeUrl, '/panes', s),

  /** Which machines the bridge can reach, for showing one as offline. */
  machines: (s: Settings) => request<MachinesResponse>(s.bridgeUrl, '/machines', s),

  pane: (s: Settings, paneId: string) =>
    request<Pane>(s.bridgeUrl, `/panes/${encodeURIComponent(paneId)}`, s),

  read: (s: Settings, paneId: string, lines: number = PANE_LINES) =>
    request<PaneRead>(
      s.bridgeUrl,
      `/panes/${encodeURIComponent(paneId)}/read?source=recent-unwrapped&lines=${lines}`,
      s
    ),

  /** `shell` runs it as a command, and only where no agent is in the pane. */
  send: (
    s: Settings,
    paneId: string,
    text: string,
    shell = false,
    pre?: PanePreconditions
  ) =>
    request<void>(s.bridgeUrl, `/panes/${encodeURIComponent(paneId)}/send`, s, {
      method: 'POST',
      body: JSON.stringify({
        text,
        ...(shell ? { shell } : {}),
        ...compactPreconditions(pre),
      }),
    }),

  keys: (s: Settings, paneId: string, keys: string[], pre?: PanePreconditions) =>
    request<void>(s.bridgeUrl, `/panes/${encodeURIComponent(paneId)}/keys`, s, {
      method: 'POST',
      body: JSON.stringify({ keys, ...compactPreconditions(pre) }),
    }),

  text: (s: Settings, paneId: string, text: string, pre?: PanePreconditions) =>
    request<void>(s.bridgeUrl, `/panes/${encodeURIComponent(paneId)}/text`, s, {
      method: 'POST',
      body: JSON.stringify({ text, ...compactPreconditions(pre) }),
    }),

  workspaces: (s: Settings, machine?: string) =>
    request<WorkspacesResponse>(
      s.bridgeUrl,
      machine ? `/workspaces?machine=${encodeURIComponent(machine)}` : '/workspaces',
      s
    ),

  createPane: (
    s: Settings,
    body: { workspace_id: string; machine?: string; label?: string; kind?: CreatePaneKind }
  ) =>
    request<CreatedPane>(s.bridgeUrl, '/panes/create', s, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};

// ---------- orchestrator chat (section 2.3) ----------

export const chat = {
  messages: (s: Settings, opts: { after?: number; before?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.after !== undefined) q.set('after', String(opts.after));
    if (opts.before !== undefined) q.set('before', String(opts.before));
    q.set('limit', String(opts.limit ?? 100));
    return request<{ messages: ChatMessage[] }>(s.bridgeUrl, `/chat/messages?${q}`, s);
  },

  post: (s: Settings, text: string) =>
    request<ChatMessage>(s.bridgeUrl, '/chat/messages', s, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),

  state: (s: Settings) => request<ChatState>(s.bridgeUrl, '/chat/state', s),
};

// Sanitized account telemetry only; credentials remain on the coordinator.
export interface UsageSnapshot {
  providers: Record<string, {accounts: Array<{
    observed_at: string; source: string; stale?: boolean; extra_usage_enabled: boolean | null;
    limits: Array<{name: string; model?: string | null; remaining_percent: number | null; resets_at: string | null}>;
  }>} >;
  unavailable: Array<{provider: string; reason: string}>;
  routing?: {enabled: boolean; decisions: Record<string, {provider?: string; reason: string; blocked?: boolean; at: string}>};
}
export const quotaUsage = (s: Settings) => request<UsageSnapshot>(s.bridgeUrl, '/usage?refresh=1', s);

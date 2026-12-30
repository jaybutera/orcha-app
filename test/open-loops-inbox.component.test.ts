// Component tests for Phase 3 Open Loops:
//  - Inbox screen ranked P0 -> P2 queue, status filters, project filter, cursor pagination
//  - 1-tap safe actions (Snooze 1h/4h/24h, Unsnooze, Resolve, Reopen) + 409 conflict refresh
//  - 2-step confirmation sheet showing FULL verbatim prompt/keys payload,
//    POST /projtrack/loops/:id/action on Confirm, and POST /projtrack/loops/:id/confirm/revoke on Cancel
//  - Uncertain-delivery banner + Reconcile (delivered / retry_ready) controls
//  - 1-tap jump into guarded TaskDetail/session view
//  - Graceful backward compatibility on 404/501 (and error banner on 503 outage)
//  - AppShell Inbox tab live badge with P0 highlight + Fleet project open-loop pill jump

import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetResponse, LoopListResponse, OpenLoop } from '../src/lib/types';

const listLoopsMock = vi.fn();
const snoozeLoopMock = vi.fn();
const unsnoozeLoopMock = vi.fn();
const resolveLoopMock = vi.fn();
const dismissLoopMock = vi.fn();
const reopenLoopMock = vi.fn();
const confirmLoopMock = vi.fn();
const revokeConfirmMock = vi.fn();
const executeLoopMock = vi.fn();
const reconcileLoopMock = vi.fn();
const fleetMock = vi.fn();
const panesMock = vi.fn();
const machinesMock = vi.fn();
const summaryMock = vi.fn();
const projectMock = vi.fn();
const taskMock = vi.fn();
const readMock = vi.fn();
const paneMock = vi.fn();

const syncPaneMock = vi.fn();

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    projtrack: {
      ...actual.projtrack,
      fleet: (...a: unknown[]) => fleetMock(...a),
      syncPane: (...a: unknown[]) => syncPaneMock(...a),
      summary: (...a: unknown[]) => summaryMock(...a),
      project: (...a: unknown[]) => projectMock(...a),
      task: (...a: unknown[]) => taskMock(...a),
      historySessions: vi.fn().mockResolvedValue({ sessions: [] }),
      loops: {
        ...actual.projtrack.loops,
        list: (...a: unknown[]) => listLoopsMock(...a),
        snooze: (...a: unknown[]) => snoozeLoopMock(...a),
        unsnooze: (...a: unknown[]) => unsnoozeLoopMock(...a),
        resolve: (...a: unknown[]) => resolveLoopMock(...a),
        dismiss: (...a: unknown[]) => dismissLoopMock(...a),
        reopen: (...a: unknown[]) => reopenLoopMock(...a),
        confirm: (...a: unknown[]) => confirmLoopMock(...a),
        revokeConfirm: (...a: unknown[]) => revokeConfirmMock(...a),
        execute: (...a: unknown[]) => executeLoopMock(...a),
        reconcile: (...a: unknown[]) => reconcileLoopMock(...a),
      },
    },
    bridge: {
      ...actual.bridge,
      panes: (...a: unknown[]) => panesMock(...a),
      machines: (...a: unknown[]) => machinesMock(...a),
      read: (...a: unknown[]) => readMock(...a),
      pane: (...a: unknown[]) => paneMock(...a),
    },
    chat: {
      messages: vi.fn().mockResolvedValue({ messages: [] }),
      state: vi.fn().mockResolvedValue({ busy: false, muted: false, agents: [] }),
      post: vi.fn(),
    },
  };
});

const { ApiError } = await import('../src/lib/api');
const { default: Inbox } = await import('../src/screens/Inbox.svelte');
const { default: Fleet } = await import('../src/screens/Fleet.svelte');
const { default: App } = await import('../src/App.svelte');
const { app } = await import('../src/lib/store.svelte');

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

const LONG_VERBATIM_PROMPT =
  'BEGIN_VERBATIM_PROMPT ' +
  'Verify all 14 integration checks, rebase feat/open-loops-inbox cleanly, and run vitest --run. '.repeat(
    18
  ) +
  'END_VERBATIM_MARKER_9981';

function makeLoop(overrides: Partial<OpenLoop> = {}): OpenLoop {
  return {
    id: 12,
    project_id: 3,
    project_name: 'Herdr reliability',
    task_id: 390,
    task_status: 'done',
    machine: 'macbook',
    pane_id: 'w3:pX',
    pane_ref: 'macbook:w3:pX',
    bridge_pane_id: 'macbook/w3:pX',
    terminal_id: 'term_abc123',
    provider: 'claude',
    agent_session_id: '6265bd79-session',
    occupancy_seq: 1,
    guard: {
      expected_terminal_id: 'term_abc123',
      expected_provider: 'claude',
      expected_agent_session_id: '6265bd79-session',
      expected_occupancy_seq: 1,
    },
    guard_complete: true,
    kind: 'ready_to_ship',
    state: 'open',
    effective_state: 'open',
    priority: 1,
    stale: false,
    headline: 'Dynamic Workspace Grouping worktree ready',
    question: 'Branch feat/dynamic-workspace-grouping passed tests. Merge to master?',
    suggested_actions: [
      {
        id: 'ship',
        label: 'Ship It',
        type: 'prompt',
        payload: { text: LONG_VERBATIM_PROMPT },
        confirm: true,
        requires_confirmation: true,
        resolves_loop: true,
      },
      {
        id: 'abort',
        label: 'Interrupt',
        type: 'keys',
        payload: { keys: ['Escape', 'C-c'] },
        confirm: true,
        requires_confirmation: true,
        resolves_loop: false,
      },
    ],
    active_run: null,
    dedup_key: 'task:390:ready_to_ship',
    blocked_episode_id: null,
    snooze_until: null,
    version: 1,
    source: 'orchestrator',
    resolution_note: '',
    telegram_chat_id: null,
    telegram_thread_id: null,
    created_at: '2026-12-30T06:00:00Z',
    updated_at: '2026-12-30T06:00:00Z',
    resolved_at: null,
    ...overrides,
  };
}

function sampleListResponse(loops: OpenLoop[], extra: Partial<LoopListResponse> = {}): LoopListResponse {
  return {
    loops,
    count: loops.length,
    total_open: loops.filter((l) => (l.effective_state ?? l.state) === 'open').length,
    total_snoozed: loops.filter((l) => (l.effective_state ?? l.state) === 'snoozed').length,
    total_uncertain: loops.filter((l) => l.active_run?.status === 'unknown').length,
    next_cursor: null,
    generated_at: '2026-12-30T06:15:00Z',
    passive: false,
    ...extra,
  };
}

function sampleFleetWithLoops(openLoops: OpenLoop[]): FleetResponse {
  return {
    generated_at: '2026-12-30T06:15:00Z',
    totals: {
      working: 1,
      blocked: 0,
      queued: 0,
      live_panes: 1,
      offline_panes: 0,
      unsorted_workspaces: 0,
      open_loops: openLoops.length,
      snoozed_loops: 0,
      uncertain_loops: 0,
    },
    machines: [{ machine: 'macbook', reachable: true }],
    projects: [
      {
        id: 3,
        name: 'Herdr reliability',
        status: 'active',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-30T06:00:00Z',
        panes: [
          {
            machine: 'macbook',
            terminal_id: 'term_abc123',
            pane_id: 'w3:pX',
            bridge_pane_id: 'macbook/w3:pX',
            occupancy_seq: 1,
            provider: 'claude',
            has_agent: true,
            agent_status: 'working',
            workspace_id: 'w3',
            workspace_label: 'Herdr',
            tab_label: 'Open Loops',
            cwd: '/Users/devesh/dev/orcha',
            state: 'live',
          },
        ],
        counts: { open_loops: openLoops.length, snoozed_loops: 0 },
        open_loops: openLoops,
      },
    ],
    unsorted_workspaces: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  app.resetLoopsState();
  app.fleet = null;
  app.fleetLegacyFallback = false;
  app.tab = 'fleet';
  app.stack = [{ screen: 'fleet' }];
  app.setPanes([]);
  app.panesKnown = false;
  app.setMachines([], null);
  app.bridgeError = null;
  app.toast = null;

  panesMock.mockResolvedValue({ panes: [] });
  machinesMock.mockResolvedValue({ machines: [{ name: 'macbook', reachable: true }] });
  summaryMock.mockResolvedValue({
    generated_at: '2026-12-30T06:15:00Z',
    status: 'all',
    projects_shown: 0,
    running_tasks: 0,
    queued_tasks: 0,
    projects: [],
  });
  projectMock.mockResolvedValue({
    id: 3,
    name: 'Herdr reliability',
    description: '',
    status: 'active',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-30T06:00:00Z',
    tasks: [],
  });
  taskMock.mockResolvedValue({
    id: 390,
    project_id: 3,
    title: 'Dynamic Workspace Grouping',
    status: 'done',
    session_ref: 'macbook:w3:pX',
    result_summary: 'passed',
    created_at: '2026-12-30T05:00:00Z',
    updated_at: '2026-12-30T06:00:00Z',
    events: [],
  });
  readMock.mockResolvedValue({
    pane_id: 'macbook/w3:pX',
    machine: 'macbook',
    agent_status: 'idle',
    read_at: '2026-12-30T06:15:00Z',
    text: 'ready',
  });
  paneMock.mockResolvedValue({
    pane_id: 'macbook/w3:pX',
    machine: 'macbook',
    workspace_id: 'w3',
    label: 'Herdr',
    cwd: '/dev',
    agent_status: 'idle',
  });
  revokeConfirmMock.mockResolvedValue({ ok: true, revoked: 1 });
  syncPaneMock.mockResolvedValue({ found: false, pane: null });
});

afterEach(cleanup);

describe('Phase 3 Inbox screen & LoopCard triage flows', () => {
  it('renders ranked P0 -> P2 loops, supports status/project filters and cursor pagination', async () => {
    const p2 = makeLoop({
      id: 21,
      priority: 2,
      kind: 'awaiting_decision',
      project_id: 9,
      project_name: 'orcha-app',
      headline: 'Pick theme token',
      created_at: '2026-12-30T01:00:00Z',
    });
    const p0 = makeLoop({
      id: 20,
      priority: 0,
      kind: 'blocked_prompt',
      project_id: 3,
      project_name: 'Herdr reliability',
      headline: 'Claude permission check',
      created_at: '2026-12-30T05:00:00Z',
    });
    const p1 = makeLoop({
      id: 22,
      priority: 1,
      kind: 'ready_to_ship',
      project_id: 3,
      project_name: 'Herdr reliability',
      headline: 'Worktree ready',
      created_at: '2026-12-30T04:00:00Z',
    });
    const page2Item = makeLoop({
      id: 23,
      priority: 3,
      kind: 'fyi',
      project_id: 3,
      project_name: 'Herdr reliability',
      headline: 'Nightly build completed',
      created_at: '2026-12-30T05:30:00Z',
    });

    listLoopsMock.mockImplementation(async (_s: unknown, opts: Record<string, unknown> = {}) => {
      if (opts.cursor === 'cursor_page_2') {
        return sampleListResponse([page2Item], { total_open: 4, next_cursor: null });
      }
      if (opts.state === 'snoozed') {
        return sampleListResponse(
          [
            makeLoop({
              id: 30,
              state: 'snoozed',
              effective_state: 'snoozed',
              snooze_until: '2026-12-30T12:00:00Z',
              headline: 'Snoozed review item',
            }),
          ],
          { total_open: 4, total_snoozed: 1 }
        );
      }
      if (opts.project_id === 9) {
        return sampleListResponse([p2], { total_open: 1, total_snoozed: 0 });
      }
      return sampleListResponse([p2, p1, p0], {
        total_open: 4,
        total_snoozed: 1,
        next_cursor: 'cursor_page_2',
      });
    });

    render(Inbox);
    await flush();

    // Ranked strictly P0 -> P1 -> P2 regardless of input order
    const cards = screen.getAllByTestId('loop-card');
    expect(cards.map((c) => c.getAttribute('data-loop-id'))).toEqual(['20', '22', '21']);

    // Load more uses cursor pagination
    const loadMoreBtn = screen.getByTestId('inbox-load-more');
    await fireEvent.click(loadMoreBtn);
    await flush();

    expect(listLoopsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state: 'open', cursor: 'cursor_page_2', limit: 50 })
    );
    expect(screen.getAllByTestId('loop-card')).toHaveLength(4);
    expect(screen.getByText('Nightly build completed')).toBeTruthy();

    // Project filter pill queries GET /projtrack/loops with project_id
    const orchaPill = screen
      .getAllByTestId('inbox-project-pill')
      .find((el) => el.getAttribute('data-project-id') === '9');
    expect(orchaPill).toBeTruthy();
    await fireEvent.click(orchaPill!);
    await flush();

    expect(listLoopsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state: 'open', project_id: 9 })
    );
    expect(screen.getByTestId('inbox-active-project-filter')).toBeTruthy();
    expect(screen.getAllByTestId('loop-card')).toHaveLength(1);

    // Status filter switches to Snoozed
    await fireEvent.click(screen.getByRole('button', { name: /Snoozed/ }));
    await flush();

    expect(listLoopsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state: 'snoozed' })
    );
    expect(screen.getByText('Snoozed review item')).toBeTruthy();
  });

  it('executes 1-tap Snooze 1h/4h/24h, Unsnooze, Resolve, and Reopen with expected_version and handles 409 conflict', async () => {
    const openLoop = makeLoop({ id: 41, version: 3 });
    const snoozedLoop = makeLoop({
      id: 42,
      state: 'snoozed',
      effective_state: 'snoozed',
      snooze_until: '2026-12-30T10:00:00Z',
      version: 5,
    });
    const resolvedLoop = makeLoop({
      id: 43,
      state: 'resolved',
      effective_state: 'resolved',
      resolved_at: '2026-12-30T05:00:00Z',
      version: 7,
    });

    listLoopsMock.mockImplementation(async (_s: unknown, opts: Record<string, unknown> = {}) => {
      if (opts.state === 'snoozed') return sampleListResponse([snoozedLoop], { total_snoozed: 1 });
      if (opts.state === 'resolved') return sampleListResponse([resolvedLoop]);
      return sampleListResponse([openLoop], { total_open: 1, total_snoozed: 1 });
    });

    snoozeLoopMock.mockResolvedValue({
      ok: true,
      loop: { ...openLoop, state: 'snoozed', effective_state: 'snoozed', version: 4 },
    });
    unsnoozeLoopMock.mockResolvedValue({
      ok: true,
      loop: { ...snoozedLoop, state: 'open', effective_state: 'open', snooze_until: null, version: 6 },
    });
    resolveLoopMock.mockRejectedValueOnce(
      new ApiError('HTTP 409: loop_state_changed', 409, undefined, { error: 'loop_state_changed' })
    );
    reopenLoopMock.mockResolvedValue({
      ok: true,
      loop: { ...resolvedLoop, state: 'open', effective_state: 'open', resolved_at: null, version: 8 },
    });

    render(Inbox);
    await flush();

    // 1-tap Snooze 4h (240 minutes)
    await fireEvent.click(screen.getByTestId('loop-snooze-4h'));
    await flush();
    expect(snoozeLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      41,
      expect.objectContaining({ expected_version: 3, minutes: 240 })
    );

    // 1-tap Resolve hitting 409 loop_state_changed shows alert toast & refreshes
    await fireEvent.click(screen.getByTestId('loop-resolve-btn'));
    await flush();
    expect(resolveLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      41,
      expect.objectContaining({ expected_version: 3 })
    );
    expect(app.toast?.tone).toBe('alert');
    expect(app.toast?.text).toMatch(/changed elsewhere/i);

    // Switch to Snoozed -> 1-tap Unsnooze
    await fireEvent.click(screen.getByRole('button', { name: /Snoozed/ }));
    await flush();
    await fireEvent.click(screen.getByTestId('loop-unsnooze-btn'));
    await flush();
    expect(unsnoozeLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      42,
      expect.objectContaining({ expected_version: 5 })
    );

    // Switch to Resolved -> 1-tap Reopen
    await fireEvent.click(screen.getByRole('button', { name: 'Resolved' }));
    await flush();
    await fireEvent.click(screen.getByTestId('loop-reopen-btn'));
    await flush();
    expect(reopenLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      43,
      expect.objectContaining({ expected_version: 7 })
    );
  });

  it('runs 2-step verbatim confirmation modal: revokes token on Cancel and executes on Confirm', async () => {
    const loop = makeLoop({ id: 55, version: 4 });
    listLoopsMock.mockResolvedValue(sampleListResponse([loop]));
    confirmLoopMock.mockResolvedValue({
      token: 'tok_verbatim_1',
      loop_id: 55,
      loop_version: 4,
      action_id: 'ship',
      expires_at: '2026-12-30T06:17:00Z',
    });
    executeLoopMock.mockResolvedValue({
      ok: true,
      loop: { ...loop, state: 'resolved', effective_state: 'resolved', version: 6 },
    });

    render(Inbox);
    await flush();

    // Step 1: click Ship It -> POST /confirm -> modal shows FULL verbatim payload with ZERO truncation
    const shipBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'ship');
    await fireEvent.click(shipBtn!);
    await flush();

    expect(confirmLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      55,
      expect.objectContaining({ expected_version: 4, action_id: 'ship', actor: 'app' })
    );
    const payloadEl = screen.getByTestId('confirm-verbatim-payload');
    expect(payloadEl.textContent).toBe(LONG_VERBATIM_PROMPT);
    expect(payloadEl.textContent).toContain('BEGIN_VERBATIM_PROMPT');
    expect(payloadEl.textContent).toContain('END_VERBATIM_MARKER_9981');

    // Cancel MUST revoke the confirmation token and NOT execute
    await fireEvent.click(screen.getByTestId('confirm-cancel-btn'));
    await flush();

    expect(revokeConfirmMock).toHaveBeenCalledWith(
      expect.anything(),
      55,
      expect.objectContaining({ token: 'tok_verbatim_1', action_id: 'ship', actor: 'app' })
    );
    expect(executeLoopMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('loop-confirm-sheet')).toBeNull();

    // Re-open with a fresh token -> click Confirm & Send -> executes action without revoking
    confirmLoopMock.mockResolvedValueOnce({
      token: 'tok_verbatim_2',
      loop_id: 55,
      loop_version: 4,
      action_id: 'ship',
      expires_at: '2026-12-30T06:18:00Z',
    });
    revokeConfirmMock.mockClear();

    await fireEvent.click(shipBtn!);
    await flush();
    await fireEvent.click(screen.getByTestId('confirm-execute-btn'));
    await flush();

    expect(executeLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      55,
      expect.objectContaining({
        expected_version: 4,
        action_id: 'ship',
        confirmation_token: 'tok_verbatim_2',
      })
    );
    expect(revokeConfirmMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('loop-confirm-sheet')).toBeNull();
  });

  it('displays uncertain-delivery banner, disables normal actions, allows jump to pane, and reconciles via POST /reconcile', async () => {
    const uncertainLoop = makeLoop({
      id: 77,
      version: 9,
      active_run: {
        id: 501,
        action_id: 'ship',
        action_type: 'prompt',
        status: 'unknown',
        detail: 'runner HTTP timeout after dispatch',
        created_at: '2026-12-30T06:10:00Z',
        updated_at: '2026-12-30T06:11:00Z',
      },
    });
    listLoopsMock.mockResolvedValue(sampleListResponse([uncertainLoop]));
    reconcileLoopMock.mockResolvedValue({
      ok: true,
      loop: { ...uncertainLoop, active_run: null, version: 10 },
    });

    const onOpenLoopTarget = vi.fn();
    render(Inbox, { props: { onOpenLoopTarget } });
    await flush();

    const banner = screen.getByTestId('loop-uncertain-banner');
    expect(banner.textContent).toContain('Delivery uncertain');
    expect(banner.textContent).toContain('runner HTTP timeout after dispatch');

    // Normal snooze/resolve/suggested actions are disabled while unknown run blocks loop
    expect((screen.getByTestId('loop-resolve-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('loop-snooze-1h') as HTMLButtonElement).disabled).toBe(true);

    // 1-tap jump into guarded TaskDetail/session remains enabled so user can inspect the pane!
    await fireEvent.click(screen.getByTestId('loop-open-target-btn'));
    expect(onOpenLoopTarget).toHaveBeenCalledWith(uncertainLoop);

    // Reconcile as retry_ready sends exact run_id and expected_version
    await fireEvent.click(screen.getByTestId('reconcile-retry-btn'));
    await flush();

    expect(reconcileLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      77,
      expect.objectContaining({
        expected_version: 9,
        run_id: 501,
        outcome: 'retry_ready',
      })
    );
  });

  it('degrades gracefully when backend returns 404/501 without loops, but shows error banner on 503 outage', async () => {
    listLoopsMock.mockRejectedValueOnce(new ApiError('HTTP 404', 404));
    render(Inbox);
    await flush();

    expect(app.loopsUnsupported).toBe(true);
    expect(screen.getByTestId('inbox-unsupported')).toBeTruthy();

    cleanup();
    app.resetLoopsState();
    listLoopsMock.mockRejectedValueOnce(
      new ApiError('HTTP 503: ledger_busy', 503, undefined, { error: 'ledger_busy' })
    );
    render(Inbox);
    await flush();

    expect(app.loopsUnsupported).toBe(false);
    expect(screen.queryByTestId('inbox-unsupported')).toBeNull();
    expect(screen.getByText(/HTTP 503/)).toBeTruthy();
  });

  it('disables pane actions when guard_complete is false and handles blocked-dialog / uncertain-delivery execution errors', async () => {
    const unguardedLoop = makeLoop({
      id: 61,
      guard_complete: false,
      terminal_id: null,
      agent_session_id: null,
      guard: {},
    });
    listLoopsMock.mockResolvedValueOnce(sampleListResponse([unguardedLoop]));

    render(Inbox);
    await flush();

    for (const btn of screen.getAllByTestId('loop-suggested-action')) {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    }
    expect(screen.getByText(/guard metadata is incomplete/i)).toBeTruthy();

    // Test 409 pane_blocked_dialog_unverified in confirmation sheet
    cleanup();
    const guardedLoop = makeLoop({ id: 62, version: 2 });
    listLoopsMock.mockResolvedValue(sampleListResponse([guardedLoop]));
    confirmLoopMock.mockResolvedValueOnce({
      token: 'tok_blocked_1',
      loop_id: 62,
      loop_version: 2,
      action_id: 'abort',
      expires_at: '2026-12-30T06:20:00Z',
    });
    executeLoopMock.mockRejectedValueOnce(
      new ApiError('HTTP 409: pane_blocked_dialog_unverified', 409, 'pane_blocked_dialog_unverified', {
        error: 'pane_blocked_dialog_unverified',
        code: 'pane_blocked_dialog_unverified',
      })
    );

    render(Inbox);
    await flush();

    const keysBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'abort');
    await fireEvent.click(keysBtn!);
    await flush();

    // Verbatim keys rendered in confirmation sheet
    expect(screen.getByTestId('confirm-verbatim-payload').textContent).toBe('Escape  C-c');

    await fireEvent.click(screen.getByTestId('confirm-execute-btn'));
    await flush();

    expect(screen.getByTestId('confirm-error').textContent).toMatch(/blocked dialog/i);
  });
});

describe('Phase 3 AppShell Inbox badge & Fleet project open-loop pill integration', () => {
  it('shows live Inbox badge highlighting P0 count in AppShell and jumps from Fleet project pill to filtered Inbox', async () => {
    const p0Loop = makeLoop({
      id: 90,
      project_id: 3,
      project_name: 'Herdr reliability',
      priority: 0,
      kind: 'blocked_prompt',
      headline: 'Approve rebase',
    });
    const p1Loop = makeLoop({
      id: 91,
      project_id: 3,
      project_name: 'Herdr reliability',
      priority: 1,
      headline: 'Merge PR #42',
    });

    fleetMock.mockResolvedValue(sampleFleetWithLoops([p0Loop, p1Loop]));
    listLoopsMock.mockResolvedValue(sampleListResponse([p0Loop, p1Loop]));

    render(App);
    await flush();

    // AppShell Inbox tab displays live open-loop count badge with P0 urgent highlight
    const badge = screen.getByTestId('inbox-tab-badge');
    expect(badge.textContent?.trim()).toBe('2');
    expect(badge.getAttribute('data-p0-count')).toBe('1');
    expect(badge.className).toContain('p0');

    // Fleet project card displays open-loop pill with count, P0 highlight, and top headline
    const pill = screen.getByTestId('fleet-project-loops-pill');
    expect(within(pill).getByText('2 open loops')).toBeTruthy();
    expect(within(pill).getByText('1 P0')).toBeTruthy();
    expect(within(pill).getByText('Approve rebase')).toBeTruthy();

    // Clicking the Fleet project pill jumps straight to Inbox pre-filtered to Project #3!
    await fireEvent.click(pill);
    await flush();

    expect(app.tab).toBe('inbox');
    expect(app.inboxProjectFilter).toBe(3);
    expect(screen.getByRole('heading', { name: 'Next Up' })).toBeTruthy();
    expect(screen.getByTestId('inbox-active-project-filter').textContent).toContain(
      'Herdr reliability'
    );
    expect(listLoopsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state: 'open', project_id: 3 })
    );
  });

  it('calls onOpenInbox callback when clicking Fleet project open-loop pill standalone', async () => {
    const p1Loop = makeLoop({ id: 92, project_id: 3, priority: 1, headline: 'Review diff' });
    fleetMock.mockResolvedValue(sampleFleetWithLoops([p1Loop]));
    const onOpenInbox = vi.fn();

    render(Fleet, {
      props: {
        onOpenProject: vi.fn(),
        onOpenPane: vi.fn(),
        onOpenSession: vi.fn(),
        onOpenInbox,
      },
    });
    await flush();

    const pill = screen.getByTestId('fleet-project-loops-pill');
    await fireEvent.click(pill);
    expect(onOpenInbox).toHaveBeenCalledWith(3);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Astra Phase 3 Audit Regression Suite (§7 P0, P1, P2)', () => {
  it('P0.1A: Android Back dismisses & revokes confirmation sheet before switching tabs; navigating away revokes exactly once', async () => {
    const loop = makeLoop({ id: 101, version: 2 });
    fleetMock.mockResolvedValue(sampleFleetWithLoops([loop]));
    listLoopsMock.mockResolvedValue(sampleListResponse([loop]));
    confirmLoopMock.mockResolvedValueOnce({
      token: 'tok_back_1',
      loop_id: 101,
      loop_version: 2,
      action_id: 'ship',
      expires_at: '2026-12-30T06:20:00Z',
    });

    app.tab = 'inbox';
    render(App);
    await flush();

    const shipBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'ship');
    await fireEvent.click(shipBtn!);
    await flush();
    expect(screen.getByTestId('loop-confirm-sheet')).toBeTruthy();

    // Android Back dismisses confirmation sheet, stays on Inbox, and revokes token exactly once
    expect(app.handleBack()).toBe(true);
    await flush();
    expect(app.tab).toBe('inbox');
    expect(screen.queryByTestId('loop-confirm-sheet')).toBeNull();
    expect(revokeConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeConfirmMock).toHaveBeenCalledWith(
      expect.anything(),
      101,
      expect.objectContaining({ token: 'tok_back_1', action_id: 'ship', actor: 'app' })
    );

    // Open a second token and navigate directly away to Fleet tab -> unmount revokes exactly once
    confirmLoopMock.mockResolvedValueOnce({
      token: 'tok_nav_2',
      loop_id: 101,
      loop_version: 2,
      action_id: 'ship',
      expires_at: '2026-12-30T06:21:00Z',
    });
    revokeConfirmMock.mockClear();

    await fireEvent.click(shipBtn!);
    await flush();
    expect(screen.getByTestId('loop-confirm-sheet')).toBeTruthy();

    app.setTab('fleet');
    await flush();
    expect(revokeConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeConfirmMock).toHaveBeenCalledWith(
      expect.anything(),
      101,
      expect.objectContaining({ token: 'tok_nav_2', action_id: 'ship', actor: 'app' })
    );
  });

  it('P0.1B: unmounting before /confirm resolves immediately revokes the late token', async () => {
    const loop = makeLoop({ id: 102, version: 1 });
    listLoopsMock.mockResolvedValue(sampleListResponse([loop]));
    const pendingConfirm = deferred<{
      token: string;
      loop_id: number;
      loop_version: number;
      action_id: string;
      expires_at: string;
    }>();
    confirmLoopMock.mockReturnValueOnce(pendingConfirm.promise);

    const { unmount } = render(Inbox);
    await flush();

    const shipBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'ship');
    await fireEvent.click(shipBtn!);

    // Navigate away / unmount while /confirm is still pending
    unmount();
    pendingConfirm.resolve({
      token: 'tok_late_unmount',
      loop_id: 102,
      loop_version: 1,
      action_id: 'ship',
      expires_at: '2026-12-30T06:22:00Z',
    });
    await flush();

    expect(revokeConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeConfirmMock).toHaveBeenCalledWith(
      expect.anything(),
      102,
      expect.objectContaining({ token: 'tok_late_unmount', action_id: 'ship', actor: 'app' })
    );
  });

  it('P0.1C: resolving two concurrent confirmation requests in reverse order revokes the older token and keeps the newer draft', async () => {
    const loopA = makeLoop({
      id: 201,
      priority: 0,
      headline: 'Loop A',
      suggested_actions: [
        { id: 'act_a', label: 'Action A', type: 'prompt', payload: { text: 'PROMPT_A' } },
      ],
    });
    const loopB = makeLoop({
      id: 202,
      priority: 1,
      headline: 'Loop B',
      suggested_actions: [
        { id: 'act_b', label: 'Action B', type: 'prompt', payload: { text: 'PROMPT_B' } },
      ],
    });
    listLoopsMock.mockResolvedValue(sampleListResponse([loopA, loopB]));

    const dA = deferred<{
      token: string;
      loop_id: number;
      loop_version: number;
      action_id: string;
      expires_at: string;
    }>();
    const dB = deferred<{
      token: string;
      loop_id: number;
      loop_version: number;
      action_id: string;
      expires_at: string;
    }>();
    confirmLoopMock.mockReturnValueOnce(dA.promise).mockReturnValueOnce(dB.promise);

    render(Inbox);
    await flush();

    const btnA = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'act_a');
    const btnB = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'act_b');

    await fireEvent.click(btnA!);
    await fireEvent.click(btnB!);

    // Resolve B first, then A (reverse order!)
    dB.resolve({
      token: 'tok_B_new',
      loop_id: 202,
      loop_version: 1,
      action_id: 'act_b',
      expires_at: '2026-12-30T06:22:00Z',
    });
    await flush();
    expect(screen.getByTestId('confirm-verbatim-payload').textContent).toBe('PROMPT_B');

    dA.resolve({
      token: 'tok_A_stale',
      loop_id: 201,
      loop_version: 1,
      action_id: 'act_a',
      expires_at: '2026-12-30T06:22:00Z',
    });
    await flush();

    // Newer draft B must remain intact, and stale token A must be revoked immediately!
    expect(screen.getByTestId('confirm-verbatim-payload').textContent).toBe('PROMPT_B');
    expect(revokeConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeConfirmMock).toHaveBeenCalledWith(
      expect.anything(),
      201,
      expect.objectContaining({ token: 'tok_A_stale', action_id: 'act_a', actor: 'app' })
    );
  });

  it('P0.1D: pre-claim /action failure (e.g. 503 unavailable executor) still revokes the token on Cancel', async () => {
    const loop = makeLoop({ id: 203, version: 3 });
    listLoopsMock.mockResolvedValue(sampleListResponse([loop]));
    confirmLoopMock.mockResolvedValueOnce({
      token: 'tok_preclaim_1',
      loop_id: 203,
      loop_version: 3,
      action_id: 'ship',
      expires_at: '2026-12-30T06:23:00Z',
    });
    executeLoopMock.mockRejectedValueOnce(new ApiError('HTTP 503: executor unavailable', 503));

    render(Inbox);
    await flush();

    const shipBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'ship');
    await fireEvent.click(shipBtn!);
    await flush();

    await fireEvent.click(screen.getByTestId('confirm-execute-btn'));
    await flush();

    expect(screen.getByTestId('confirm-error').textContent).toContain('503');
    // Confirm button stays disabled (no blind duplicate execution), Cancel revokes token!
    expect((screen.getByTestId('confirm-execute-btn') as HTMLButtonElement).disabled).toBe(true);

    await fireEvent.click(screen.getByTestId('confirm-cancel-btn'));
    await flush();

    expect(revokeConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeConfirmMock).toHaveBeenCalledWith(
      expect.anything(),
      203,
      expect.objectContaining({ token: 'tok_preclaim_1', action_id: 'ship', actor: 'app' })
    );
  });

  it('P0.2A: opening a loop whose stored occupant differs from current Fleet locks TaskDetail into read-only conflict mode', async () => {
    // Loop captured occupant A (term_A, sess_A, seq 12)
    const loopA = makeLoop({
      id: 301,
      task_id: null,
      bridge_pane_id: 'macbook/w3:pX',
      terminal_id: 'term_A',
      agent_session_id: 'sess_A',
      occupancy_seq: 12,
      guard: {
        expected_terminal_id: 'term_A',
        expected_provider: 'claude',
        expected_agent_session_id: 'sess_A',
        expected_occupancy_seq: 12,
      },
    });

    // Fleet already refreshed and shows replacement occupant B on the same pane!
    const fleetWithOccupantB: FleetResponse = {
      generated_at: '2026-12-30T06:25:00Z',
      totals: { working: 1, blocked: 0, queued: 0, open_loops: 1 },
      machines: [{ machine: 'macbook', reachable: true }],
      projects: [
        {
          id: 3,
          name: 'Herdr reliability',
          status: 'active',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-30T06:25:00Z',
          panes: [
            {
              machine: 'macbook',
              terminal_id: 'term_B',
              pane_id: 'w3:pX',
              bridge_pane_id: 'macbook/w3:pX',
              occupancy_seq: 13,
              provider: 'claude',
              has_agent: true,
              agent_status: 'idle',
              agent_session_id: 'sess_B',
              workspace_id: 'w3',
              workspace_label: 'Herdr',
              cwd: '/dev',
              state: 'live',
            },
          ],
        },
      ],
      unsorted_workspaces: [],
    };
    fleetMock.mockResolvedValue(fleetWithOccupantB);
    listLoopsMock.mockResolvedValue(sampleListResponse([loopA]));
    readMock.mockResolvedValue({
      pane_id: 'macbook/w3:pX',
      machine: 'macbook',
      agent_status: 'idle',
      terminal_id: 'term_B',
      provider: 'claude',
      has_agent: true,
      agent_session_id: 'sess_B',
      occupancy_seq: 13,
      read_at: '2026-12-30T06:25:00Z',
      text: 'new occupant B output',
    });
    paneMock.mockResolvedValue({
      pane_id: 'macbook/w3:pX',
      machine: 'macbook',
      workspace_id: 'w3',
      label: 'Herdr',
      cwd: '/dev',
      agent_status: 'idle',
      terminal_id: 'term_B',
      provider: 'claude',
      has_agent: true,
      agent_session_id: 'sess_B',
      occupancy_seq: 13,
    });

    app.setFleet(fleetWithOccupantB);
    app.tab = 'inbox';
    render(App);
    await flush();

    // Jump from loop A into TaskDetail session view
    await fireEvent.click(screen.getByTestId('loop-open-target-btn'));
    await flush();

    // TaskDetail MUST detect occupant A -> occupant B conflict and lock the composer!
    const input = screen.getByPlaceholderText(/Pane occupant changed/i) as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
  });

  it('P0.2B: historical loop metadata cannot establish a verified live task binding in TaskDetail', async () => {
    const loopForTask = makeLoop({
      id: 302,
      task_id: 390,
      project_id: 3,
      bridge_pane_id: 'macbook/w3:pX',
      terminal_id: 'term_hist',
      agent_session_id: 'sess_hist',
      occupancy_seq: 1,
      guard: {
        expected_terminal_id: 'term_hist',
        expected_provider: 'claude',
        expected_agent_session_id: 'sess_hist',
        expected_occupancy_seq: 1,
      },
    });

    // Fleet is active and has NO verified pane linked to task #390 (pane exists unlinked)
    const fleetWithoutTaskBinding: FleetResponse = {
      generated_at: '2026-12-30T06:25:00Z',
      totals: { working: 0, blocked: 0, queued: 0, open_loops: 1 },
      machines: [{ machine: 'macbook', reachable: true }],
      projects: [
        {
          id: 3,
          name: 'Herdr reliability',
          status: 'active',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-30T06:25:00Z',
          panes: [],
          unlinked_running_tasks: [
            {
              id: 390,
              project_id: 3,
              title: 'Unlinked running task',
              status: 'running',
              session_ref: 'macbook:w3:pX',
              result_summary: '',
              created_at: '2026-12-30T05:00:00Z',
              updated_at: '2026-12-30T06:00:00Z',
              reason: 'no_verified_live_pane',
            },
          ],
        },
      ],
      unsorted_workspaces: [],
    };
    taskMock.mockResolvedValue({
      id: 390,
      project_id: 3,
      title: 'Unlinked running task',
      status: 'running',
      session_ref: 'macbook:w3:pX',
      result_summary: '',
      created_at: '2026-12-30T05:00:00Z',
      updated_at: '2026-12-30T06:00:00Z',
      events: [],
    });
    fleetMock.mockResolvedValue(fleetWithoutTaskBinding);
    listLoopsMock.mockResolvedValue(sampleListResponse([loopForTask]));

    app.setFleet(fleetWithoutTaskBinding);
    app.tab = 'inbox';
    render(App);
    await flush();

    await fireEvent.click(screen.getByTestId('loop-open-target-btn'));
    await flush();

    // Must remain read-only (no active composer for an unverified/unlinked task!)
    expect(screen.queryByPlaceholderText(/Message this session/i)).toBeNull();
  });

  it('P1.1: switching hubs clears stale cards with identical IDs/versions and revokes old tokens on the original hub', async () => {
    const hubALoop = makeLoop({ id: 12, version: 1, headline: 'Hub A Loop #12' });
    const hubBLoop = makeLoop({ id: 12, version: 1, headline: 'Hub B Loop #12' });

    app.settings = { ...app.settings, bridgeUrl: 'http://hub-a.local:17988', token: 'tok-a' };

    listLoopsMock.mockImplementation(async (s: { bridgeUrl: string }) => {
      if (s.bridgeUrl === 'http://hub-b.local:17988') {
        return sampleListResponse([hubBLoop]);
      }
      return sampleListResponse([hubALoop]);
    });
    confirmLoopMock.mockResolvedValueOnce({
      token: 'tok_hub_a',
      loop_id: 12,
      loop_version: 1,
      action_id: 'ship',
      expires_at: '2026-12-30T06:30:00Z',
    });

    render(Inbox);
    await flush();
    expect(screen.getByText('Hub A Loop #12')).toBeTruthy();

    // Open confirmation on Hub A
    const shipBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'ship');
    await fireEvent.click(shipBtn!);
    await flush();
    expect(screen.getByTestId('loop-confirm-sheet')).toBeTruthy();

    // Switch settings to Hub B
    await app.updateSettings({ bridgeUrl: 'http://hub-b.local:17988', token: 'tok-b' });
    await flush();

    // Old confirmation MUST be revoked against Hub A (original connection), NOT Hub B!
    expect(revokeConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeConfirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ bridgeUrl: 'http://hub-a.local:17988', token: 'tok-a' }),
      12,
      expect.objectContaining({ token: 'tok_hub_a' })
    );
    expect(screen.queryByTestId('loop-confirm-sheet')).toBeNull();
    expect(screen.queryByText('Hub A Loop #12')).toBeNull();
    expect(screen.getByText('Hub B Loop #12')).toBeTruthy();
  });

  it('P1.3: drops stale pagination responses after switching projects or statuses', async () => {
    const projALoop1 = makeLoop({
      id: 401,
      project_id: 3,
      project_name: 'Project A',
      headline: 'Project A Page 1',
    });
    const projALoop2 = makeLoop({
      id: 402,
      project_id: 3,
      project_name: 'Project A',
      headline: 'Project A Stale Page 2',
    });
    const projBLoop1 = makeLoop({
      id: 501,
      project_id: 9,
      project_name: 'Project B',
      headline: 'Project B Page 1',
    });

    const stalePage2 = deferred<LoopListResponse>();
    listLoopsMock.mockImplementation(async (_s: unknown, opts: Record<string, unknown> = {}) => {
      if (opts.cursor === 'cursor_a_2') return stalePage2.promise;
      if (opts.project_id === 9) {
        return sampleListResponse([projBLoop1], { total_open: 1, next_cursor: null });
      }
      if (opts.project_id === 3) {
        return sampleListResponse([projALoop1], { total_open: 2, next_cursor: 'cursor_a_2' });
      }
      return sampleListResponse([projALoop1, projBLoop1], {
        total_open: 3,
        next_cursor: 'cursor_a_2',
      });
    });

    render(Inbox);
    await flush();

    // Start Load More for current scope, then switch to Project B BEFORE page 2 resolves
    await fireEvent.click(screen.getByTestId('inbox-load-more'));
    const projBPill = screen
      .getAllByTestId('inbox-project-pill')
      .find((el) => el.getAttribute('data-project-id') === '9');
    await fireEvent.click(projBPill!);
    await flush();

    expect(screen.getByText('Project B Page 1')).toBeTruthy();

    // Delayed Page 2 arrives for previous scope — MUST be ignored!
    stalePage2.resolve(
      sampleListResponse([projALoop2], { total_open: 99, next_cursor: 'cursor_stale_3' })
    );
    await flush();

    expect(screen.queryByText('Project A Stale Page 2')).toBeNull();
    expect(screen.getAllByTestId('loop-card')).toHaveLength(1);
    expect(screen.queryByTestId('inbox-load-more')).toBeNull();
  });

  it('P1.2: executes a suggested snooze action containing only absolute `until` without substituting 60m', async () => {
    const loop = makeLoop({
      id: 601,
      version: 2,
      suggested_actions: [
        {
          id: 'tmrw',
          label: 'Until Tomorrow',
          type: 'snooze',
          payload: { until: '2026-12-31T18:00:00Z' },
        },
      ],
    });
    listLoopsMock.mockResolvedValue(sampleListResponse([loop]));
    snoozeLoopMock.mockResolvedValue({
      ok: true,
      loop: { ...loop, state: 'snoozed', effective_state: 'snoozed', snooze_until: '2026-12-31T18:00:00Z', version: 3 },
    });

    render(Inbox);
    await flush();

    await fireEvent.click(screen.getByTestId('loop-suggested-action'));
    await flush();

    expect(snoozeLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      601,
      expect.objectContaining({
        expected_version: 2,
        until: '2026-12-31T18:00:00Z',
      })
    );
    const sentBody = snoozeLoopMock.mock.calls[0][2] as Record<string, unknown>;
    expect(sentBody).not.toHaveProperty('minutes');
  });

  it('P1.4: displays complete verbatim payload for confirmed ledger actions (absolute snooze & resolve note) with ledger-only note', async () => {
    const loop = makeLoop({
      id: 701,
      version: 4,
      suggested_actions: [
        {
          id: 'defer_abs',
          label: 'Defer Until Jan 2',
          type: 'snooze',
          confirm: true,
          payload: { until: '2027-01-02T15:00:00Z' },
        },
        {
          id: 'close_note',
          label: 'Close with Note',
          type: 'resolve',
          requires_confirmation: true,
          payload: { note: 'Verified manually on staging cluster #4' },
        },
      ],
    });
    listLoopsMock.mockResolvedValue(sampleListResponse([loop]));
    confirmLoopMock
      .mockResolvedValueOnce({
        token: 'tok_ledger_1',
        loop_id: 701,
        loop_version: 4,
        action_id: 'defer_abs',
        expires_at: '2026-12-30T06:30:00Z',
      })
      .mockResolvedValueOnce({
        token: 'tok_ledger_2',
        loop_id: 701,
        loop_version: 4,
        action_id: 'close_note',
        expires_at: '2026-12-30T06:30:00Z',
      });

    render(Inbox);
    await flush();

    // Confirmed absolute snooze shows full ISO timestamp and ledger-only guard note
    const deferBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'defer_abs');
    await fireEvent.click(deferBtn!);
    await flush();

    expect(screen.getByTestId('confirm-verbatim-payload').textContent).toContain(
      '2027-01-02T15:00:00Z'
    );
    expect(screen.getByTestId('confirm-guard-note').textContent).toMatch(/Ledger-only action/i);

    await fireEvent.click(screen.getByTestId('confirm-cancel-btn'));
    await flush();

    // Confirmed resolve with note shows full resolution note verbatim
    const closeBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'close_note');
    await fireEvent.click(closeBtn!);
    await flush();

    expect(screen.getByTestId('confirm-verbatim-payload').textContent).toContain(
      'Verified manually on staging cluster #4'
    );
  });

  it('P1.5: hides prompt buttons for a fully guarded socket-only remote linked task while keeping keys and safe controls', async () => {
    const socketLoop = makeLoop({
      id: 801,
      task_id: 390,
      machine: 'mini',
      machine_transport: 'socket',
      guard_complete: true,
      suggested_actions: [
        { id: 'ship', label: 'Ship It', type: 'prompt', payload: { text: 'Merge now' } },
        { id: 'abort', label: 'Interrupt', type: 'keys', payload: { keys: ['Escape'] } },
      ],
    });
    listLoopsMock.mockResolvedValue(sampleListResponse([socketLoop]));

    render(Inbox);
    await flush();

    const actions = screen.getAllByTestId('loop-suggested-action');
    expect(actions.map((a) => a.getAttribute('data-action-id'))).toEqual(['abort']);
    expect(screen.getByTestId('socket-remote-prompt-note').textContent).toMatch(
      /socket-only remote machine/i
    );
    expect(screen.getByTestId('loop-resolve-btn')).toBeTruthy();
  });

  it('P2.3: treats empty or explicitly unsuccessful execution responses as errors rather than claiming "Sent"', async () => {
    const loop = makeLoop({ id: 901, version: 2 });
    listLoopsMock.mockResolvedValue(sampleListResponse([loop]));
    confirmLoopMock
      .mockResolvedValueOnce({
        token: 'tok_empty_1',
        loop_id: 901,
        loop_version: 2,
        action_id: 'ship',
        expires_at: '2026-12-30T06:30:00Z',
      })
      .mockResolvedValueOnce({
        token: 'tok_false_2',
        loop_id: 901,
        loop_version: 2,
        action_id: 'ship',
        expires_at: '2026-12-30T06:30:00Z',
      });
    executeLoopMock
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ ok: false, error: 'claim_rejected' });

    render(Inbox);
    await flush();

    const shipBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'ship');

    // Case 1: empty (undefined) execution response
    await fireEvent.click(shipBtn!);
    await flush();
    await fireEvent.click(screen.getByTestId('confirm-execute-btn'));
    await flush();

    expect(screen.getByTestId('confirm-error').textContent).toMatch(/did not confirm success/i);
    expect(app.toast?.text).not.toMatch(/^Sent /);
    // Cancel revokes token since server didn't confirm consumption
    await fireEvent.click(screen.getByTestId('confirm-cancel-btn'));
    await flush();
    expect(revokeConfirmMock).toHaveBeenCalledWith(
      expect.anything(),
      901,
      expect.objectContaining({ token: 'tok_empty_1' })
    );

    // Case 2: explicit { ok: false, error: 'claim_rejected' } response
    await fireEvent.click(shipBtn!);
    await flush();
    await fireEvent.click(screen.getByTestId('confirm-execute-btn'));
    await flush();

    expect(screen.getByTestId('confirm-error').textContent).toContain('claim_rejected');
    expect(app.toast?.text).not.toMatch(/^Sent /);
  });

  // ---------- Astra Final Re-Audit Regression Probes (4 items) ----------

  it('Re-audit Probe 1 (P0.1): pending execution A locks out confirmation B, makes background inert, and never orphans a token', async () => {
    const loopA = makeLoop({
      id: 1001,
      priority: 0,
      headline: 'Loop A',
      suggested_actions: [
        { id: 'act_a', label: 'Action A', type: 'prompt', payload: { text: 'PROMPT_A' } },
      ],
    });
    const loopB = makeLoop({
      id: 1002,
      priority: 1,
      headline: 'Loop B',
      suggested_actions: [
        { id: 'act_b', label: 'Action B', type: 'prompt', payload: { text: 'PROMPT_B' } },
      ],
    });
    listLoopsMock.mockResolvedValue(sampleListResponse([loopA, loopB]));
    confirmLoopMock.mockResolvedValueOnce({
      token: 'tok_exec_A',
      loop_id: 1001,
      loop_version: 1,
      action_id: 'act_a',
      expires_at: '2026-12-30T06:30:00Z',
    });

    const pendingExecA = deferred<{ ok: boolean; loop: OpenLoop }>();
    executeLoopMock.mockReturnValueOnce(pendingExecA.promise);

    render(Inbox);
    await flush();

    const btnA = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'act_a')!;
    const btnB = screen
      .getAllByTestId('loop-suggested-action')
      .find((b) => b.getAttribute('data-action-id') === 'act_b') as HTMLButtonElement;

    // 1. Prepare confirmation A
    await fireEvent.click(btnA);
    await flush();
    expect(screen.getByTestId('loop-confirm-sheet')).toBeTruthy();
    // Background container is marked inert & aria-hidden while confirmation sheet is open
    const bg = screen.getByTestId('inbox-background') as HTMLElement & { inert?: boolean };
    expect(bg.inert).toBe(true);
    expect(bg.getAttribute('aria-hidden')).toBe('true');

    // 2. Submit A (leave /action pending)
    await fireEvent.click(screen.getByTestId('confirm-execute-btn'));
    await flush();

    // 3. Background action B is disabled & blocked while A is submitting
    expect(btnB.disabled).toBe(true);
    await fireEvent.click(btnB);
    await flush();
    expect(confirmLoopMock).toHaveBeenCalledTimes(1);

    // 4. Complete execution A -> sheet closes cleanly, zero orphaned token B!
    pendingExecA.resolve({
      ok: true,
      loop: { ...loopA, state: 'resolved', effective_state: 'resolved', version: 2 },
    });
    await flush();

    expect(screen.queryByTestId('loop-confirm-sheet')).toBeNull();
    expect(confirmLoopMock).toHaveBeenCalledTimes(1);
    expect(revokeConfirmMock).not.toHaveBeenCalled();
  });

  it('Re-audit Probe 2 (P1.1): delayed Hub A Fleet response after Hub B loads never overwrites Hub B cache', async () => {
    app.settings = { ...app.settings, bridgeUrl: 'http://hub-a.local:17988', token: 'tok-a' };

    const deferredHubAFleet = deferred<FleetResponse>();
    const hubBFleet: FleetResponse = {
      generated_at: '2026-12-30T06:35:00Z',
      hub_machine: 'hubB',
      totals: { working: 0, blocked: 0, queued: 0, open_loops: 0 },
      machines: [{ machine: 'hubB', is_hub: true, reachable: true }],
      projects: [],
      unsorted_workspaces: [],
    };
    const hubAFleet: FleetResponse = {
      generated_at: '2026-12-30T06:34:00Z',
      hub_machine: 'hubA',
      totals: { working: 1, blocked: 1, queued: 0, open_loops: 3 },
      machines: [{ machine: 'hubA', is_hub: true, reachable: true }],
      projects: [],
      unsorted_workspaces: [],
    };

    fleetMock.mockImplementation((s: { bridgeUrl: string }) => {
      if (s.bridgeUrl === 'http://hub-b.local:17988') return Promise.resolve(hubBFleet);
      return deferredHubAFleet.promise;
    });

    render(Fleet, {
      props: {
        onOpenProject: vi.fn(),
        onOpenPane: vi.fn(),
        onOpenSession: vi.fn(),
      },
    });
    await flush();

    // Switch settings to Hub B while Hub A's Fleet request is still pending
    await app.updateSettings({ bridgeUrl: 'http://hub-b.local:17988', token: 'tok-b' });
    await flush();
    expect(app.fleet?.hub_machine).toBe('hubB');

    // Now resolve the delayed Hub A Fleet response — MUST be discarded!
    deferredHubAFleet.resolve(hubAFleet);
    await flush();

    expect(app.fleet?.hub_machine).toBe('hubB');
    expect(app.fleet?.totals.open_loops).toBe(0);
    expect(app.fleetLegacyFallback).toBe(false);
  });

  it('Re-audit Probe 3 (P1.3): refreshing Inbox during same-scope Load More never permanently disables Load More', async () => {
    const item1 = makeLoop({ id: 1101, headline: 'Item 1' });
    const item2 = makeLoop({ id: 1102, headline: 'Item 2 (stale page 2)' });
    const pendingPage2 = deferred<LoopListResponse>();

    let listCalls = 0;
    listLoopsMock.mockImplementation((_s: unknown, opts: Record<string, unknown> = {}) => {
      if (opts.cursor === 'cursor_page_2') return pendingPage2.promise;
      listCalls += 1;
      return Promise.resolve(
        sampleListResponse([item1], {
          total_open: 2,
          next_cursor: 'cursor_page_2',
        })
      );
    });

    render(Inbox);
    await flush();

    // 1. Start Load More (pending)
    const loadMoreBtn = screen.getByTestId('inbox-load-more') as HTMLButtonElement;
    await fireEvent.click(loadMoreBtn);
    expect(loadMoreBtn.disabled).toBe(true);

    // 2. Refresh Inbox before pagination finishes
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh inbox' }));
    await flush();
    expect(listCalls).toBe(2);

    // 3. Resolve delayed pagination request
    pendingPage2.resolve(sampleListResponse([item2], { total_open: 2, next_cursor: null }));
    await flush();

    // Load More MUST be re-enabled (NOT permanently stuck disabled!) and stale page 2 ignored
    const refreshedBtn = screen.getByTestId('inbox-load-more') as HTMLButtonElement;
    expect(refreshedBtn.disabled).toBe(false);
    expect(screen.queryByText('Item 2 (stale page 2)')).toBeNull();
  });

  it('Re-audit Probe 4 (P1.5): suppresses socket-only linked-task prompts using real backend wire shape and learns on 501 fallback', async () => {
    // Exact current backend wire shape: NO synthetic capabilities/machine_transport on LoopObject!
    const socketWorkerLoop = makeLoop({
      id: 1201,
      task_id: 390,
      machine: 'mini',
      bridge_pane_id: 'mini/w3:p1',
      guard_complete: true,
      suggested_actions: [
        { id: 'ship', label: 'Ship It', type: 'prompt', payload: { text: 'Merge now' } },
        { id: 'abort', label: 'Interrupt', type: 'keys', payload: { keys: ['Escape'] } },
      ],
    });

    // Real fleet.py:179-194 + sync.py:453-459 + app-api.mjs:425-436 wire shape for live socket worker
    app.setFleet({
      generated_at: '2026-12-30T06:40:00Z',
      hub_machine: 'macbook',
      totals: { working: 0, blocked: 0, queued: 0, open_loops: 1 },
      machines: [
        {
          machine: 'macbook',
          config_name: 'local',
          is_hub: true,
          reachable: true,
          last_snapshot_status: 'complete',
          last_complete_snapshot_at: '2026-12-30T06:39:00Z',
          last_transport_ok_at: '2026-12-30T06:39:00Z',
        },
        {
          machine: 'mini',
          config_name: 'mini',
          is_hub: false,
          reachable: false,
          last_snapshot_status: 'unreachable',
          last_complete_snapshot_at: null,
          last_transport_ok_at: null,
        },
      ],
      projects: [],
      unsorted_workspaces: [],
    });
    app.setMachines([
      { name: 'local', reachable: true, label: 'macbook' },
      { name: 'mini', reachable: true, label: 'mini' },
    ]);
    listLoopsMock.mockResolvedValue(sampleListResponse([socketWorkerLoop]));

    render(Inbox);
    await flush();

    // Prompt 'ship' is suppressed purely from the real backend wire shape; 'abort' stays visible
    expect(
      screen.getAllByTestId('loop-suggested-action').map((a) => a.getAttribute('data-action-id'))
    ).toEqual(['abort']);
    expect(screen.getByTestId('socket-remote-prompt-note')).toBeTruthy();

    // Also verify runtime 501 socket_remote_followup_unsupported learns the machine without disabling Inbox
    cleanup();
    app.resetLoopsState();
    app.fleet = null;
    app.setMachines([]);
    listLoopsMock.mockResolvedValue(sampleListResponse([socketWorkerLoop]));
    confirmLoopMock.mockRejectedValueOnce(
      new ApiError('HTTP 501: socket_remote_followup_unsupported', 501, undefined, {
        error: 'socket_remote_followup_unsupported',
      })
    );

    render(Inbox);
    await flush();

    const shipBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((a) => a.getAttribute('data-action-id') === 'ship')!;
    await fireEvent.click(shipBtn);
    await flush();

    expect(app.loopsUnsupported).toBe(false);
    expect(app.socketOnlyMachines['mini']).toBe(true);
    expect(
      screen.getAllByTestId('loop-suggested-action').map((a) => a.getAttribute('data-action-id'))
    ).toEqual(['abort']);
  });

  it('Final P1.5 probe: cold-mounted Inbox (app.fleet === null) & hub switch populate Fleet/machines, keep remote prompt pending while loading, and suppress socket-only prompt before /confirm', async () => {
    // Start completely cold: app.fleet === null, app.machines === []
    app.fleet = null;
    app.setMachines([]);
    app.settings = { ...app.settings, bridgeUrl: 'http://hub-a.local:17988', token: 'tok-a' };

    const socketLoopA = makeLoop({
      id: 1301,
      task_id: 390,
      machine: 'mini',
      bridge_pane_id: 'mini/w3:p1',
      guard_complete: true,
      suggested_actions: [
        { id: 'ship', label: 'Ship It', type: 'prompt', payload: { text: 'Merge on mini' } },
        { id: 'abort', label: 'Interrupt', type: 'keys', payload: { keys: ['Escape'] } },
      ],
    });

    const deferredFleetA = deferred<FleetResponse>();
    const deferredMachinesA = deferred<{ machines: { name: string; reachable: boolean; label: string }[] }>();

    const realSocketFleetA: FleetResponse = {
      generated_at: '2026-12-30T06:50:00Z',
      hub_machine: 'macbook',
      totals: { working: 0, blocked: 0, queued: 0, open_loops: 1 },
      machines: [
        {
          machine: 'macbook',
          config_name: 'local',
          is_hub: true,
          reachable: true,
          last_snapshot_status: 'complete',
          last_complete_snapshot_at: '2026-12-30T06:49:00Z',
          last_transport_ok_at: '2026-12-30T06:49:00Z',
        },
        {
          machine: 'mini',
          config_name: 'mini',
          is_hub: false,
          reachable: false,
          last_snapshot_status: 'unreachable',
          last_complete_snapshot_at: null,
          last_transport_ok_at: null,
        },
      ],
      projects: [],
      unsorted_workspaces: [],
    };

    const socketLoopB = makeLoop({
      id: 1302,
      task_id: 491,
      machine: 'worker-sock',
      bridge_pane_id: 'worker-sock/w2:p1',
      guard_complete: true,
      suggested_actions: [
        { id: 'ship', label: 'Ship It', type: 'prompt', payload: { text: 'Merge on worker-sock' } },
        { id: 'abort', label: 'Interrupt', type: 'keys', payload: { keys: ['Escape'] } },
      ],
    });

    const realSocketFleetB: FleetResponse = {
      generated_at: '2026-12-30T06:52:00Z',
      hub_machine: 'hub-b',
      totals: { working: 0, blocked: 0, queued: 0, open_loops: 1 },
      machines: [
        {
          machine: 'hub-b',
          config_name: 'local',
          is_hub: true,
          reachable: true,
          last_snapshot_status: 'complete',
          last_complete_snapshot_at: '2026-12-30T06:51:00Z',
          last_transport_ok_at: '2026-12-30T06:51:00Z',
        },
        {
          machine: 'worker-sock',
          config_name: 'worker-sock',
          is_hub: false,
          reachable: false,
          last_snapshot_status: 'unreachable',
          last_complete_snapshot_at: null,
          last_transport_ok_at: null,
        },
      ],
      projects: [],
      unsorted_workspaces: [],
    };

    listLoopsMock.mockImplementation(async (s: { bridgeUrl: string }) => {
      if (s.bridgeUrl === 'http://hub-b.local:17988') return sampleListResponse([socketLoopB]);
      return sampleListResponse([socketLoopA]);
    });
    fleetMock.mockImplementation((s: { bridgeUrl: string }) => {
      if (s.bridgeUrl === 'http://hub-b.local:17988') return Promise.resolve(realSocketFleetB);
      return deferredFleetA.promise;
    });
    machinesMock.mockImplementation((s: { bridgeUrl: string }) => {
      if (s.bridgeUrl === 'http://hub-b.local:17988') {
        return Promise.resolve({
          machines: [
            { name: 'local', reachable: true, label: 'hub-b' },
            { name: 'worker-sock', reachable: true, label: 'worker-sock' },
          ],
        });
      }
      return deferredMachinesA.promise;
    });

    render(Inbox);
    await flush();

    // 1. While Fleet + /machines are still loading, Inbox fetched them and 'ship' is pending & disabled (non-clickable)
    expect(fleetMock).toHaveBeenCalledTimes(1);
    expect(machinesMock).toHaveBeenCalledTimes(1);
    const pendingShipBtn = screen
      .getAllByTestId('loop-suggested-action')
      .find((a) => a.getAttribute('data-action-id') === 'ship') as HTMLButtonElement;
    expect(pendingShipBtn.disabled).toBe(true);
    expect(pendingShipBtn.getAttribute('data-capability-pending')).toBe('true');

    // Attempting to click while pending MUST NOT invoke /confirm
    await fireEvent.click(pendingShipBtn);
    await flush();
    expect(confirmLoopMock).not.toHaveBeenCalled();

    // 2. Resolve real Hub A Fleet + /machines wire responses -> 'ship' is immediately hidden, /confirm still 0!
    deferredFleetA.resolve(realSocketFleetA);
    deferredMachinesA.resolve({
      machines: [
        { name: 'local', reachable: true, label: 'macbook' },
        { name: 'mini', reachable: true, label: 'mini' },
      ],
    });
    await flush();

    expect(
      screen.getAllByTestId('loop-suggested-action').map((a) => a.getAttribute('data-action-id'))
    ).toEqual(['abort']);
    expect(screen.getByTestId('socket-remote-prompt-note')).toBeTruthy();
    expect(confirmLoopMock).not.toHaveBeenCalled();

    // 3. Switch hubs while Inbox is active -> clears caches, re-fetches Hub B Fleet + /machines, suppresses Hub B socket prompt!
    await app.updateSettings({ bridgeUrl: 'http://hub-b.local:17988', token: 'tok-b' });
    await flush();

    expect(app.fleet?.hub_machine).toBe('hub-b');
    expect(
      screen.getAllByTestId('loop-suggested-action').map((a) => a.getAttribute('data-action-id'))
    ).toEqual(['abort']);
    expect(screen.getByTestId('socket-remote-prompt-note').textContent).toContain('worker-sock');
    expect(confirmLoopMock).not.toHaveBeenCalled();
  });
});

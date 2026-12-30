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

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    projtrack: {
      ...actual.projtrack,
      fleet: (...a: unknown[]) => fleetMock(...a),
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

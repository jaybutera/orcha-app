// Unit tests for Phase 3 Open Loops API client, error classifiers,
// Fleet enrichment helpers, triage sorting, and AppStore cross-sync state.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiErrorCode,
  isActionInFlightError,
  isDeliveryUncertainError,
  isLoopStateChangedError,
  isLoopsUnsupportedError,
  isPaneBlockedDialogError,
  projtrack,
} from '../src/lib/api';
import {
  buildFleetPaneFromLoop,
  extractOccupantFromLoop,
  isLoopPromptSupported,
  loopRequiresConfirmation,
  projectOpenLoopStats,
  sortLoopsForTriage,
} from '../src/lib/fleet';
import { DEFAULTS, type Settings } from '../src/lib/settings';
import { app } from '../src/lib/store.svelte';
import type { FleetProject, FleetResponse, LoopListResponse, OpenLoop } from '../src/lib/types';

const settings: Settings = {
  ...DEFAULTS,
  bridgeUrl: 'http://127.0.0.1:17988',
  token: 'test-bearer-token',
};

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
    headline: 'Worktree ready to merge',
    question: 'Merge branch feat/open-loops into master?',
    suggested_actions: [
      {
        id: 'ship',
        label: 'Ship It',
        type: 'prompt',
        payload: { text: 'Merge into master and remove worktree.' },
        confirm: true,
        requires_confirmation: true,
        resolves_loop: true,
      },
    ],
    active_run: null,
    dedup_key: 'task:390:ready_to_ship',
    blocked_episode_id: null,
    snooze_until: null,
    version: 2,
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Phase 3 Open Loops API client (OPEN-LOOPS-SPEC v8)', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls GET /projtrack/loops with exact spec query parameters and pagination cursor', async () => {
    const resPayload: LoopListResponse = {
      loops: [makeLoop()],
      count: 1,
      total_open: 4,
      total_snoozed: 2,
      total_uncertain: 1,
      next_cursor: 'eyJyIjowLCJwIjoxLCJjIjoiMjAyNi0xMi0zMFQwNjowMDowMFoiLCJpZCI6MTJ9',
      generated_at: '2026-12-30T06:15:00Z',
      passive: false,
    };
    fetchSpy.mockResolvedValueOnce(jsonResponse(resPayload));

    const res = await projtrack.loops.list(settings, {
      state: 'active',
      project_id: 3,
      task_id: 390,
      machine: 'macbook',
      telegram_thread_id: 99,
      cursor: 'abc_cursor',
      limit: 25,
    });

    expect(res.total_open).toBe(4);
    expect(res.next_cursor).toBe(resPayload.next_cursor);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/projtrack/loops');
    expect(parsed.searchParams.get('state')).toBe('active');
    expect(parsed.searchParams.get('project_id')).toBe('3');
    expect(parsed.searchParams.get('task_id')).toBe('390');
    expect(parsed.searchParams.get('machine')).toBe('macbook');
    expect(parsed.searchParams.get('telegram_thread_id')).toBe('99');
    expect(parsed.searchParams.get('cursor')).toBe('abc_cursor');
    expect(parsed.searchParams.get('limit')).toBe('25');
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer test-bearer-token'
    );
  });

  it('supports get, create, patch, snooze, unsnooze, resolve, dismiss, reopen with expected_version and client_op_id', async () => {
    const loop = makeLoop();
    fetchSpy
      .mockResolvedValueOnce(jsonResponse(loop))
      .mockResolvedValueOnce(jsonResponse({ deduplicated: false, loop }, 201))
      .mockResolvedValueOnce(jsonResponse({ ok: true, loop: { ...loop, version: 3 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, loop: { ...loop, state: 'snoozed', version: 4 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, loop: { ...loop, state: 'open', version: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, loop: { ...loop, state: 'resolved', version: 6 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, loop: { ...loop, state: 'dismissed', version: 7 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, loop: { ...loop, state: 'open', version: 8 } }));

    await projtrack.loops.get(settings, 12);
    await projtrack.loops.create(settings, {
      project_id: 3,
      kind: 'ready_to_ship',
      headline: 'Worktree ready',
      question: 'Merge now?',
      client_op_id: 'op_create_1',
    });
    await projtrack.loops.patch(settings, 12, {
      expected_version: 2,
      headline: 'Updated headline',
      client_op_id: 'op_patch_1',
    });
    await projtrack.loops.snooze(settings, 12, {
      expected_version: 3,
      minutes: 240,
      client_op_id: 'op_snooze_1',
    });
    await projtrack.loops.unsnooze(settings, 12, {
      expected_version: 4,
      client_op_id: 'op_unsnooze_1',
    });
    await projtrack.loops.resolve(settings, 12, {
      expected_version: 5,
      note: 'Merged',
      client_op_id: 'op_resolve_1',
    });
    await projtrack.loops.dismiss(settings, 12, {
      expected_version: 6,
      client_op_id: 'op_dismiss_1',
    });
    await projtrack.loops.reopen(settings, 12, {
      expected_version: 7,
      client_op_id: 'op_reopen_1',
    });

    const calls = fetchSpy.mock.calls.map(([u, i]) => ({
      path: new URL(u as string).pathname,
      method: (i as RequestInit)?.method ?? 'GET',
      body: (i as RequestInit)?.body ? JSON.parse(String((i as RequestInit).body)) : null,
    }));

    expect(calls[0]).toEqual({ path: '/projtrack/loops/12', method: 'GET', body: null });
    expect(calls[1]).toMatchObject({
      path: '/projtrack/loops',
      method: 'POST',
      body: { project_id: 3, kind: 'ready_to_ship', client_op_id: 'op_create_1' },
    });
    expect(calls[2]).toEqual({
      path: '/projtrack/loops/12',
      method: 'PATCH',
      body: { expected_version: 2, headline: 'Updated headline', client_op_id: 'op_patch_1' },
    });
    expect(calls[3]).toEqual({
      path: '/projtrack/loops/12/snooze',
      method: 'POST',
      body: { expected_version: 3, minutes: 240, client_op_id: 'op_snooze_1' },
    });
    // Spec §4.3: unsnooze routes to POST /projtrack/loops/:id/reopen
    expect(calls[4]).toEqual({
      path: '/projtrack/loops/12/reopen',
      method: 'POST',
      body: { expected_version: 4, client_op_id: 'op_unsnooze_1' },
    });
    expect(calls[5]).toEqual({
      path: '/projtrack/loops/12/resolve',
      method: 'POST',
      body: { expected_version: 5, note: 'Merged', client_op_id: 'op_resolve_1' },
    });
    expect(calls[6]).toEqual({
      path: '/projtrack/loops/12/dismiss',
      method: 'POST',
      body: { expected_version: 6, client_op_id: 'op_dismiss_1' },
    });
    expect(calls[7]).toEqual({
      path: '/projtrack/loops/12/reopen',
      method: 'POST',
      body: { expected_version: 7, client_op_id: 'op_reopen_1' },
    });
  });

  it('implements exact 2-step confirm -> action execute, revokeConfirm, and reconcile contracts', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        jsonResponse({
          token: 'tok_abc1',
          loop_id: 12,
          loop_version: 2,
          action_id: 'ship',
          expires_at: '2026-12-30T06:02:00Z',
        })
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, revoked: 1 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, loop: makeLoop({ state: 'resolved', version: 4 }) }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, loop: makeLoop({ version: 5, active_run: null }) }));

    const conf = await projtrack.loops.confirm(settings, 12, {
      expected_version: 2,
      action_id: 'ship',
    });
    expect(conf.token).toBe('tok_abc1');

    await projtrack.loops.revokeConfirm(settings, 12, { token: 'tok_abc1', action_id: 'ship' });

    await projtrack.loops.execute(settings, 12, {
      expected_version: 2,
      action_id: 'ship',
      confirmation_token: 'tok_abc1',
      client_op_id: 'op_exec_1',
    });

    await projtrack.loops.reconcile(settings, 12, {
      expected_version: 3,
      run_id: 88,
      outcome: 'retry_ready',
      client_op_id: 'op_rec_1',
    });

    const calls = fetchSpy.mock.calls.map(([u, i]) => ({
      path: new URL(u as string).pathname,
      method: (i as RequestInit)?.method,
      body: JSON.parse(String((i as RequestInit).body)),
    }));

    expect(calls[0]).toEqual({
      path: '/projtrack/loops/12/confirm',
      method: 'POST',
      body: { actor: 'app', expected_version: 2, action_id: 'ship' },
    });
    expect(calls[1]).toEqual({
      path: '/projtrack/loops/12/confirm/revoke',
      method: 'POST',
      body: { actor: 'app', token: 'tok_abc1', action_id: 'ship' },
    });
    // Spec §4.1: app-api.mjs intercepts POST /projtrack/loops/:id/action and assigns actor='app' server-side
    expect(calls[2]).toEqual({
      path: '/projtrack/loops/12/action',
      method: 'POST',
      body: {
        expected_version: 2,
        client_op_id: 'op_exec_1',
        action_id: 'ship',
        confirmation_token: 'tok_abc1',
      },
    });
    expect(calls[2].body).not.toHaveProperty('actor');
    expect(calls[2].body).not.toHaveProperty('resolves_loop');
    expect(calls[3]).toEqual({
      path: '/projtrack/loops/12/reconcile',
      method: 'POST',
      body: {
        expected_version: 3,
        run_id: 88,
        outcome: 'retry_ready',
        client_op_id: 'op_rec_1',
      },
    });
  });

  it('classifies backward-compat 404/501 vs loop-specific errors accurately', () => {
    expect(isLoopsUnsupportedError(new ApiError('HTTP 404', 404))).toBe(true);
    expect(isLoopsUnsupportedError(new ApiError('HTTP 501', 501))).toBe(true);
    // Must NOT treat 503 outage, network failure, or loop-specific 404/501 as unsupported backend
    expect(isLoopsUnsupportedError(new ApiError('HTTP 503: ledger_busy', 503, undefined, { error: 'ledger_busy' }))).toBe(false);
    expect(isLoopsUnsupportedError(new ApiError('Network error', 0))).toBe(false);
    expect(isLoopsUnsupportedError(new ApiError('HTTP 404: pane_gone', 404, 'pane_gone'))).toBe(false);
    expect(
      isLoopsUnsupportedError(
        new ApiError('HTTP 501: socket_remote_followup_unsupported', 501, undefined, {
          error: 'socket_remote_followup_unsupported',
        })
      )
    ).toBe(false);

    const stateErr = new ApiError('HTTP 409: loop_state_changed', 409, undefined, {
      error: 'loop_state_changed',
    });
    expect(apiErrorCode(stateErr)).toBe('loop_state_changed');
    expect(isLoopStateChangedError(stateErr)).toBe(true);

    const uncertain409 = new ApiError('HTTP 409: delivery_uncertain', 409, undefined, {
      error: 'delivery_uncertain',
    });
    const uncertain504 = new ApiError('HTTP 504: timeout', 504, undefined, {
      delivery_uncertain: true,
    });
    expect(isDeliveryUncertainError(uncertain409)).toBe(true);
    expect(isDeliveryUncertainError(uncertain504)).toBe(true);

    const inflight = new ApiError('HTTP 409: action_in_flight', 409, undefined, {
      error: 'action_in_flight',
    });
    expect(isActionInFlightError(inflight)).toBe(true);

    const blockedDialog = new ApiError('HTTP 409', 409, 'pane_blocked_dialog_unverified', {
      error: 'pane_blocked_dialog_unverified',
      code: 'pane_blocked_dialog_unverified',
    });
    expect(isPaneBlockedDialogError(blockedDialog)).toBe(true);
  });
});

describe('Phase 3 Fleet Open Loop enrichment, triage sorting & AppStore sync', () => {
  beforeEach(() => {
    app.resetLoopsState();
    app.fleet = null;
    app.fleetLegacyFallback = false;
    app.tab = 'fleet';
    app.stack = [{ screen: 'fleet' }];
    app.setPanes([]);
  });

  it('sorts loops deterministically by effective_rank, priority P0->P3, FIFO created_at, then id', () => {
    const p2Old = makeLoop({ id: 5, priority: 2, created_at: '2026-12-29T01:00:00Z' });
    const p0New = makeLoop({ id: 9, priority: 0, kind: 'blocked_prompt', created_at: '2026-12-30T05:00:00Z' });
    const p1Early = makeLoop({ id: 2, priority: 1, created_at: '2026-12-30T02:00:00Z' });
    const p1Late = makeLoop({ id: 1, priority: 1, created_at: '2026-12-30T04:00:00Z' });
    const snoozedP0 = makeLoop({
      id: 3,
      priority: 0,
      state: 'snoozed',
      effective_state: 'snoozed',
      snooze_until: '2026-12-30T10:00:00Z',
    });

    const sorted = sortLoopsForTriage([p2Old, snoozedP0, p1Late, p0New, p1Early]);
    expect(sorted.map((l) => l.id)).toEqual([9, 2, 1, 5, 3]);
  });

  it('enforces unconditional confirmation for prompt and keys actions', () => {
    expect(
      loopRequiresConfirmation({
        id: 'p',
        label: 'Send',
        type: 'prompt',
        payload: { text: 'yes' },
        confirm: false,
      })
    ).toBe(true);
    expect(
      loopRequiresConfirmation({
        id: 'k',
        label: 'Cancel',
        type: 'keys',
        payload: { keys: ['Escape'] },
      })
    ).toBe(true);
    expect(
      loopRequiresConfirmation({
        id: 'r',
        label: 'Resolve',
        type: 'resolve',
        payload: {},
      })
    ).toBe(false);
    expect(
      loopRequiresConfirmation({
        id: 'r2',
        label: 'Resolve with confirm',
        type: 'resolve',
        payload: {},
        requires_confirmation: true,
      })
    ).toBe(true);
  });

  it('computes projectOpenLoopStats from spec v8 counts/open_loops and flat enrichment aliases', () => {
    const p0Loop = makeLoop({ id: 101, project_id: 3, priority: 0, kind: 'blocked_prompt' });
    const p1Loop = makeLoop({ id: 102, project_id: 3, priority: 1 });

    const specProject: FleetProject = {
      id: 3,
      name: 'Herdr reliability',
      status: 'active',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-30T00:00:00Z',
      panes: [],
      counts: { open_loops: 3, snoozed_loops: 1 },
      open_loops: [p1Loop, p0Loop],
    };

    const stats = projectOpenLoopStats(specProject);
    expect(stats.openCount).toBe(3);
    expect(stats.snoozedCount).toBe(1);
    expect(stats.p0Count).toBe(1);
    expect(stats.topLoops[0].id).toBe(101);

    const flatProject: FleetProject = {
      id: 4,
      name: 'orcha-app',
      status: 'active',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-30T00:00:00Z',
      panes: [],
      open_loops_count: 2,
      open_loops_p0_count: 1,
      open_loops_top: [makeLoop({ id: 201, project_id: 4, priority: 0 })],
    };

    const flatStats = projectOpenLoopStats(flatProject);
    expect(flatStats.openCount).toBe(2);
    expect(flatStats.p0Count).toBe(1);
    expect(flatStats.topLoops[0].id).toBe(201);
  });

  it('builds display/guard FleetPane metadata from an OpenLoop WITHOUT fabricating a live task binding (P0.2)', () => {
    const loop = makeLoop();
    const pane = buildFleetPaneFromLoop(loop);
    expect(pane).toBeDefined();
    expect(pane?.bridge_pane_id).toBe('macbook/w3:pX');
    expect(pane?.terminal_id).toBe('term_abc123');
    expect(pane?.agent_session_id).toBe('6265bd79-session');
    expect(pane?.occupancy_seq).toBe(1);
    expect(pane?.guard).toEqual(loop.guard);
    // Historical loop metadata MUST NOT fabricate a live task binding
    expect(pane?.task).toBeUndefined();

    const occ = extractOccupantFromLoop(loop);
    expect(occ).toEqual({
      terminal_id: 'term_abc123',
      provider: 'claude',
      agent_session_id: '6265bd79-session',
      occupancy_seq: 1,
      has_agent: true,
      source: 'loop',
    });
  });

  it('suppresses linked-task prompts on socket-only remote machines while allowing local/http/unlinked loops (P1.5)', () => {
    const socketRemoteTask = makeLoop({
      task_id: 390,
      machine: 'mini',
      machine_transport: 'socket',
    });
    expect(isLoopPromptSupported(socketRemoteTask).supported).toBe(false);

    const fleetWithSocketMachine: FleetResponse = {
      generated_at: '2026-12-30T06:00:00Z',
      hub_machine: 'macbook',
      totals: { working: 0, blocked: 0, queued: 0 },
      machines: [
        { machine: 'macbook', is_hub: true, transport: 'local', reachable: true },
        { machine: 'mini', is_hub: false, transport: 'socket', reachable: true },
        { machine: 'desktop', is_hub: false, transport: 'http', reachable: true },
      ],
      projects: [],
      unsorted_workspaces: [],
    };
    const inferredSocketTask = makeLoop({ task_id: 390, machine: 'mini' });
    expect(
      isLoopPromptSupported(inferredSocketTask, { fleet: fleetWithSocketMachine }).supported
    ).toBe(false);

    // Pane-only (no task_id) on socket remote and HTTP remote task remain supported
    const socketPaneOnly = makeLoop({ task_id: null, machine: 'mini' });
    expect(isLoopPromptSupported(socketPaneOnly, { fleet: fleetWithSocketMachine }).supported).toBe(
      true
    );
    const httpRemoteTask = makeLoop({ task_id: 390, machine: 'desktop' });
    expect(isLoopPromptSupported(httpRemoteTask, { fleet: fleetWithSocketMachine }).supported).toBe(
      true
    );

    // Real current backend wire shape (loops.py + fleet.py + app-api.mjs without extension fields):
    // socket-only worker is reachable via /machines while HTTP /topology sync is unreachable with null timestamps
    const realWireFleet: FleetResponse = {
      generated_at: '2026-12-30T06:00:00Z',
      hub_machine: 'macbook',
      totals: { working: 0, blocked: 0, queued: 0 },
      machines: [
        {
          machine: 'macbook',
          config_name: 'local',
          is_hub: true,
          reachable: true,
          last_snapshot_status: 'complete',
          last_complete_snapshot_at: '2026-12-30T05:59:00Z',
          last_transport_ok_at: '2026-12-30T05:59:00Z',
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
        {
          machine: 'desktop',
          config_name: 'desktop',
          is_hub: false,
          reachable: false,
          last_snapshot_status: 'unreachable',
          last_complete_snapshot_at: '2026-12-30T04:00:00Z',
          last_transport_ok_at: '2026-12-30T04:00:00Z',
        },
      ],
      projects: [],
      unsorted_workspaces: [],
    };
    const bridgeMachines = [
      { name: 'local', reachable: true, label: 'macbook' },
      { name: 'mini', reachable: true, label: 'mini' },
      { name: 'desktop', reachable: false, label: 'desktop' },
    ];
    const plainRemoteTask = makeLoop({ task_id: 390, machine: 'mini' });
    expect(
      isLoopPromptSupported(plainRemoteTask, { fleet: realWireFleet, machines: bridgeMachines })
        .supported
    ).toBe(false);

    // A sleeping HTTP remote machine (with prior HTTP snapshot timestamps & bridge unreachable) is NOT flagged socket-only
    const sleepingHttpTask = makeLoop({ task_id: 391, machine: 'desktop' });
    expect(
      isLoopPromptSupported(sleepingHttpTask, { fleet: realWireFleet, machines: bridgeMachines })
        .supported
    ).toBe(true);

    // Runtime-learned socketOnlyMachines suppresses prompts immediately
    expect(
      isLoopPromptSupported(plainRemoteTask, { socketOnlyMachines: { mini: true } }).supported
    ).toBe(false);

    // While capability metadata is loading and loop has no authoritative capability, prompt is pending
    expect(
      isLoopPromptSupported(plainRemoteTask, { fleet: null, machines: [], capabilityLoading: true })
    ).toMatchObject({ supported: true, pending: true });

    // Authoritative loop-level capabilities.prompt resolves immediately even while capabilityLoading is true
    expect(
      isLoopPromptSupported(
        makeLoop({ task_id: 390, machine: 'mini', capabilities: { prompt: false } }),
        { fleet: null, machines: [], capabilityLoading: true }
      )
    ).toMatchObject({ supported: false });
    expect(
      isLoopPromptSupported(
        makeLoop({ task_id: 390, machine: 'mini', capabilities: { prompt: true } }),
        { fleet: null, machines: [], capabilityLoading: true }
      )
    ).toEqual({ supported: true });
  });

  it('drops stale background snapshots after a newer mutation or hub switch (P1.1 & P2.1)', async () => {
    const p0 = makeLoop({ id: 10, priority: 0, kind: 'blocked_prompt' });
    const p1 = makeLoop({ id: 11, priority: 1 });
    app.setOpenLoopsSnapshot({
      loops: [p0, p1],
      count: 2,
      total_open: 2,
      total_snoozed: 1,
      total_uncertain: 0,
      next_cursor: null,
      generated_at: '2026-12-30T06:05:00Z',
      passive: false,
    });

    // Background poll starts BEFORE a local resolve mutation lands
    const staleSnapToken = app.beginLoopsSnapshot();
    app.applyLoopMutation(
      { ...p0, state: 'resolved', effective_state: 'resolved', resolved_at: '2026-12-30T06:06:00Z', version: 3 },
      { prevStateHint: 'open' }
    );
    expect(app.openLoopsBadgeCount).toBe(1);

    // Late background snapshot carrying the older 2-open state MUST be rejected
    const applied = app.setOpenLoopsSnapshot(
      {
        loops: [p0, p1],
        count: 2,
        total_open: 2,
        total_snoozed: 1,
        total_uncertain: 0,
        next_cursor: null,
        generated_at: '2026-12-30T06:05:05Z',
        passive: false,
      },
      { expectedEpoch: staleSnapToken.epoch, expectedConnGen: staleSnapToken.connGen }
    );
    expect(applied).toBe(false);
    expect(app.openLoopsBadgeCount).toBe(1);
    expect(app.openLoops.map((l) => l.id)).toEqual([11]);

    // Unsnoozing a loop absent from the partial open-only cache uses prevStateHint accurately
    const snoozed = makeLoop({ id: 55, state: 'open', effective_state: 'open', snooze_until: null });
    app.applyLoopMutation(snoozed, { prevStateHint: 'snoozed' });
    expect(app.openLoopsTotal).toBe(2);
    expect(app.snoozedLoopsTotal).toBe(0);

    // Switching hub URL bumps connectionGeneration and resets all hub-scoped caches
    const prevConnGen = app.connectionGeneration;
    app.loopsUnsupported = true;
    await app.updateSettings({ bridgeUrl: 'http://hub-b.local:17988' });
    expect(app.connectionGeneration).toBe(prevConnGen + 1);
    expect(app.loopsUnsupported).toBe(false);
    expect(app.openLoops).toEqual([]);
    expect(app.openLoopsTotal).toBe(0);
  });

  it('syncs open loops, P0 badge, needsAttention, live mutations, and guarded jumps in AppStore', () => {
    const fleet: FleetResponse = {
      generated_at: '2026-12-30T06:00:00Z',
      totals: { working: 0, blocked: 0, queued: 0, open_loops: 2, snoozed_loops: 1, uncertain_loops: 0 },
      machines: [],
      projects: [
        {
          id: 3,
          name: 'Herdr reliability',
          status: 'active',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-30T06:00:00Z',
          panes: [],
          counts: { open_loops: 2, snoozed_loops: 1 },
          open_loops: [makeLoop({ id: 10, priority: 0, kind: 'blocked_prompt' })],
        },
      ],
      unsorted_workspaces: [],
    };

    app.setFleet(fleet);
    expect(app.openLoopsBadgeCount).toBe(2);
    expect(app.openLoopsP0Count).toBe(1);
    expect(app.needsAttention).toBe(true);

    const p0 = makeLoop({ id: 10, priority: 0, kind: 'blocked_prompt' });
    const p1 = makeLoop({ id: 11, priority: 1, task_id: null, bridge_pane_id: 'macbook/w4:p2' });
    app.setOpenLoopsSnapshot({
      loops: [p1, p0],
      count: 2,
      total_open: 2,
      total_snoozed: 1,
      total_uncertain: 0,
      next_cursor: null,
      generated_at: '2026-12-30T06:05:00Z',
      passive: false,
    });
    expect(app.openLoops.map((l) => l.id)).toEqual([10, 11]);
    expect(app.openLoopsP0Count).toBe(1);

    // Resolving P0 updates badge count, clears P0 count, and bumps cross-sync revision
    const prevRev = app.loopsSyncRevision;
    app.applyLoopMutation({
      ...p0,
      state: 'resolved',
      effective_state: 'resolved',
      resolved_at: '2026-12-30T06:06:00Z',
      version: p0.version + 1,
    });
    expect(app.openLoopsBadgeCount).toBe(1);
    expect(app.openLoopsP0Count).toBe(0);
    expect(app.loopsSyncRevision).toBe(prevRev + 1);

    // openInbox pre-filters project and switches tab; handleBack returns to fleet
    app.openInbox(3);
    expect(app.tab).toBe('inbox');
    expect(app.inboxProjectFilter).toBe(3);
    expect(app.handleBack()).toBe(true);
    expect(app.tab).toBe('fleet');

    // 1-tap guarded jump to task-linked loop preserves expectedPaneId & expectedOccupant
    app.openLoopTarget(p0);
    expect(app.tab).toBe('fleet');
    expect(app.route).toMatchObject({
      screen: 'task',
      taskId: 390,
      projectId: 3,
      expectedPaneId: 'macbook/w3:pX',
      expectedOccupant: expect.objectContaining({
        terminal_id: 'term_abc123',
        agent_session_id: '6265bd79-session',
        occupancy_seq: 1,
      }),
    });

    // 1-tap guarded jump to pane-only loop preserves expectedOccupant
    app.openLoopTarget(p1);
    expect(app.route).toMatchObject({
      screen: 'session',
      paneId: 'macbook/w4:p2',
      expectedOccupant: expect.objectContaining({
        terminal_id: 'term_abc123',
      }),
    });
  });
});

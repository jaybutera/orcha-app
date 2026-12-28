// Component tests for Phase 2B Guarded Pane I/O, offline composer lock,
// combined Task + Live Pane view, and Astra Audit v1 B1-B4 regression suite.

import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetPane, FleetResponse, Pane, SyncPaneResponse } from '../src/lib/types';

const readMock = vi.fn();
const paneMock = vi.fn();
const panesMock = vi.fn();
const sendMock = vi.fn();
const keysMock = vi.fn();
const textMock = vi.fn();
const taskMock = vi.fn();
const fleetMock = vi.fn();
const syncPaneMock = vi.fn();
const addNoteMock = vi.fn();

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    bridge: {
      ...actual.bridge,
      read: (...a: unknown[]) => readMock(...a),
      pane: (...a: unknown[]) => paneMock(...a),
      panes: (...a: unknown[]) => panesMock(...a),
      send: (...a: unknown[]) => sendMock(...a),
      keys: (...a: unknown[]) => keysMock(...a),
      text: (...a: unknown[]) => textMock(...a),
    },
    projtrack: {
      ...actual.projtrack,
      task: (...a: unknown[]) => taskMock(...a),
      fleet: (...a: unknown[]) => fleetMock(...a),
      syncPane: (...a: unknown[]) => syncPaneMock(...a),
      addNote: (...a: unknown[]) => addNoteMock(...a),
      setTaskStatus: vi.fn(),
    },
  };
});

const { ApiError } = await import('../src/lib/api');
const { default: TaskDetail } = await import('../src/screens/TaskDetail.svelte');
const { app } = await import('../src/lib/store.svelte');

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const LIVE_FLEET_PANE: FleetPane = {
  machine: 'macbook',
  terminal_id: 'term_claude_1',
  pane_id: 'w2:p1',
  bridge_pane_id: 'w2:p1',
  occupancy_seq: 2,
  provider: 'claude',
  has_agent: true,
  agent_status: 'idle',
  agent_session_id: 'sess-aaa',
  workspace_id: 'w2',
  workspace_label: 'Kristen & Trading',
  tab_id: 't1',
  tab_label: 'Alert audit',
  cwd: '/Users/devesh/development/ict-scanner',
  git_branch: 'fix/alerts',
  state: 'live',
};

const OFFLINE_FLEET_PANE: FleetPane = {
  ...LIVE_FLEET_PANE,
  machine: 'desktop',
  terminal_id: 'term_win_1',
  pane_id: 'w5:p1',
  bridge_pane_id: 'desktop/w5:p1',
  provider: 'codex',
  state: 'offline',
};

function fleetWith(panes: FleetPane[], extra: Partial<FleetResponse> = {}): FleetResponse {
  return {
    generated_at: '2026-12-27T14:50:00Z',
    hub_machine: 'macbook',
    passive: false,
    totals: { working: 0, blocked: 0, queued: 0 },
    machines: [
      { machine: 'macbook', config_name: 'local', is_hub: true, reachable: true },
      { machine: 'desktop', config_name: 'desktop', reachable: true },
    ],
    projects: [
      {
        id: 1,
        name: 'ict-scanner',
        status: 'active',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-27T14:00:00Z',
        panes,
        task_counts: { queued: 0, running: 1, done: 0, failed: 0, abandoned: 0 },
      },
    ],
    unsorted_workspaces: [],
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  readMock.mockResolvedValue({
    pane_id: 'w2:p1',
    machine: 'macbook',
    agent_status: 'idle',
    read_at: '2026-12-27T13:00:00Z',
    text: '● Ready for next instruction.',
  });
  paneMock.mockResolvedValue({
    pane_id: 'w2:p1',
    machine: 'macbook',
    workspace_id: 'w2',
    label: 'Alert audit',
    cwd: '/Users/devesh/development/ict-scanner',
    agent_status: 'idle',
    terminal_id: 'term_codex_9',
    provider: 'codex',
    has_agent: true,
    agent_session_id: 'sess-bbb',
    occupancy_seq: 3,
  });
  panesMock.mockResolvedValue({ panes: [] });
  sendMock.mockResolvedValue(undefined);
  keysMock.mockResolvedValue(undefined);
  textMock.mockResolvedValue(undefined);
  fleetMock.mockResolvedValue(fleetWith([]));
  syncPaneMock.mockResolvedValue({ found: false, pane: null } satisfies SyncPaneResponse);
  taskMock.mockResolvedValue({
    id: 55,
    project_id: 1,
    title: 'Scanner audit task',
    status: 'running',
    session_ref: 'w2:p1',
    result_summary: '',
    created_at: '2026-12-27T10:00:00Z',
    updated_at: '2026-12-27T12:00:00Z',
    events: [{ id: 1, task_id: 55, note: 'Started audit', created_at: '2026-12-27T10:01:00Z' }],
  });
  addNoteMock.mockResolvedValue({});

  app.fleet = null;
  app.fleetLegacyFallback = false;
  app.setPanes([]);
  app.panesKnown = true;
  app.setMachines([{ name: 'local', reachable: true, label: 'macbook' }], null);
  app.toast = null;
});

afterEach(cleanup);

describe('Phase 2B Guarded Pane I/O (409 occupant_changed)', () => {
  it('passes expected_terminal_id/provider/occupancy_seq preconditions and handles HTTP 409 without retrying, then refreshes cleanly in 1 tap', async () => {
    sendMock.mockRejectedValueOnce(
      new ApiError('HTTP 409: occupant_changed', 409, 'occupant_changed', {
        error: 'occupant_changed',
        code: 'occupant_changed',
        reason: 'provider changed (claude -> shell)',
      })
    );

    render(TaskDetail, {
      props: {
        paneId: 'w2:p1',
        paneMeta: LIVE_FLEET_PANE,
        onBack: vi.fn(),
      },
    });
    await flush();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    await fireEvent.input(textarea, { target: { value: 'Deploy now' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    // Sent once with exact preconditions — NEVER retried on 409!
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(app.settings, 'w2:p1', 'Deploy now', false, {
      expected_terminal_id: 'term_claude_1',
      expected_provider: 'claude',
      expected_agent_session_id: 'sess-aaa',
      expected_occupancy_seq: 2,
    });

    // Clear inline alert banner with reason + 1-tap Refresh button.
    const banner = screen.getByTestId('occupant-conflict-banner');
    expect(banner.textContent).toContain('Pane occupant changed');
    expect(banner.textContent).toContain('provider changed (claude -> shell)');

    // Composer is locked while conflict is unresolved.
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);

    // 1-tap Refresh fetches fresh consistent occupant metadata & clears the alert + stale draft.
    syncPaneMock.mockResolvedValueOnce({
      found: true,
      pane: {
        machine: 'macbook',
        terminal_id: 'term_codex_9',
        pane_id: 'w2:p1',
        provider: 'codex',
        has_agent: true,
        agent_status: 'idle',
        agent_session_id: 'sess-bbb',
        occupancy_seq: 3,
        state: 'live',
        workspace_id: 'w2',
      },
    });
    readMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      machine: 'macbook',
      agent_status: 'idle',
      read_at: '2026-12-27T13:01:00Z',
      text: '● Codex ready',
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh pane' }));
    await flush();

    expect(screen.queryByTestId('occupant-conflict-banner')).toBeNull();
    const refreshedBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(refreshedBox.disabled).toBe(false);
    // Draft written for old Claude occupant is cleared on occupant acceptance!
    expect(refreshedBox.value).toBe('');

    // Next send uses ONLY the newly refreshed occupant preconditions (zero leaked sess-aaa!).
    await fireEvent.input(refreshedBox, { target: { value: 'run checks' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock).toHaveBeenLastCalledWith(app.settings, 'w2:p1', 'run checks', false, {
      expected_terminal_id: 'term_codex_9',
      expected_provider: 'codex',
      expected_agent_session_id: 'sess-bbb',
      expected_occupancy_seq: 3,
    });
  });

  it('locks composer and quick keys on a cached offline pane without spamming live reads', async () => {
    render(TaskDetail, {
      props: {
        paneId: 'desktop/w5:p1',
        paneMeta: OFFLINE_FLEET_PANE,
        onBack: vi.fn(),
      },
    });
    await flush();

    expect(readMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('offline-pane-banner').textContent).toContain(
      'Windows is offline — reconnect to send'
    );
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect(textarea.placeholder).toContain('Windows is offline');
  });

  it('shows Events tab and placement mismatch note when a live pane is linked to a task', async () => {
    const linkedPane: FleetPane = {
      ...LIVE_FLEET_PANE,
      task: {
        id: 55,
        title: 'Scanner audit task',
        status: 'running',
        owns_project_id: 9,
        placement_mismatch: true,
      },
    };

    render(TaskDetail, {
      props: {
        paneId: 'w2:p1',
        paneMeta: linkedPane,
        onBack: vi.fn(),
      },
    });
    await flush();

    expect(screen.getByTestId('placement-mismatch-note')).toBeTruthy();
    const eventsTab = screen.getByRole('button', { name: 'Events' });
    await fireEvent.click(eventsTab);
    await flush();

    expect(screen.getByText('Started audit')).toBeTruthy();
  });
});

describe('Astra Audit v1 B1-B4 Regression Tests', () => {
  it('B1: pins occupant identity to the conversation/draft and locks immediately if a poll swaps the occupant at the same pane address', async () => {
    const original: FleetPane = {
      ...LIVE_FLEET_PANE,
      terminal_id: 'term_A',
      agent_session_id: 'sess_A',
      occupancy_seq: 1,
    };
    app.setFleet(fleetWith([original]));
    app.setPanes([
      {
        pane_id: 'w2:p1',
        machine: 'local',
        workspace_id: 'w2',
        label: 'Alert audit',
        cwd: '/Users/devesh/development/ict-scanner',
        agent_status: 'idle',
        terminal_id: 'term_A',
        provider: 'claude',
        has_agent: true,
        session_id: 'sess_A',
      },
    ]);

    render(TaskDetail, {
      props: {
        paneId: 'w2:p1',
        paneMeta: original,
        onBack: vi.fn(),
      },
    });
    await flush();

    // User types a draft intended for terminal A.
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    await fireEvent.input(textarea, { target: { value: 'Secret prompt for A' } });
    expect(textarea.value).toBe('Secret prompt for A');

    // Background poll replaces the pane at w2:p1 with terminal B (also occupancy_seq: 1!).
    app.setPanes([
      {
        pane_id: 'w2:p1',
        machine: 'local',
        workspace_id: 'w2',
        label: 'Replacement',
        cwd: '/tmp',
        agent_status: 'idle',
        terminal_id: 'term_B',
        provider: 'claude',
        has_agent: true,
        session_id: 'sess_B',
        occupancy_seq: 1,
      },
    ]);
    await flush();

    // Composer MUST lock immediately and NEVER send A's draft to B!
    const banner = screen.getByTestId('occupant-conflict-banner');
    expect(banner.textContent).toContain('term_A -> term_B');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);

    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();
    expect(sendMock).not.toHaveBeenCalled();

    // Explicitly accepting the new occupant clears A's draft so it cannot leak into B.
    paneMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      machine: 'local',
      workspace_id: 'w2',
      label: 'Replacement',
      cwd: '/tmp',
      agent_status: 'idle',
      terminal_id: 'term_B',
      provider: 'claude',
      has_agent: true,
      session_id: 'sess_B',
    });
    panesMock.mockResolvedValueOnce({ panes: app.panes });
    fleetMock.mockResolvedValueOnce(
      fleetWith([
        {
          ...original,
          terminal_id: 'term_B',
          agent_session_id: 'sess_B',
          occupancy_seq: 1,
        },
      ])
    );
    readMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      machine: 'macbook',
      agent_status: 'idle',
      read_at: '2026-12-27T14:52:00Z',
      text: '● Hello from B',
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Refresh pane' }));
    await flush();

    expect(screen.queryByTestId('occupant-conflict-banner')).toBeNull();
    const boxAfter = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(boxAfter.disabled).toBe(false);
    expect(boxAfter.value).toBe('');
  });

  it('B2: opens unlinked running tasks (no_verified_live_pane) in read-only history mode with zero writable composer even when an unrelated pane occupies the recycled session_ref', async () => {
    const unrelatedPane: FleetPane = {
      ...LIVE_FLEET_PANE,
      terminal_id: 'term_unrelated',
      pane_id: 'w2:p1',
      bridge_pane_id: 'w2:p1',
      task: null,
    };
    app.setFleet(
      fleetWith([unrelatedPane], {
        unlinked_running_tasks: [
          {
            id: 55,
            project_id: 1,
            title: 'Scanner audit task',
            status: 'running',
            session_ref: 'w2:p1',
            result_summary: '',
            created_at: '2026-12-27T10:00:00Z',
            updated_at: '2026-12-27T12:00:00Z',
            reason: 'no_verified_live_pane',
          },
        ],
      })
    );
    app.setPanes([
      {
        pane_id: 'w2:p1',
        machine: 'local',
        workspace_id: 'w2',
        label: 'Unrelated active chat',
        cwd: '/Users/devesh/other',
        agent_status: 'working',
        terminal_id: 'term_unrelated',
        provider: 'claude',
        has_agent: true,
      },
    ]);

    render(TaskDetail, {
      props: {
        taskId: 55,
        onBack: vi.fn(),
      },
    });
    await flush();

    // Must NOT read or attach to the unrelated live pane!
    expect(readMock).not.toHaveBeenCalled();
    expect(paneMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('unlinked-task-banner').textContent).toContain(
      'No verified live pane'
    );
    // Zero writable composer & zero "Open session" escape hatch.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();
    // Ledger history remains readable.
    expect(screen.getByText('Started audit')).toBeTruthy();
  });

  it('B3: keeps composer locked when conflict refresh fails (all fetches fail, read fails, or identity sources disagree)', async () => {
    sendMock.mockRejectedValueOnce(
      new ApiError('HTTP 409: occupant_changed', 409, 'occupant_changed', {
        error: 'occupant_changed',
        code: 'occupant_changed',
        reason: 'terminal_id changed',
      })
    );

    render(TaskDetail, {
      props: {
        paneId: 'w2:p1',
        paneMeta: LIVE_FLEET_PANE,
        onBack: vi.fn(),
      },
    });
    await flush();

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    await fireEvent.input(textarea, { target: { value: 'Hello' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    expect(screen.getByTestId('occupant-conflict-banner')).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);

    // Scenario 1: ALL refresh endpoints fail!
    paneMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    panesMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    syncPaneMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    fleetMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    readMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));

    await fireEvent.click(screen.getByRole('button', { name: 'Refresh pane' }));
    await flush();

    // MUST stay locked!
    expect(screen.getByTestId('occupant-conflict-banner')).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);

    // Scenario 2: /read succeeds (without identity, like real Phase 2A bridge) while all identity calls fail!
    paneMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    panesMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    syncPaneMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    fleetMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    readMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      agent_status: 'idle',
      read_at: '2026-12-27T14:53:00Z',
      text: 'some output without terminal_id',
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Refresh pane' }));
    await flush();

    expect(screen.getByTestId('occupant-conflict-banner')).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);

    // Scenario 3: Live /panes/:id and Fleet cache DISAGREE on occupant!
    paneMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      machine: 'local',
      workspace_id: 'w2',
      label: 'New',
      cwd: '/tmp',
      agent_status: 'idle',
      terminal_id: 'term_NEW',
      provider: 'codex',
      has_agent: true,
    });
    panesMock.mockResolvedValueOnce({ panes: [] });
    syncPaneMock.mockResolvedValueOnce({ found: false, pane: null });
    fleetMock.mockResolvedValueOnce(
      fleetWith([{ ...LIVE_FLEET_PANE, terminal_id: 'term_STALE' }])
    );
    readMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      agent_status: 'idle',
      read_at: '2026-12-27T14:54:00Z',
      text: 'output',
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Refresh pane' }));
    await flush();

    const disagreeBanner = screen.getByTestId('occupant-conflict-banner');
    expect(disagreeBanner.textContent).toContain('disagree');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
  });

  it('B4: prioritizes refreshed Fleet metadata over stale initial paneMeta and blocks unguarded sends on deep links until identity resolves', async () => {
    // 1. Newly opened tab / deep link on a Phase 2A hub with NO paneMeta yet.
    app.setFleet(fleetWith([]));
    const pendingPane = deferred<Pane>();
    const pendingSync = deferred<SyncPaneResponse>();
    paneMock.mockReturnValueOnce(pendingPane.promise);
    syncPaneMock.mockReturnValueOnce(pendingSync.promise);
    readMock.mockResolvedValueOnce({
      pane_id: 'desktop/w9:p1',
      machine: 'desktop',
      agent_status: 'idle',
      read_at: '2026-12-27T14:55:00Z',
      text: '● New tab ready',
    });

    render(TaskDetail, {
      props: {
        paneId: 'desktop/w9:p1',
        onBack: vi.fn(),
      },
    });
    await flush();

    // While identity is still loading, composer MUST be locked (cannot bypass guards!).
    const loadingBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(loadingBox.disabled).toBe(true);
    expect(loadingBox.placeholder).toContain('Verifying pane identity');

    // Resolve live pane (using HTTP runner's `session_id` field) + sync/pane (`occupancy_seq`).
    pendingPane.resolve({
      pane_id: 'desktop/w9:p1',
      machine: 'desktop',
      workspace_id: 'w9',
      label: 'Fresh Windows Tab',
      cwd: 'C:/orcha',
      agent_status: 'idle',
      terminal_id: 'term_win_fresh',
      provider: 'claude',
      has_agent: true,
      session_id: 'win-sess-42',
    });
    pendingSync.resolve({
      found: true,
      pane: {
        machine: 'desktop',
        terminal_id: 'term_win_fresh',
        pane_id: 'w9:p1',
        provider: 'claude',
        has_agent: true,
        agent_status: 'idle',
        agent_session_id: 'win-sess-42',
        occupancy_seq: 1,
        state: 'live',
        workspace_id: 'w9',
      },
    });
    await flush();

    const readyBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(readyBox.disabled).toBe(false);

    await fireEvent.input(readyBox, { target: { value: 'Run tests' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    expect(sendMock).toHaveBeenCalledWith(app.settings, 'desktop/w9:p1', 'Run tests', false, {
      expected_terminal_id: 'term_win_fresh',
      expected_provider: 'claude',
      expected_agent_session_id: 'win-sess-42',
      expected_occupancy_seq: 1,
    });

    // 2. Now refreshed Fleet reports a different occupant at desktop/w9:p1 -> locks immediately!
    app.setFleet(
      fleetWith([
        {
          ...LIVE_FLEET_PANE,
          machine: 'desktop',
          pane_id: 'w9:p1',
          bridge_pane_id: 'desktop/w9:p1',
          terminal_id: 'term_win_replaced',
          agent_session_id: 'win-sess-99',
          occupancy_seq: 2,
        },
      ])
    );
    await flush();

    expect(screen.getByTestId('occupant-conflict-banner')).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
  });
});

describe('Astra Audit v2 Regression Tests (B1-B4 & Section 5/6)', () => {
  it('v2 B1 & B4: cold-start composer defaults to locked until occupant identity resolves (prevents unguarded sends & pre-identity draft retargeting)', async () => {
    // Cold start: Fleet is null, panes list has no terminal_id, read + pane + syncPane are pending.
    app.fleet = null;
    app.fleetLegacyFallback = false;
    app.setPanes([]);
    app.panesKnown = false;

    const pendingRead = deferred<{
      pane_id: string;
      machine: string;
      agent_status: 'idle';
      read_at: string;
      text: string;
      terminal_id?: string;
      provider?: string;
      has_agent?: boolean;
      agent_session_id?: string;
      occupancy_seq?: number;
    }>();
    const pendingPane = deferred<Pane>();
    const pendingSync = deferred<SyncPaneResponse>();
    readMock.mockReturnValueOnce(pendingRead.promise);
    paneMock.mockReturnValueOnce(pendingPane.promise);
    syncPaneMock.mockReturnValueOnce(pendingSync.promise);

    render(TaskDetail, {
      props: {
        paneId: 'w2:p1',
        onBack: vi.fn(),
      },
    });
    await flush();

    // Composer MUST be locked on cold start — no unguarded send possible!
    const coldBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(coldBox.disabled).toBe(true);
    expect(coldBox.placeholder).toContain('Verifying pane identity');

    // Even if input is injected into the disabled textarea and Send is clicked, nothing fires.
    await fireEvent.input(coldBox, { target: { value: 'old draft' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();
    expect(sendMock).not.toHaveBeenCalled();

    // Now occupant B resolves from live /read & /panes/:id:
    // the pre-pin draft MUST be cleared so it cannot retarget onto B!
    pendingRead.resolve({
      pane_id: 'w2:p1',
      machine: 'local',
      agent_status: 'idle',
      read_at: '2026-12-27T18:00:00Z',
      text: '● Replacement B ready',
      terminal_id: 'term_B',
      provider: 'claude',
      has_agent: true,
      agent_session_id: 'sess_B',
      occupancy_seq: 1,
    });
    pendingPane.resolve({
      pane_id: 'w2:p1',
      machine: 'local',
      workspace_id: 'w2',
      label: 'Replacement B',
      cwd: '/tmp',
      agent_status: 'idle',
      terminal_id: 'term_B',
      provider: 'claude',
      has_agent: true,
      agent_session_id: 'sess_B',
      occupancy_seq: 1,
    });
    pendingSync.resolve({ found: false, pane: null });
    await flush();

    const pinnedBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(pinnedBox.disabled).toBe(false);
    expect(pinnedBox.value).toBe(''); // pre-identity draft wiped!
    expect(sendMock).not.toHaveBeenCalled();

    // Subsequent explicitly typed message sends WITH full B guards.
    await fireEvent.input(pinnedBox, { target: { value: 'fresh prompt for B' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(app.settings, 'w2:p1', 'fresh prompt for B', false, {
      expected_terminal_id: 'term_B',
      expected_provider: 'claude',
      expected_agent_session_id: 'sess_B',
      expected_occupancy_seq: 1,
    });
  });

  it('v2 B2: verified task on w2:p2 targets w2:p2 and NEVER writes to a recycled historical session_ref (w2:p1) occupied by an unrelated agent', async () => {
    const unrelatedAtOldRef: FleetPane = {
      ...LIVE_FLEET_PANE,
      terminal_id: 'term_unrelated',
      pane_id: 'w2:p1',
      bridge_pane_id: 'w2:p1',
      agent_session_id: 'sess_unrelated',
      occupancy_seq: 1,
      task: null,
    };
    const verifiedMovedPane: FleetPane = {
      ...LIVE_FLEET_PANE,
      terminal_id: 'term_task55',
      pane_id: 'w2:p2',
      bridge_pane_id: 'w2:p2',
      agent_session_id: 'sess_task55',
      occupancy_seq: 4,
      tab_label: 'Moved Task 55',
      task: {
        id: 55,
        title: 'Scanner audit task',
        status: 'running',
        owns_project_id: 1,
        placement_mismatch: false,
      },
    };
    // Task 55's historical session_ref in projtrack STILL says `w2:p1`!
    taskMock.mockResolvedValueOnce({
      id: 55,
      project_id: 1,
      title: 'Scanner audit task',
      status: 'running',
      session_ref: 'w2:p1',
      result_summary: '',
      created_at: '2026-12-27T10:00:00Z',
      updated_at: '2026-12-27T12:00:00Z',
      events: [],
    });
    app.setFleet(fleetWith([unrelatedAtOldRef, verifiedMovedPane]));
    app.setPanes([
      {
        pane_id: 'w2:p1',
        machine: 'local',
        workspace_id: 'w2',
        label: 'Unrelated Agent',
        cwd: '/tmp/other',
        agent_status: 'idle',
        terminal_id: 'term_unrelated',
        provider: 'claude',
        has_agent: true,
        agent_session_id: 'sess_unrelated',
      },
      {
        pane_id: 'w2:p2',
        machine: 'local',
        workspace_id: 'w2',
        label: 'Moved Task 55',
        cwd: '/Users/devesh/development/ict-scanner',
        agent_status: 'idle',
        terminal_id: 'term_task55',
        provider: 'claude',
        has_agent: true,
        agent_session_id: 'sess_task55',
      },
    ]);
    readMock.mockResolvedValue({
      pane_id: 'w2:p2',
      machine: 'local',
      agent_status: 'idle',
      read_at: '2026-12-27T18:01:00Z',
      text: '● Task 55 live on w2:p2',
      terminal_id: 'term_task55',
      provider: 'claude',
      has_agent: true,
      agent_session_id: 'sess_task55',
      occupancy_seq: 4,
    });

    render(TaskDetail, {
      props: {
        taskId: 55,
        onBack: vi.fn(),
      },
    });
    await flush();

    // Must read ONLY w2:p2, NEVER recycled w2:p1!
    expect(readMock).toHaveBeenCalled();
    expect(readMock.mock.calls.every((c) => c[1] === 'w2:p2')).toBe(true);
    expect(readMock.mock.calls.some((c) => c[1] === 'w2:p1')).toBe(false);

    // Sending MUST target w2:p2 with task 55's verified occupant guards, NEVER w2:p1!
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    await fireEvent.input(box, { target: { value: 'Continue task 55' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(app.settings, 'w2:p2', 'Continue task 55', false, {
      expected_terminal_id: 'term_task55',
      expected_provider: 'claude',
      expected_agent_session_id: 'sess_task55',
      expected_occupancy_seq: 4,
    });
  });

  it('v2 B3: partial conflict refresh (live lookups fail, /read lacks identity, Fleet supplies cached identity) MUST keep composer locked', async () => {
    sendMock.mockRejectedValueOnce(
      new ApiError('HTTP 409: occupant_changed', 409, 'occupant_changed', {
        error: 'occupant_changed',
        code: 'occupant_changed',
        reason: 'terminal_id changed',
      })
    );

    render(TaskDetail, {
      props: {
        paneId: 'w2:p1',
        paneMeta: LIVE_FLEET_PANE,
        onBack: vi.fn(),
      },
    });
    await flush();

    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    await fireEvent.input(box, { target: { value: 'Check status' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();
    expect(screen.getByTestId('occupant-conflict-banner')).toBeTruthy();

    // Exact Astra v2 B3 scenario:
    //  - live /panes/:id fails
    //  - live /panes fails
    //  - /read succeeds WITHOUT occupant identity
    //  - Fleet & sync/pane succeed with CACHED identity
    paneMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    panesMock.mockRejectedValueOnce(new ApiError('HTTP 503', 503));
    readMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      agent_status: 'idle',
      read_at: '2026-12-27T18:02:00Z',
      text: 'plain output without identity',
    });
    fleetMock.mockResolvedValueOnce(
      fleetWith([{ ...LIVE_FLEET_PANE, terminal_id: 'term_cached_only', occupancy_seq: 3 }])
    );
    syncPaneMock.mockResolvedValueOnce({
      found: true,
      pane: {
        machine: 'macbook',
        terminal_id: 'term_cached_only',
        pane_id: 'w2:p1',
        provider: 'claude',
        has_agent: true,
        agent_status: 'idle',
        agent_session_id: 'sess-aaa',
        occupancy_seq: 3,
        state: 'live',
        workspace_id: 'w2',
      },
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Refresh pane' }));
    await flush();

    // Cached Fleet/sync data alone MUST NOT unlock without live confirmation!
    const banner = screen.getByTestId('occupant-conflict-banner');
    expect(banner.textContent).toContain('live lookup unavailable');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
  });

  it('v2 Section 6: clearly communicates HTTP 501 guarded_io_unsupported refusals without claiming success', async () => {
    const olderRunnerPane: FleetPane = {
      ...LIVE_FLEET_PANE,
      machine: 'desktop',
      pane_id: 'w5:p1',
      bridge_pane_id: 'desktop/w5:p1',
      terminal_id: 'term_win_1',
      provider: 'claude',
      has_agent: true,
      agent_session_id: 'sess-win-1',
      occupancy_seq: 1,
    };
    sendMock.mockRejectedValueOnce(
      new ApiError('HTTP 501: guarded_io_unsupported', 501, 'guarded_io_unsupported', {
        error: 'guarded_io_unsupported',
        code: 'guarded_io_unsupported',
        reason: 'runner does not support guarded_pane_io',
      })
    );

    render(TaskDetail, {
      props: {
        paneId: 'desktop/w5:p1',
        paneMeta: olderRunnerPane,
        onBack: vi.fn(),
      },
    });
    await flush();

    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    await fireEvent.input(box, { target: { value: 'hello' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    const unsupported = screen.getByTestId('guarded-unsupported-banner');
    expect(unsupported.textContent).toContain('Guarded write not supported');
    expect(unsupported.textContent).toContain('runner does not support guarded_pane_io');
  });
});

describe('Astra Audit v3 Regression Tests (B2 pending Fleet & A2 missing session ID)', () => {
  it('v3 B2: keeps running task composer locked (read-only) while Fleet is pending/unavailable even when unrelated live occupant exists at historical session_ref, then unlocks cleanly once Fleet verifies w2:p2', async () => {
    // Fleet is NOT loaded yet (`app.fleet === null`), and initial GET /projtrack/fleet is pending.
    app.fleet = null;
    app.fleetLegacyFallback = false;
    const pendingFleet = deferred<FleetResponse>();
    fleetMock.mockReturnValueOnce(pendingFleet.promise);

    // Task 55's historical session_ref still points to w2:p1.
    taskMock.mockResolvedValueOnce({
      id: 55,
      project_id: 1,
      title: 'Scanner audit task',
      status: 'running',
      session_ref: 'w2:p1',
      result_summary: '',
      created_at: '2026-12-27T10:00:00Z',
      updated_at: '2026-12-27T12:00:00Z',
      events: [],
    });

    // An unrelated live Claude occupant currently occupies recycled w2:p1!
    app.setPanes([
      {
        pane_id: 'w2:p1',
        machine: 'local',
        workspace_id: 'w2',
        label: 'Unrelated Claude',
        cwd: '/tmp/other',
        agent_status: 'idle',
        terminal_id: 'term_other',
        provider: 'claude',
        has_agent: true,
        agent_session_id: 'sess_other',
        occupancy_seq: 3,
      },
    ]);
    paneMock.mockImplementation(async (_s: unknown, id: string) => {
      if (id === 'w2:p2') {
        return {
          pane_id: 'w2:p2',
          machine: 'local',
          workspace_id: 'w2',
          label: 'Task 55 Pane',
          cwd: '/Users/devesh/development/ict-scanner',
          agent_status: 'idle',
          terminal_id: 'term_task55',
          provider: 'claude',
          has_agent: true,
          agent_session_id: 'sess_task55',
          occupancy_seq: 4,
        };
      }
      return {
        pane_id: 'w2:p1',
        machine: 'local',
        workspace_id: 'w2',
        label: 'Unrelated Claude',
        cwd: '/tmp/other',
        agent_status: 'idle',
        terminal_id: 'term_other',
        provider: 'claude',
        has_agent: true,
        agent_session_id: 'sess_other',
        occupancy_seq: 3,
      };
    });
    readMock.mockImplementation(async (_s: unknown, id: string) => ({
      pane_id: id,
      machine: 'local',
      agent_status: 'idle',
      read_at: '2026-12-27T18:20:00Z',
      text: id === 'w2:p2' ? '● Task 55 live output' : '● Unrelated output at w2:p1',
      terminal_id: id === 'w2:p2' ? 'term_task55' : 'term_other',
      provider: 'claude',
      has_agent: true,
      agent_session_id: id === 'w2:p2' ? 'sess_task55' : 'sess_other',
      occupancy_seq: id === 'w2:p2' ? 4 : 3,
    }));

    render(TaskDetail, {
      props: {
        taskId: 55,
        onBack: vi.fn(),
      },
    });
    await flush();

    // While Fleet is pending, composer MUST remain locked in read-only mode!
    expect(screen.getByTestId('task-unverified-banner')).toBeTruthy();
    const lockedBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(lockedBox.disabled).toBe(true);

    // Attempting to type/send produces ZERO bridge.send calls to recycled w2:p1!
    await fireEvent.input(lockedBox, { target: { value: 'for task 55' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();
    expect(sendMock).not.toHaveBeenCalled();

    // Now Fleet resolves and positively verifies Task 55 on w2:p2 with durable agent_session_id!
    pendingFleet.resolve(
      fleetWith([
        {
          ...LIVE_FLEET_PANE,
          pane_id: 'w2:p1',
          bridge_pane_id: 'w2:p1',
          terminal_id: 'term_other',
          agent_session_id: 'sess_other',
          occupancy_seq: 3,
          task: null,
        },
        {
          ...LIVE_FLEET_PANE,
          pane_id: 'w2:p2',
          bridge_pane_id: 'w2:p2',
          terminal_id: 'term_task55',
          agent_session_id: 'sess_task55',
          occupancy_seq: 4,
          task: {
            id: 55,
            title: 'Scanner audit task',
            status: 'running',
            owns_project_id: 1,
            placement_mismatch: false,
          },
        },
      ])
    );
    await flush();

    // Unverified banner clears, pre-existing draft is wiped, and composer unlocks strictly on w2:p2!
    expect(screen.queryByTestId('task-unverified-banner')).toBeNull();
    const verifiedBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(verifiedBox.disabled).toBe(false);
    expect(verifiedBox.value).toBe('');

    await fireEvent.input(verifiedBox, { target: { value: 'verified message for task 55' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(
      app.settings,
      'w2:p2',
      'verified message for task 55',
      false,
      {
        expected_terminal_id: 'term_task55',
        expected_provider: 'claude',
        expected_agent_session_id: 'sess_task55',
        expected_occupancy_seq: 4,
      }
    );
  });

  it('v3 A2 (mobile): fails closed when agent_session_id is null/missing (composer locked, zero bridge.send calls) until durable session ID is confirmed', async () => {
    const noSessionPane: FleetPane = {
      ...LIVE_FLEET_PANE,
      terminal_id: 'term_A',
      provider: 'claude',
      has_agent: true,
      agent_session_id: null,
      occupancy_seq: 1,
    };

    render(TaskDetail, {
      props: {
        paneId: 'w2:p1',
        paneMeta: noSessionPane,
        onBack: vi.fn(),
      },
    });
    await flush();

    // Missing durable agent_session_id MUST keep composer locked with clear explanation!
    const banner = screen.getByTestId('incomplete-guard-banner');
    expect(banner.textContent).toContain('Missing durable agent session ID');
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);

    // Zero guarded sends may fire without expected_agent_session_id.
    await fireEvent.input(box, { target: { value: 'must not send' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();
    expect(sendMock).not.toHaveBeenCalled();

    // Once live refresh confirms durable agent_session_id on term_A, composer unlocks!
    paneMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      machine: 'local',
      workspace_id: 'w2',
      label: 'Alert audit',
      cwd: '/Users/devesh/development/ict-scanner',
      agent_status: 'idle',
      terminal_id: 'term_A',
      provider: 'claude',
      has_agent: true,
      agent_session_id: 'sess_durable_1',
      occupancy_seq: 1,
    });
    panesMock.mockResolvedValueOnce({ panes: [] });
    syncPaneMock.mockResolvedValueOnce({ found: false, pane: null });
    fleetMock.mockResolvedValueOnce(
      fleetWith([{ ...noSessionPane, agent_session_id: 'sess_durable_1' }])
    );
    readMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      machine: 'local',
      agent_status: 'idle',
      read_at: '2026-12-27T18:22:00Z',
      text: '● Durable session active',
      terminal_id: 'term_A',
      provider: 'claude',
      has_agent: true,
      agent_session_id: 'sess_durable_1',
      occupancy_seq: 1,
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Refresh pane' }));
    await flush();

    expect(screen.queryByTestId('incomplete-guard-banner')).toBeNull();
    const unlockedBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(unlockedBox.disabled).toBe(false);
    expect(unlockedBox.value).toBe('');

    await fireEvent.input(unlockedBox, { target: { value: 'safe guarded message' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(app.settings, 'w2:p1', 'safe guarded message', false, {
      expected_terminal_id: 'term_A',
      expected_provider: 'claude',
      expected_agent_session_id: 'sess_durable_1',
      expected_occupancy_seq: 1,
    });
  });
});

describe('Astra Audit v4 Regression Tests (Blocking Bug B — no legacyConfirmed bypass across all Fleet states)', () => {
  const FLEET_STATES = [
    { name: 'Pending', setup: () => fleetMock.mockReturnValueOnce(deferred<FleetResponse>().promise) },
    {
      name: 'HTTP 503',
      setup: () => fleetMock.mockRejectedValueOnce(new ApiError('HTTP 503: fleet unavailable', 503)),
    },
    {
      name: 'HTTP 404',
      setup: () => fleetMock.mockRejectedValueOnce(new ApiError('HTTP 404: not found', 404)),
    },
    {
      name: 'HTTP 501',
      setup: () => fleetMock.mockRejectedValueOnce(new ApiError('HTTP 501: not implemented', 501)),
    },
  ] as const;

  for (const state of FLEET_STATES) {
    it(`v4 Bug B (${state.name}): keeps TaskDetail composer strictly locked with 0 send/keys/text calls when historical session_ref points to an occupant lacking terminal_id and agent_session_id`, async () => {
      app.fleet = null;
      app.fleetLegacyFallback = false;
      state.setup();

      // Task 55 has historical session_ref = w2:p1.
      taskMock.mockResolvedValueOnce({
        id: 55,
        project_id: 1,
        title: 'Scanner audit task',
        status: 'running',
        session_ref: 'w2:p1',
        result_summary: '',
        created_at: '2026-12-27T10:00:00Z',
        updated_at: '2026-12-27T12:00:00Z',
        events: [],
      });

      // Unrelated occupant at w2:p1 whose metadata lacks BOTH terminal_id and agent_session_id.
      const legacyShapedPane: Pane = {
        pane_id: 'w2:p1',
        machine: 'local',
        workspace_id: 'w2',
        label: 'Unrelated legacy occupant',
        cwd: '/tmp/unrelated',
        agent_status: 'idle',
        provider: 'claude',
        has_agent: true,
      };
      app.setPanes([legacyShapedPane]);
      app.panesKnown = true;
      paneMock.mockResolvedValueOnce(legacyShapedPane);
      readMock.mockResolvedValueOnce({
        pane_id: 'w2:p1',
        machine: 'local',
        agent_status: 'idle',
        read_at: '2026-12-27T20:00:00Z',
        text: '● Unrelated occupant output without terminal/session IDs',
      });

      render(TaskDetail, {
        props: {
          taskId: 55,
          onBack: vi.fn(),
        },
      });
      await flush();

      // Must stay strictly read-only with clear status banner — NEVER unlocked by legacyConfirmed!
      expect(screen.getByTestId('task-unverified-banner')).toBeTruthy();
      const box = screen.getByRole('textbox') as HTMLTextAreaElement;
      expect(box.disabled).toBe(true);

      // Attempting text send, quick key Enter, and dialog digit 1 MUST all produce 0 bridge calls.
      await fireEvent.input(box, { target: { value: 'for task 55' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
      await fireEvent.click(screen.getByRole('button', { name: '1' }));
      await flush();

      expect(sendMock).not.toHaveBeenCalled();
      expect(keysMock).not.toHaveBeenCalled();
      expect(textMock).not.toHaveBeenCalled();
    });
  }
});

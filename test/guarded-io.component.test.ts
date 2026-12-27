// Component tests for Phase 2B Guarded Pane I/O (HTTP 409 occupant_changed),
// offline machine locked composer, and combined Task + Live Pane view.

import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetPane } from '../src/lib/types';

const readMock = vi.fn();
const paneMock = vi.fn();
const panesMock = vi.fn();
const sendMock = vi.fn();
const keysMock = vi.fn();
const textMock = vi.fn();
const taskMock = vi.fn();
const fleetMock = vi.fn();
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
      addNote: (...a: unknown[]) => addNoteMock(...a),
      setTaskStatus: vi.fn(),
    },
  };
});

const { ApiError } = await import('../src/lib/api');
const { default: TaskDetail } = await import('../src/screens/TaskDetail.svelte');
const { app } = await import('../src/lib/store.svelte');

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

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
    terminal_id: 'term_shell_9',
    provider: 'shell',
    has_agent: false,
    occupancy_seq: 3,
  });
  panesMock.mockResolvedValue({ panes: [] });
  sendMock.mockResolvedValue(undefined);
  keysMock.mockResolvedValue(undefined);
  textMock.mockResolvedValue(undefined);
  fleetMock.mockResolvedValue({
    generated_at: '2026-12-27T13:01:00Z',
    totals: { working: 0, blocked: 0, queued: 0 },
    machines: [{ machine: 'macbook', reachable: true }],
    projects: [],
    unsorted_workspaces: [],
  });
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
  it('passes expected_terminal_id/provider/occupancy_seq preconditions and handles HTTP 409 without retrying, then refreshes in 1 tap', async () => {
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

    // 1-tap Refresh fetches fresh occupant metadata & clears the alert.
    readMock.mockResolvedValueOnce({
      pane_id: 'w2:p1',
      machine: 'macbook',
      agent_status: 'idle',
      read_at: '2026-12-27T13:01:00Z',
      text: '$ ',
      terminal_id: 'term_shell_9',
      provider: 'shell',
      occupancy_seq: 3,
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh pane' }));
    await flush();

    expect(screen.queryByTestId('occupant-conflict-banner')).toBeNull();
    const refreshedBox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(refreshedBox.disabled).toBe(false);

    // Next send uses the newly refreshed occupant preconditions & shell mode!
    await fireEvent.input(refreshedBox, { target: { value: 'ls -la' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await flush();

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock).toHaveBeenLastCalledWith(app.settings, 'w2:p1', 'ls -la', true, {
      expected_terminal_id: 'term_shell_9',
      expected_provider: 'shell',
      expected_agent_session_id: 'sess-aaa',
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

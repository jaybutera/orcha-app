// Component tests for Phase 2B Unified Project Detail:
//  - Live Tabs grouped by computer (MacBook & Windows), offline host dimmed
//  - Plain shells collapsed by default behind `Shells (N)` and expandable in 1 tap
//  - Queued jobs (with target host + tools) and unlinked running tasks
//  - Archived History collapsed when live tabs exist, auto-expanded when 0 live tabs

import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetResponse, ProjectDetail as ProjectDetailShape } from '../src/lib/types';

const projectMock = vi.fn();
const fleetMock = vi.fn();
const historySessionsMock = vi.fn();
const setTaskStatusMock = vi.fn();

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    projtrack: {
      ...actual.projtrack,
      project: (...a: unknown[]) => projectMock(...a),
      fleet: (...a: unknown[]) => fleetMock(...a),
      historySessions: (...a: unknown[]) => historySessionsMock(...a),
      setTaskStatus: (...a: unknown[]) => setTaskStatusMock(...a),
    },
  };
});

const { default: ProjectDetail } = await import('../src/screens/ProjectDetail.svelte');
const { app } = await import('../src/lib/store.svelte');

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

const PROJECT_DETAIL: ProjectDetailShape = {
  id: 3,
  name: 'Herdr reliability',
  description: 'Multi-machine orchestration & sync',
  status: 'active',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-27T12:00:00Z',
  last_activity: '2026-12-27T12:50:00Z',
  tasks: [
    {
      id: 288,
      project_id: 3,
      title: 'Cloud orchestrator cutover',
      status: 'done',
      session_ref: 'w3:p1',
      result_summary: 'Deployed cleanly on Mac mini.',
      created_at: '2026-12-25T10:00:00Z',
      updated_at: '2026-12-26T18:00:00Z',
    },
    {
      id: 299,
      project_id: 3,
      title: 'Queued integration sweep',
      status: 'queued',
      session_ref: '',
      result_summary: '',
      created_at: '2026-12-27T11:00:00Z',
      updated_at: '2026-12-27T11:00:00Z',
    },
  ],
};

function makeFleetWithTabs(): FleetResponse {
  return {
    generated_at: '2026-12-27T13:00:00Z',
    totals: { working: 1, blocked: 0, queued: 2 },
    machines: [
      { machine: 'macbook', reachable: true },
      { machine: 'desktop', reachable: false, last_transport_ok_at: '2026-12-27T10:00:00Z' },
    ],
    projects: [
      {
        id: 3,
        name: 'Herdr reliability',
        status: 'active',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-27T12:50:00Z',
        routing: { project_kind: 'repo' },
        checkouts: [
          { machine: 'macbook', path: '/Users/devesh/development/orcha' },
          { machine: 'desktop', path: 'C:/dev/orcha' },
        ],
        panes: [
          {
            machine: 'macbook',
            terminal_id: 't_mb_agent',
            pane_id: 'w3:p1',
            bridge_pane_id: 'w3:p1',
            occupancy_seq: 1,
            provider: 'agy',
            has_agent: true,
            agent_status: 'working',
            workspace_id: 'w3',
            workspace_label: 'Orcha & Railway',
            tab_id: 'tab_a',
            tab_label: 'Phase 2B UI',
            cwd: '/Users/devesh/development/orcha',
            git_branch: 'phase2b/ui',
            state: 'live',
          },
          {
            machine: 'macbook',
            terminal_id: 't_mb_sh1',
            pane_id: 'w3:p2',
            bridge_pane_id: 'w3:p2',
            occupancy_seq: 1,
            provider: 'shell',
            has_agent: false,
            agent_status: 'idle',
            workspace_id: 'w3',
            workspace_label: 'Orcha & Railway',
            tab_id: 'tab_s1',
            tab_label: 'dev server shell',
            cwd: '/Users/devesh/development/orcha',
            state: 'live',
          },
          {
            machine: 'macbook',
            terminal_id: 't_mb_sh2',
            pane_id: 'w3:p3',
            bridge_pane_id: 'w3:p3',
            occupancy_seq: 1,
            provider: 'shell',
            has_agent: false,
            agent_status: 'idle',
            workspace_id: 'w3',
            workspace_label: 'Orcha & Railway',
            tab_id: 'tab_s2',
            tab_label: 'git shell',
            cwd: '/Users/devesh/development/orcha',
            state: 'live',
          },
          {
            machine: 'desktop',
            terminal_id: 't_win_agent',
            pane_id: 'w5:p1',
            bridge_pane_id: 'desktop/w5:p1',
            occupancy_seq: 1,
            provider: 'codex',
            has_agent: true,
            agent_status: 'idle',
            workspace_id: 'w5',
            workspace_label: 'orcha',
            tab_id: 'tab_w1',
            tab_label: 'Windows install test',
            cwd: 'C:/dev/orcha',
            git_branch: 'task288',
            state: 'offline',
          },
        ],
        queued_jobs: [
          {
            id: 50,
            project_id: 3,
            title: 'Verify Windows runner',
            status: 'queued',
            target_machine: 'desktop',
            needs: { tools: ['pwsh', 'herdr'] },
          },
        ],
        unlinked_running_tasks: [
          {
            id: 277,
            project_id: 3,
            title: 'Stale background runner task',
            status: 'running',
            session_ref: 'w72:p1',
            result_summary: '',
            created_at: '2026-12-24T00:00:00Z',
            updated_at: '2026-12-24T00:00:00Z',
          },
        ],
        task_counts: { queued: 1, running: 1, done: 1, failed: 0, abandoned: 0 },
      },
    ],
    unsorted_workspaces: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  projectMock.mockResolvedValue(PROJECT_DETAIL);
  historySessionsMock.mockResolvedValue({ sessions: [] });
  setTaskStatusMock.mockResolvedValue({});
  app.fleet = null;
  app.fleetLegacyFallback = false;
  app.setPanes([]);
  app.setMachines([], null);
});

afterEach(cleanup);

describe('Phase 2B Unified Project Detail', () => {
  it('groups Live Tabs by computer, collapses plain shells, shows Queued jobs + Unlinked tasks, and collapses Archived History when live tabs exist', async () => {
    const fleet = makeFleetWithTabs();
    fleetMock.mockResolvedValue(fleet);
    app.setFleet(fleet);

    const onOpenPane = vi.fn();
    const onOpenTask = vi.fn();
    render(ProjectDetail, {
      props: {
        projectId: 3,
        onBack: vi.fn(),
        onOpenTask,
        onOpenPane,
      },
    });
    await flush();

    // Routing badge in header.
    expect(screen.getByTestId('project-routing-badge').textContent).toBe('Repo · MacBook, Windows');

    // Live Tabs grouped into MacBook (online) and Windows (offline dimmed).
    const groups = screen.getAllByTestId('project-host-group');
    expect(groups.map((g) => g.getAttribute('data-host'))).toEqual(['macbook', 'desktop']);
    expect(groups[0].getAttribute('data-offline')).toBe('false');
    expect(groups[1].getAttribute('data-offline')).toBe('true');

    // Agent tabs visible immediately; plain shells collapsed behind `Shells (2)`.
    expect(within(groups[0]).getByText('Phase 2B UI')).toBeTruthy();
    expect(within(groups[0]).queryByText('dev server shell')).toBeNull();
    await fireEvent.click(within(groups[0]).getByRole('button', { name: /Shells \(2\)/ }));
    expect(within(groups[0]).getByText('dev server shell')).toBeTruthy();
    expect(within(groups[0]).getByText('git shell')).toBeTruthy();

    // 1-tap opens live tab directly.
    await fireEvent.click(within(groups[0]).getByText('Phase 2B UI'));
    expect(onOpenPane).toHaveBeenCalledTimes(1);
    expect(onOpenPane.mock.calls[0][0].bridge_pane_id).toBe('w3:p1');

    // Queued job card with tools + target machine.
    const jobCard = screen.getByTestId('queued-job-card');
    expect(within(jobCard).getByText('Verify Windows runner')).toBeTruthy();
    expect(within(jobCard).getByText('pwsh')).toBeTruthy();
    expect(within(jobCard).getByText('Windows')).toBeTruthy();

    // Unlinked running task passes `{ unlinked: true }` on tap (Audit B2) + quick resolve button.
    const unlinkedBtn = screen.getByText('Stale background runner task');
    expect(unlinkedBtn).toBeTruthy();
    await fireEvent.click(unlinkedBtn);
    expect(onOpenTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: 277 }),
      { unlinked: true }
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Mark done' }));
    await flush();
    expect(setTaskStatusMock).toHaveBeenCalledWith(app.settings, 277, 'done');

    // Archived history collapsed by default when live tabs exist, expands on 1 tap.
    expect(screen.queryByText('Cloud orchestrator cutover')).toBeNull();
    const histToggle = screen.getByRole('button', { name: /Archived history \(1\)/ });
    expect(histToggle.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(histToggle);
    expect(screen.getByText('Cloud orchestrator cutover')).toBeTruthy();
  });

  it('auto-expands Archived History when a project has 0 live tabs', async () => {
    const emptyTabsFleet: FleetResponse = {
      generated_at: '2026-12-27T13:00:00Z',
      totals: { working: 0, blocked: 0, queued: 1 },
      machines: [{ machine: 'macbook', reachable: true }],
      projects: [
        {
          id: 3,
          name: 'Herdr reliability',
          status: 'active',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-27T12:50:00Z',
          panes: [],
          task_counts: { queued: 1, running: 0, done: 1, failed: 0, abandoned: 0 },
        },
      ],
      unsorted_workspaces: [],
    };
    fleetMock.mockResolvedValue(emptyTabsFleet);
    app.setFleet(emptyTabsFleet);

    render(ProjectDetail, {
      props: {
        projectId: 3,
        onBack: vi.fn(),
        onOpenTask: vi.fn(),
      },
    });
    await flush();

    // Completed task is visible immediately without expanding.
    expect(screen.getByText('Cloud orchestrator cutover')).toBeTruthy();
  });
});

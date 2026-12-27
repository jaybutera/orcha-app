// Component tests for Phase 2B Unified Fleet UI:
//  - Default landing view backed by GET /projtrack/fleet
//  - Live / Active / All / Unsorted filters + host & provider pills
//  - Needs-attention pinned on top + inline host/provider/branch badges + 1-tap tab open
//  - Dimmed sleeping/offline machines
//  - Collapsible Unsorted Workspaces with 1-tap Link / New Project / Ignore flows
//  - Graceful legacy hub fallback on 404/501 (and NO downgrade on 503 outage)

import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetResponse } from '../src/lib/types';

const fleetMock = vi.fn();
const linkWorkspaceMock = vi.fn();
const createProjectFromWorkspaceMock = vi.fn();
const ignoreWorkspaceMock = vi.fn();
const summaryMock = vi.fn();
const projectMock = vi.fn();
const taskMock = vi.fn();
const panesMock = vi.fn();
const machinesMock = vi.fn();
const readMock = vi.fn();
const paneMock = vi.fn();

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    projtrack: {
      ...actual.projtrack,
      fleet: (...a: unknown[]) => fleetMock(...a),
      linkWorkspace: (...a: unknown[]) => linkWorkspaceMock(...a),
      createProjectFromWorkspace: (...a: unknown[]) => createProjectFromWorkspaceMock(...a),
      ignoreWorkspace: (...a: unknown[]) => ignoreWorkspaceMock(...a),
      summary: (...a: unknown[]) => summaryMock(...a),
      project: (...a: unknown[]) => projectMock(...a),
      task: (...a: unknown[]) => taskMock(...a),
      historySessions: vi.fn().mockResolvedValue({ sessions: [] }),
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
const { default: App } = await import('../src/App.svelte');
const { default: Fleet } = await import('../src/screens/Fleet.svelte');
const { app } = await import('../src/lib/store.svelte');

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

function sampleFleet(): FleetResponse {
  return {
    generated_at: '2026-12-27T13:00:00Z',
    totals: {
      working: 1,
      blocked: 1,
      cached_offline_blocked: 1,
      queued: 1,
      live_panes: 3,
      offline_panes: 1,
      unsorted_workspaces: 2,
    },
    machines: [
      { machine: 'macbook', reachable: true, last_transport_ok_at: '2026-12-27T12:59:00Z' },
      { machine: 'mini', reachable: true, last_transport_ok_at: '2026-12-27T12:59:30Z' },
      { machine: 'desktop', reachable: false, last_transport_ok_at: '2026-12-27T10:00:00Z' },
    ],
    projects: [
      {
        id: 20,
        name: '3D Printing',
        status: 'active',
        created_at: '2026-12-10T00:00:00Z',
        updated_at: '2026-12-27T12:50:00Z',
        routing: { project_kind: 'personal', preferred_machine: 'mini' },
        panes: [
          {
            machine: 'mini',
            terminal_id: 'term_mini_1',
            pane_id: 'w4:p1',
            bridge_pane_id: 'mini/w4:p1',
            occupancy_seq: 1,
            provider: 'claude',
            has_agent: true,
            agent_status: 'working',
            workspace_id: 'w4',
            workspace_label: '3D Printing',
            tab_id: 't1',
            tab_label: 'PETG vs ASA notes',
            cwd: '/Users/devesh/workspaces/3d-printing',
            state: 'live',
          },
        ],
        task_counts: { queued: 0, running: 0, done: 3, failed: 0, abandoned: 0 },
      },
      {
        id: 1,
        name: 'ict-scanner',
        status: 'active',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-27T12:55:00Z',
        routing: { project_kind: 'repo', preferred_machine: 'macbook' },
        checkouts: [{ machine: 'macbook', path: '/Users/devesh/development/ict-scanner' }],
        panes: [
          {
            machine: 'macbook',
            terminal_id: 'term_mb_1',
            pane_id: 'w2:p1',
            bridge_pane_id: 'w2:p1',
            occupancy_seq: 2,
            provider: 'agy',
            has_agent: true,
            agent_status: 'blocked',
            workspace_id: 'w2',
            workspace_label: 'Kristen & Trading',
            tab_id: 't2',
            tab_label: 'Scanner alert debug',
            cwd: '/Users/devesh/development/ict-scanner',
            git_branch: 'fix/alerts',
            state: 'live',
          },
          {
            machine: 'macbook',
            terminal_id: 'term_mb_sh',
            pane_id: 'w2:p2',
            bridge_pane_id: 'w2:p2',
            occupancy_seq: 1,
            provider: 'shell',
            has_agent: false,
            agent_status: 'idle',
            workspace_id: 'w2',
            workspace_label: 'Kristen & Trading',
            tab_id: 't3',
            tab_label: 'zsh logs',
            cwd: '/Users/devesh/development/ict-scanner',
            state: 'live',
          },
        ],
        task_counts: { queued: 1, running: 1, done: 8, failed: 0, abandoned: 0 },
      },
      {
        id: 3,
        name: 'c5-pod-case',
        status: 'active',
        created_at: '2026-12-05T00:00:00Z',
        updated_at: '2026-12-27T09:30:00Z',
        routing: { project_kind: 'repo', preferred_machine: 'desktop' },
        panes: [
          {
            machine: 'desktop',
            terminal_id: 'term_win_1',
            pane_id: 'w5:p1',
            bridge_pane_id: 'desktop/w5:p1',
            occupancy_seq: 1,
            provider: 'codex',
            has_agent: true,
            agent_status: 'blocked',
            workspace_id: 'w5',
            workspace_label: 'c5-pod-case',
            tab_id: 't5',
            tab_label: 'CAD tolerance sweep',
            cwd: 'C:/dev/c5-pod-case',
            git_branch: 'rev-b',
            state: 'offline',
          },
        ],
        task_counts: { queued: 0, running: 0, done: 2, failed: 0, abandoned: 0 },
      },
      {
        id: 12,
        name: 'Home network',
        status: 'dormant',
        created_at: '2026-11-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        panes: [],
        task_counts: { queued: 0, running: 0, done: 4, failed: 0, abandoned: 0 },
      },
    ],
    unsorted_workspaces: [
      {
        binding_id: 91,
        machine: 'macbook',
        workspace_id: 'w14',
        generation: 1,
        role: 'unsorted',
        label: 'Home Lab Sensors',
        tab_count: 1,
        pane_count: 1,
        state: 'live',
        suggestion: {
          project_id: 12,
          project_name: 'Home network',
          reason: 'similar keywords',
        },
        panes: [
          {
            machine: 'macbook',
            terminal_id: 'term_u1',
            pane_id: 'w14:p1',
            bridge_pane_id: 'w14:p1',
            occupancy_seq: 1,
            provider: 'claude',
            has_agent: true,
            agent_status: 'idle',
            workspace_id: 'w14',
            workspace_label: 'Home Lab Sensors',
            tab_label: 'MQTT probe',
            cwd: '/Users/devesh/scratch/sensors',
            state: 'live',
          },
        ],
      },
      {
        binding_id: 92,
        machine: 'mini',
        workspace_id: 'w9',
        generation: 1,
        role: 'unsorted',
        label: 'Scratchpad',
        tab_count: 1,
        pane_count: 1,
        state: 'live',
        panes: [],
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fleetMock.mockResolvedValue(sampleFleet());
  linkWorkspaceMock.mockResolvedValue({ ok: true });
  ignoreWorkspaceMock.mockResolvedValue({ ok: true });
  createProjectFromWorkspaceMock.mockResolvedValue({
    ok: true,
    project: {
      id: 77,
      name: 'Scratchpad',
      description: '',
      status: 'active',
      created_at: '2026-12-27T13:00:00Z',
      updated_at: '2026-12-27T13:00:00Z',
      tasks: [],
    },
  });
  panesMock.mockResolvedValue({ panes: [] });
  machinesMock.mockResolvedValue({
    machines: [
      { name: 'local', reachable: true, label: 'mini' },
      { name: 'macbook', reachable: true, label: 'macbook' },
      { name: 'desktop', reachable: false, label: 'desktop' },
    ],
  });
  summaryMock.mockResolvedValue({
    generated_at: '2026-12-27T13:00:00Z',
    status: 'all',
    projects_shown: 0,
    running_tasks: 0,
    queued_tasks: 0,
    projects: [],
  });
  readMock.mockResolvedValue({
    pane_id: 'w2:p1',
    agent_status: 'blocked',
    read_at: '2026-12-27T13:00:00Z',
    text: 'Do you approve?',
  });

  app.tab = 'fleet';
  app.stack = [{ screen: 'fleet' }];
  app.fleet = null;
  app.fleetLegacyFallback = false;
  app.setPanes([]);
  app.panesKnown = false;
  app.setMachines([], null);
  app.bridgeError = null;
  app.toast = null;
});

afterEach(cleanup);

describe('Phase 2B Unified Fleet rendering, filters, and offline dimming', () => {
  it('renders Live filter by default, pins needs-attention on top, shows host/provider/branch badges, and dims offline cards', async () => {
    const onOpenPane = vi.fn();
    render(Fleet, {
      props: {
        onOpenProject: vi.fn(),
        onOpenPane,
        onOpenSession: vi.fn(),
      },
    });
    await flush();

    // Needs-attention project is pinned first, above Working and offline Windows.
    const cards = screen.getAllByTestId('fleet-project-card');
    expect(cards.map((c) => c.getAttribute('data-project-id'))).toEqual(['1', '20', '3']);

    // Dormant project with no live panes is excluded in Live view.
    expect(screen.queryByText('Home network')).toBeTruthy(); // only via suggestion text
    expect(cards.some((c) => c.getAttribute('data-project-id') === '12')).toBe(false);

    // Inline badges: host, provider, git branch.
    const scannerCard = cards[0];
    expect(within(scannerCard).getByText('Scanner alert debug')).toBeTruthy();
    expect(within(scannerCard).getByText('AGY')).toBeTruthy();
    expect(within(scannerCard).getByText('fix/alerts')).toBeTruthy();
    expect(within(scannerCard).getByText('Needs you')).toBeTruthy();

    // Offline Windows card is marked dimmed (`data-offline="true"`).
    const winCard = cards[2];
    expect(winCard.getAttribute('data-offline')).toBe('true');
    expect(within(winCard).getByText('Offline')).toBeTruthy();

    // 1-tap opens the tab straight into TaskDetail with full FleetPane metadata.
    await fireEvent.click(within(scannerCard).getByText('Scanner alert debug'));
    expect(onOpenPane).toHaveBeenCalledTimes(1);
    expect(onOpenPane.mock.calls[0][0].terminal_id).toBe('term_mb_1');
  });

  it('switches cleanly between Live, Active, All, and Unsorted filters plus host/provider pills', async () => {
    render(Fleet, {
      props: {
        onOpenProject: vi.fn(),
        onOpenPane: vi.fn(),
        onOpenSession: vi.fn(),
      },
    });
    await flush();

    // All filter includes the dormant project #12.
    await fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await flush();
    expect(
      screen.getAllByTestId('fleet-project-card').map((c) => c.getAttribute('data-project-id'))
    ).toContain('12');

    // Back to Live -> filter by Mac mini host pill.
    await fireEvent.click(screen.getByRole('button', { name: 'Live' }));
    await flush();
    const hostGroup = within(screen.getByRole('group', { name: 'Filter by host' }));
    await fireEvent.click(hostGroup.getByRole('button', { name: /Mac mini/ }));
    await flush();
    expect(
      screen.getAllByTestId('fleet-project-card').map((c) => c.getAttribute('data-project-id'))
    ).toEqual(['20']);

    // Reset host filter -> switch to Unsorted tab.
    await fireEvent.click(hostGroup.getByRole('button', { name: 'All hosts' }));
    await fireEvent.click(screen.getByRole('button', { name: /Unsorted \(2\)/ }));
    await flush();
    expect(screen.queryAllByTestId('fleet-project-card')).toHaveLength(0);
    expect(screen.getAllByTestId('unsorted-workspace-card')).toHaveLength(2);
  });
});

describe('Phase 2B Unsorted Workspaces collapsible section & 1-tap Link / New / Ignore flows', () => {
  it('collapses and expands Unsorted Workspaces and executes 1-tap Link (suggested), Link (picker), New Project, and Ignore', async () => {
    render(Fleet, {
      props: {
        onOpenProject: vi.fn(),
        onOpenPane: vi.fn(),
        onOpenSession: vi.fn(),
      },
    });
    await flush();

    // Collapsible Unsorted Workspaces section at bottom of Live view.
    const toggle = screen.getByRole('button', { name: /Unsorted Workspaces \(2\)/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByTestId('unsorted-workspace-card')).toHaveLength(0);

    // Re-expand.
    await fireEvent.click(toggle);
    expect(screen.getAllByTestId('unsorted-workspace-card')).toHaveLength(2);

    // 1-tap Link to suggested project.
    await fireEvent.click(screen.getByRole('button', { name: 'Link to Home network' }));
    await flush();
    expect(linkWorkspaceMock).toHaveBeenCalledWith(app.settings, {
      binding_id: 91,
      project_id: 12,
    });

    // 1-tap Ignore on Scratchpad.
    const scratchCard = screen
      .getAllByTestId('unsorted-workspace-card')
      .find((c) => c.getAttribute('data-workspace-id') === 'w9')!;
    await fireEvent.click(within(scratchCard).getByRole('button', { name: 'Ignore' }));
    await flush();
    expect(ignoreWorkspaceMock).toHaveBeenCalledWith(app.settings, {
      binding_id: 92,
      ignored: true,
    });

    // 1-tap Link via Project Picker sheet on Scratchpad.
    await fireEvent.click(within(scratchCard).getByRole('button', { name: 'Link to Project' }));
    await flush();
    const dialog = within(screen.getByRole('dialog'));
    await fireEvent.click(dialog.getByRole('button', { name: /3D Printing/ }));
    await flush();
    expect(linkWorkspaceMock).toHaveBeenLastCalledWith(app.settings, {
      binding_id: 92,
      project_id: 20,
    });

    // 1-tap New Project on Scratchpad -> atomic POST /projtrack/workspaces/create-project.
    await fireEvent.click(within(scratchCard).getByRole('button', { name: 'New Project' }));
    await flush();
    const newDialog = within(screen.getByRole('dialog'));
    await fireEvent.click(newDialog.getByRole('button', { name: 'Create & Link Workspace' }));
    await flush();

    expect(createProjectFromWorkspaceMock).toHaveBeenCalledWith(app.settings, {
      binding_id: 92,
      name: 'Scratchpad',
      project_kind: 'personal',
      preferred_machine: 'mini',
      add_alias: true,
    });

    // Switch to Unsorted tab, show ignored workspaces, and Restore one in 1 tap.
    const withIgnored: FleetResponse = {
      ...sampleFleet(),
      ignored_workspaces: [
        {
          binding_id: 99,
          machine: 'macbook',
          workspace_id: 'w20',
          generation: 1,
          role: 'ignored',
          label: 'Scratch Ignored',
          tab_count: 1,
          pane_count: 1,
          state: 'live',
          panes: [],
        },
      ],
    };
    fleetMock.mockResolvedValueOnce(withIgnored);
    await fireEvent.click(screen.getByRole('button', { name: /Unsorted \(2\)/ }));
    await flush();
    await fireEvent.click(screen.getByRole('button', { name: 'Show ignored workspaces' }));
    await flush();
    expect(fleetMock).toHaveBeenLastCalledWith(app.settings, { includeIgnored: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await flush();
    expect(ignoreWorkspaceMock).toHaveBeenLastCalledWith(app.settings, {
      binding_id: 99,
      ignored: false,
    });
  });
});

describe('Phase 2B legacy hub 404/501 fallback vs 5xx outage', () => {
  it('falls back gracefully to Phase 0 Sessions/Projects when GET /projtrack/fleet returns 404', async () => {
    fleetMock.mockRejectedValueOnce(new ApiError('HTTP 404: no route for GET /fleet', 404));
    panesMock.mockResolvedValue({
      panes: [
        {
          pane_id: 'w2:p1',
          machine: 'local',
          workspace_id: 'w2',
          workspace_label: 'Legacy WS',
          tab_label: 'Legacy Tab',
          label: 'Legacy WS · Legacy Tab',
          cwd: '/tmp',
          agent_status: 'working',
          provider: 'agy',
          has_agent: true,
        },
      ],
    });

    render(App);
    await flush();

    expect(app.fleetLegacyFallback).toBe(true);
    expect(app.route).toEqual({ screen: 'sessions' });
    expect(screen.getByRole('heading', { name: 'Sessions' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Projects' })).toBeTruthy();
  });

  it('does NOT downgrade to legacy mode on HTTP 503 outage; stays on Fleet with Retry banner', async () => {
    fleetMock.mockRejectedValueOnce(new ApiError('HTTP 503: projtrack restarting', 503));

    render(App);
    await flush();

    expect(app.fleetLegacyFallback).toBe(false);
    expect(app.route).toEqual({ screen: 'fleet' });
    expect(screen.getByRole('heading', { name: 'Fleet' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('503');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

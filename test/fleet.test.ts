// Unit tests for Phase 2B Unified Fleet helpers, filtering/sorting, host grouping,
// guarded pane I/O preconditions, and HTTP error classification.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  bridge,
  guardedIoUnsupportedReason,
  isFleetUnsupportedError,
  isGuardedIoUnsupportedError,
  isOccupantChangedError,
  occupantChangedReason,
  projtrack,
} from '../src/lib/api';
import {
  buildPanePreconditions,
  extractOccupantFromPane,
  extractOccupantFromRead,
  filterAndSortFleetProjects,
  fleetMachineLabel,
  groupProjectPanesByHost,
  isMachineOffline,
  isOccupantGuardComplete,
  occupantChanged,
  occupantGuardIncompleteReason,
  offlineSinceLabel,
  projectLiveStats,
  projectRoutingBadge,
  resolveConsistentOccupant,
} from '../src/lib/fleet';
import { app } from '../src/lib/store.svelte';
import { DEFAULTS } from '../src/lib/settings';
import type { FleetMachine, FleetPane, FleetProject } from '../src/lib/types';

function makePane(over: Partial<FleetPane> = {}): FleetPane {
  return {
    machine: 'macbook',
    terminal_id: 'term_1',
    pane_id: 'w2:p1',
    bridge_pane_id: 'w2:p1',
    occupancy_seq: 1,
    provider: 'agy',
    has_agent: true,
    agent_status: 'idle',
    workspace_id: 'w2',
    workspace_label: 'Orcha',
    tab_id: 't1',
    tab_label: 'Main tab',
    cwd: '/Users/devesh/development/orcha',
    git_branch: 'main',
    state: 'live',
    ...over,
  };
}

function makeProject(over: Partial<FleetProject> = {}): FleetProject {
  return {
    id: 1,
    name: 'Orcha',
    status: 'active',
    created_at: '2026-12-20T00:00:00Z',
    updated_at: '2026-12-27T10:00:00Z',
    panes: [],
    task_counts: { queued: 0, running: 0, done: 0, failed: 0, abandoned: 0 },
    ...over,
  };
}

const MACHINES: FleetMachine[] = [
  { machine: 'macbook', reachable: true, last_transport_ok_at: '2026-12-27T12:55:00Z' },
  { machine: 'mini', reachable: true, last_transport_ok_at: '2026-12-27T12:59:00Z' },
  { machine: 'desktop', reachable: false, last_transport_ok_at: '2026-12-27T09:59:00Z' },
];

describe('Phase 2B error classification', () => {
  it('treats ONLY 404 and 501 as unsupported legacy fleet hubs (never 5xx or network errors)', () => {
    expect(isFleetUnsupportedError(new ApiError('HTTP 404: no route', 404))).toBe(true);
    expect(isFleetUnsupportedError(new ApiError('HTTP 501', 501))).toBe(true);
    expect(isFleetUnsupportedError(new ApiError('HTTP 500: boom', 500))).toBe(false);
    expect(isFleetUnsupportedError(new ApiError('HTTP 502: bad gateway', 502))).toBe(false);
    expect(isFleetUnsupportedError(new ApiError('HTTP 503: down', 503))).toBe(false);
    expect(isFleetUnsupportedError(new ApiError('HTTP 403: forbidden', 403))).toBe(false);
    expect(isFleetUnsupportedError(new ApiError('Network error', 0))).toBe(false);
  });

  it('detects HTTP 409 occupant_changed and extracts human-readable reason', () => {
    const err = new ApiError('HTTP 409: occupant_changed', 409, 'occupant_changed', {
      error: 'occupant_changed',
      code: 'occupant_changed',
      reason: 'provider changed (claude -> shell)',
    });
    expect(isOccupantChangedError(err)).toBe(true);
    expect(occupantChangedReason(err)).toBe('provider changed (claude -> shell)');

    const byText = new ApiError('HTTP 409: pane occupant changed', 409);
    expect(isOccupantChangedError(byText)).toBe(true);
    expect(occupantChangedReason(byText)).toBe('HTTP 409: pane occupant changed');

    expect(isOccupantChangedError(new ApiError('HTTP 409: not a shell', 409))).toBe(false);
    expect(isOccupantChangedError(new ApiError('HTTP 500: occupant_changed', 500, 'occupant_changed'))).toBe(false);
  });
});

describe('Phase 2B fleet machine labels & offline formatting', () => {
  it('formats canonical machine names and offline durations cleanly', () => {
    expect(fleetMachineLabel('macbook', MACHINES)).toBe('MacBook');
    expect(fleetMachineLabel('mini', MACHINES)).toBe('Mac mini');
    expect(fleetMachineLabel('desktop', MACHINES)).toBe('Windows');
    expect(isMachineOffline('desktop', MACHINES)).toBe(true);
    expect(isMachineOffline('mini', MACHINES)).toBe(false);

    const now = Date.parse('2026-12-27T12:59:00Z');
    expect(offlineSinceLabel(MACHINES[2], now)).toBe('offline 3h');
  });
});

describe('Phase 2B project filtering, pinning, and sorting', () => {
  const blockedProj = makeProject({
    id: 1,
    name: 'Blocked Repo',
    panes: [makePane({ terminal_id: 't_b', agent_status: 'blocked', machine: 'macbook' })],
  });
  const workingProj = makeProject({
    id: 2,
    name: 'Working Personal',
    routing: { project_kind: 'personal', preferred_machine: 'mini' },
    panes: [makePane({ terminal_id: 't_w', agent_status: 'working', machine: 'mini', provider: 'claude' })],
  });
  const offlineProj = makeProject({
    id: 3,
    name: 'Windows Sleeping',
    panes: [
      makePane({
        terminal_id: 't_o',
        agent_status: 'blocked', // cached offline alert must NOT pin above live work!
        machine: 'desktop',
        state: 'offline',
        git_branch: 'win-fix',
      }),
    ],
  });
  const queuedOnlyProj = makeProject({
    id: 4,
    name: 'Queued Only',
    queued_jobs: [
      { id: 10, project_id: 4, title: 'Build APK', status: 'queued', target_machine: 'macbook' },
    ],
  });
  const dormantIdleProj = makeProject({
    id: 5,
    name: 'Old Dormant',
    status: 'dormant',
  });
  const deadProj = makeProject({
    id: 6,
    name: 'Archived Dead',
    status: 'dead',
  });

  const all = [deadProj, dormantIdleProj, offlineProj, queuedOnlyProj, workingProj, blockedProj];

  it('Live filter includes live, cached-offline, and queued-only projects and pins needs-attention on top', () => {
    const out = filterAndSortFleetProjects(all, {
      filter: 'live',
      hostFilter: 'all',
      providerFilter: 'all',
      query: '',
      fleetMachines: MACHINES,
    });
    expect(out.map((p) => p.name)).toEqual([
      'Blocked Repo',
      'Working Personal',
      'Queued Only',
      'Windows Sleeping',
    ]);
    // Cached offline blocked does NOT count as live blocked.
    const offStats = projectLiveStats(offlineProj, MACHINES);
    expect(offStats.blocked).toBe(0);
    expect(offStats.cachedOfflineBlocked).toBe(1);
    expect(offStats.allOffline).toBe(true);
  });

  it('Active, All, and Unsorted filters match expected subsets', () => {
    const active = filterAndSortFleetProjects(all, {
      filter: 'active',
      hostFilter: 'all',
      providerFilter: 'all',
      query: '',
      fleetMachines: MACHINES,
    });
    expect(active.map((p) => p.name)).not.toContain('Old Dormant');
    expect(active.map((p) => p.name)).not.toContain('Archived Dead');

    const every = filterAndSortFleetProjects(all, {
      filter: 'all',
      hostFilter: 'all',
      providerFilter: 'all',
      query: '',
      fleetMachines: MACHINES,
    });
    expect(every[every.length - 1].name).toBe('Archived Dead');

    const unsorted = filterAndSortFleetProjects(all, {
      filter: 'unsorted',
      hostFilter: 'all',
      providerFilter: 'all',
      query: '',
      fleetMachines: MACHINES,
    });
    expect(unsorted).toEqual([]);
  });

  it('filters by host, provider, queued, and search query (including git branch)', () => {
    const miniOnly = filterAndSortFleetProjects(all, {
      filter: 'live',
      hostFilter: 'mini',
      providerFilter: 'all',
      query: '',
      fleetMachines: MACHINES,
    });
    expect(miniOnly.map((p) => p.name)).toEqual(['Working Personal']);

    const claudeOnly = filterAndSortFleetProjects(all, {
      filter: 'live',
      hostFilter: 'all',
      providerFilter: 'claude',
      query: '',
      fleetMachines: MACHINES,
    });
    expect(claudeOnly.map((p) => p.name)).toEqual(['Working Personal']);

    const queuedOnly = filterAndSortFleetProjects(all, {
      filter: 'live',
      hostFilter: 'all',
      providerFilter: 'queued',
      query: '',
      fleetMachines: MACHINES,
    });
    expect(queuedOnly.map((p) => p.name)).toEqual(['Queued Only']);

    const branchSearch = filterAndSortFleetProjects(all, {
      filter: 'live',
      hostFilter: 'all',
      providerFilter: 'all',
      query: 'win-fix',
      fleetMachines: MACHINES,
    });
    expect(branchSearch.map((p) => p.name)).toEqual(['Windows Sleeping']);
  });
});

describe('Phase 2B project host grouping & routing badges', () => {
  it('groups live tabs by computer, separates plain shells, and groups split tabs', () => {
    const panes: FleetPane[] = [
      makePane({ machine: 'desktop', terminal_id: 'd1', pane_id: 'w5:p1', bridge_pane_id: 'desktop/w5:p1', state: 'offline', tab_id: 'dt1', tab_label: 'Win Build' }),
      makePane({ machine: 'macbook', terminal_id: 'm1', pane_id: 'w3:p1', bridge_pane_id: 'w3:p1', tab_id: 'mt1', tab_label: 'Split View', provider: 'claude', agent_status: 'working' }),
      makePane({ machine: 'macbook', terminal_id: 'm2', pane_id: 'w3:p2', bridge_pane_id: 'w3:p2', tab_id: 'mt1', tab_label: 'Split View', provider: 'agy', agent_status: 'idle' }),
      makePane({ machine: 'macbook', terminal_id: 'm3', pane_id: 'w3:p3', bridge_pane_id: 'w3:p3', tab_id: 'mt2', tab_label: 'zsh', provider: 'shell', has_agent: false }),
    ];

    const groups = groupProjectPanesByHost(panes, MACHINES);
    expect(groups.map((g) => g.label)).toEqual(['MacBook', 'Windows']);
    expect(groups[0].offline).toBe(false);
    expect(groups[0].agentTabs).toHaveLength(1);
    expect(groups[0].agentTabs[0].panes).toHaveLength(2);
    expect(groups[0].shellPanes).toHaveLength(1);
    expect(groups[1].offline).toBe(true);
  });

  it('builds readable routing badges for personal and multi-host repo projects', () => {
    const personal = makeProject({
      routing: { project_kind: 'personal', preferred_machine: 'mini' },
    });
    const repo = makeProject({
      routing: { project_kind: 'repo' },
      checkouts: [
        { machine: 'desktop', path: 'C:/orcha' },
        { machine: 'macbook', path: '/Users/devesh/development/orcha' },
      ],
    });
    expect(projectRoutingBadge(personal, MACHINES)).toBe('Personal · Mac mini');
    expect(projectRoutingBadge(repo, MACHINES)).toBe('Repo · MacBook, Windows');
  });
});

describe('Phase 2B guarded pane I/O preconditions', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('extracts preconditions from pane.guard and respects freshest source precedence', () => {
    expect(buildPanePreconditions({})).toBeUndefined();

    const fromGuard = buildPanePreconditions({
      fleetPane: {
        terminal_id: 'term_fallback',
        guard: {
          expected_terminal_id: 'term_guard',
          expected_provider: 'claude',
          expected_agent_session_id: 'sess-g',
          expected_occupancy_seq: 4,
        },
      },
    });
    expect(fromGuard).toEqual({
      expected_terminal_id: 'term_guard',
      expected_provider: 'claude',
      expected_agent_session_id: 'sess-g',
      expected_occupancy_seq: 4,
    });

    const pre = buildPanePreconditions({
      fleetPane: { terminal_id: 'term_old', provider: 'claude', occupancy_seq: 1 },
      livePane: { terminal_id: 'term_mid', provider: 'codex', occupancy_seq: 2 },
      read: { terminal_id: 'term_new', provider: 'agy', occupancy_seq: 3, agent_session_id: 'sess-9' },
    });
    expect(pre).toEqual({
      expected_terminal_id: 'term_new',
      expected_provider: 'agy',
      expected_agent_session_id: 'sess-9',
      expected_occupancy_seq: 3,
    });
  });

  it('sends preconditions in bridge.send/keys/text and parses HTTP 409 occupant_changed code + body', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      if (calls.length === 2) {
        return new Response(
          JSON.stringify({
            error: 'occupant_changed',
            code: 'occupant_changed',
            reason: 'terminal_id changed (term_1 -> term_2)',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const settings = { ...DEFAULTS, bridgeUrl: 'http://127.0.0.1:17988', token: 'tok' };
    await bridge.send(settings, 'desktop/w5:p1', 'hello', false, {
      expected_terminal_id: 'term_1',
      expected_provider: 'Claude',
      expected_occupancy_seq: 2,
    });

    expect(calls[0].body).toEqual({
      text: 'hello',
      expected_terminal_id: 'term_1',
      expected_provider: 'claude',
      expected_occupancy_seq: 2,
    });

    await expect(
      bridge.keys(settings, 'desktop/w5:p1', ['Enter'], {
        expected_terminal_id: 'term_1',
        expected_occupancy_seq: 2,
      })
    ).rejects.toSatisfy((err: unknown) => {
      return (
        isOccupantChangedError(err) &&
        occupantChangedReason(err) === 'terminal_id changed (term_1 -> term_2)'
      );
    });
  });

  it('Audit B4: extracts session_id from HTTP runner pane listings and never blends two different occupants', () => {
    const runnerPane = extractOccupantFromPane({
      pane_id: 'desktop/w5:p1',
      machine: 'desktop',
      workspace_id: 'w5',
      label: 'runner pane',
      cwd: 'C:/orcha',
      agent_status: 'working',
      terminal_id: 'term_win_7',
      provider: 'claude',
      session_id: 'runner-sess-99',
    });
    expect(runnerPane).toEqual({
      terminal_id: 'term_win_7',
      provider: 'claude',
      agent_session_id: 'runner-sess-99',
      occupancy_seq: undefined,
      has_agent: undefined,
      source: 'pane',
    });

    // Must NOT leak agent_session_id or occupancy_seq from a stale occupant onto a new occupant.
    const pre = buildPanePreconditions({
      livePane: {
        terminal_id: 'term_new_shell',
        provider: 'shell',
        has_agent: false,
      },
      fleetPane: {
        terminal_id: 'term_old_claude',
        provider: 'claude',
        agent_session_id: 'stale-claude-sess',
        occupancy_seq: 1,
      },
    });
    expect(pre).toEqual({
      expected_terminal_id: 'term_new_shell',
      expected_provider: 'shell',
    });

    // resolveConsistentOccupant flags disagreement between two snapshots.
    const check = resolveConsistentOccupant([
      runnerPane,
      {
        terminal_id: 'term_other',
        provider: 'claude',
        agent_session_id: 'other-sess',
        source: 'fleet',
      },
    ]);
    expect(check.ok).toBe(false);
    expect(occupantChanged(runnerPane!, { ...runnerPane!, agent_session_id: 'different' })).toContain(
      'agent_session_id changed'
    );
  });

  it('Audit B4: fleetPaneIndex never indexes remote panes by bare pane_id (no cross-host collisions)', () => {
    app.setFleet({
      generated_at: '2026-12-27T14:00:00Z',
      hub_machine: 'mini',
      passive: false,
      totals: { working: 0, blocked: 0, queued: 0 },
      machines: [
        { machine: 'mini', config_name: 'local', is_hub: true, reachable: true },
        { machine: 'desktop', config_name: 'desktop', reachable: true },
      ],
      projects: [
        makeProject({
          id: 9,
          panes: [
            makePane({
              machine: 'desktop',
              terminal_id: 'term_win',
              pane_id: 'w2:p1',
              bridge_pane_id: 'desktop/w2:p1',
            }),
          ],
        }),
      ],
      unsorted_workspaces: [],
    });

    expect(app.fleetPaneFor('desktop/w2:p1')?.terminal_id).toBe('term_win');
    // Bare local `w2:p1` must NOT collide with remote `desktop/w2:p1`!
    expect(app.fleetPaneFor('w2:p1')).toBeUndefined();
    app.fleet = null;
  });

  it('Audit Section 3: passes all GET /projtrack/fleet query params, GET /projtrack/sync/pane, and parses large (>600 byte) 409 JSON without truncation', async () => {
    const urls: string[] = [];
    const padding = 'x'.repeat(900);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/send')) {
        return new Response(
          JSON.stringify({
            error: 'occupant_changed',
            detail_pad: padding,
            code: 'occupant_changed',
            reason: 'provider changed (claude -> codex)',
            actual: { pane_id: 'w2:p1', terminal_id: 'term_2', occupancy_seq: 4 },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ found: true, pane: null, projects: [], machines: [], unsorted_workspaces: [], totals: { working: 0, blocked: 0, queued: 0 }, generated_at: '2026-12-27T14:00:00Z' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const settings = { ...DEFAULTS, bridgeUrl: 'http://127.0.0.1:17988', token: 'tok' };
    await projtrack.fleet(settings, {
      status: 'active',
      machine: 'mini',
      includeIgnored: true,
      historyLimit: 50,
    });
    expect(urls[0]).toBe(
      'http://127.0.0.1:17988/projtrack/fleet?status=active&machine=mini&include_ignored=1&history_limit=50'
    );

    await projtrack.syncPane(settings, {
      machine: 'desktop',
      paneId: 'w5:p1',
      terminalId: 'term_9',
    });
    expect(urls[1]).toBe(
      'http://127.0.0.1:17988/projtrack/sync/pane?machine=desktop&pane_id=w5%3Ap1&terminal_id=term_9'
    );

    await expect(
      bridge.send(settings, 'w2:p1', 'hi', false, { expected_terminal_id: 'term_1' })
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ApiError &&
        err.status === 409 &&
        err.code === 'occupant_changed' &&
        occupantChangedReason(err) === 'provider changed (claude -> codex)'
      );
    });
  });

  it('Audit v2 Section 5/6: handles HTTP 501 guarded_io_unsupported, Phase 2A /read identity fields, and routing client_op_id', async () => {
    const readOcc = extractOccupantFromRead({
      pane_id: 'w5:p7',
      machine: 'local',
      agent_status: 'idle',
      terminal_id: 'term_read_1',
      provider: 'agy',
      has_agent: true,
      agent_session_id: 'sess-read-1',
      agent_name: 'agy-w5-p7',
      occupancy_seq: 2,
      read_at: '2026-12-27T18:00:00Z',
      text: 'ok',
    });
    expect(readOcc).toEqual({
      terminal_id: 'term_read_1',
      provider: 'agy',
      agent_session_id: 'sess-read-1',
      occupancy_seq: 2,
      has_agent: true,
      source: 'read',
    });

    const err501 = new ApiError('HTTP 501: guarded_io_unsupported', 501, 'guarded_io_unsupported', {
      error: 'guarded_io_unsupported',
      code: 'guarded_io_unsupported',
      reason: 'guarded shell commands cannot be atomically enforced',
    });
    expect(isGuardedIoUnsupportedError(err501)).toBe(true);
    expect(guardedIoUnsupportedReason(err501)).toBe(
      'guarded shell commands cannot be atomically enforced'
    );
    expect(isGuardedIoUnsupportedError(new ApiError('HTTP 409', 409))).toBe(false);

    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          ok: true,
          project_id: 20,
          routing: { project_kind: 'personal', preferred_machine: 'mini', name_locked: true },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const settings = { ...DEFAULTS, bridgeUrl: 'http://127.0.0.1:17988', token: 'tok' };
    const res = await projtrack.updateProjectRouting(settings, 20, {
      project_kind: 'personal',
      preferred_machine: 'mini',
      name_locked: true,
      client_op_id: 'op-route-1',
    });
    expect(res.ok).toBe(true);
    expect(bodies[0]).toEqual({
      project_kind: 'personal',
      preferred_machine: 'mini',
      name_locked: true,
      client_op_id: 'op-route-1',
    });
  });

  it('Audit v3 A2 & Section 5: rejects incomplete guards without durable agent_session_id and types PATCH/addNote/create-project responses accurately', async () => {
    expect(
      isOccupantGuardComplete({
        terminal_id: 'term_1',
        provider: 'claude',
        agent_session_id: null,
        occupancy_seq: 1,
        source: 'fleet',
      })
    ).toBe(false);
    expect(
      occupantGuardIncompleteReason({
        terminal_id: 'term_1',
        provider: 'claude',
        agent_session_id: null,
        occupancy_seq: 1,
        source: 'fleet',
      })
    ).toContain('Missing durable agent session ID');

    expect(
      isOccupantGuardComplete({
        terminal_id: 'term_1',
        provider: 'claude',
        agent_session_id: 'sess-123',
        occupancy_seq: 1,
        source: 'fleet',
      })
    ).toBe(true);

    // Verify response types match exact backend payloads (no phantom tasks/events/timestamps).
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/workspaces/create-project')) {
        return new Response(
          JSON.stringify({
            ok: true,
            action: 'create_project',
            project: {
              id: 24,
              name: 'Home Lab Sensors',
              description: '',
              status: 'active',
              routing: { project_kind: 'personal', preferred_machine: 'mini', name_locked: true },
            },
            workspace: {
              binding_id: 25,
              machine: 'mini',
              workspace_id: 'w9',
              generation: 1,
              role: 'project',
              project_id: 24,
              label: 'Home Lab Sensors',
              tab_count: 1,
              pane_count: 1,
              state: 'live',
              panes: [],
            },
            panes_updated: 1,
            alias_added: true,
          }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith('/events')) {
        return new Response(
          JSON.stringify({ id: 9, task_id: 55, note: 'checked', created_at: '2026-12-27T18:20:00Z' }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          id: 55,
          project_id: 1,
          title: 't',
          status: 'done',
          session_ref: '',
          result_summary: '',
          created_at: '2026-12-27T10:00:00Z',
          updated_at: '2026-12-27T18:20:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const settings = { ...DEFAULTS, bridgeUrl: 'http://127.0.0.1:17988', token: 'tok' };
    const created = await projtrack.createProjectFromWorkspace(settings, {
      binding_id: 25,
      name: 'Home Lab Sensors',
    });
    expect(created.project.id).toBe(24);
    expect(created.project.routing?.project_kind).toBe('personal');

    const note = await projtrack.addNote(settings, 55, 'checked');
    expect(note.note).toBe('checked');
    expect(note.task_id).toBe(55);

    const updatedTask = await projtrack.setTaskStatus(settings, 55, 'done');
    expect(updatedTask.status).toBe('done');
  });
});

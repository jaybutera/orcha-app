// Pure helpers for the Unified Fleet view (Phase 2B), Project Detail grouping,
// offline host rendering, and guarded pane I/O precondition extraction.

import { relativeTime } from './format';
import { LOCAL, machineLabel } from './pane-id';
import type {
  FleetMachine,
  FleetPane,
  FleetProject,
  FleetQueuedJob,
  FleetWorkspace,
  Machine,
  Pane,
  PanePreconditions,
  PaneRead,
} from './types';

export type FleetFilter = 'live' | 'active' | 'all' | 'unsorted';
export type ProviderFilter = 'all' | 'agents' | 'agy' | 'claude' | 'codex' | 'shell' | 'queued';

const HOST_ORDER: Record<string, number> = {
  macbook: 0,
  mini: 1,
  desktop: 2,
};

const PANE_STATUS_RANK: Record<string, number> = {
  blocked: 0,
  working: 1,
  done: 2,
  idle: 3,
  unknown: 4,
};

const KNOWN_HOSTS: Record<string, string> = {
  macbook: 'MacBook',
  mini: 'Mac mini',
  desktop: 'Windows',
};

export function hostOrderRank(machine: string): number {
  const key = machine.toLowerCase();
  return key in HOST_ORDER ? HOST_ORDER[key] : 50;
}

export function fleetMachineLabel(
  machine: string,
  fleetMachines: readonly FleetMachine[] = [],
  bridgeMachines: readonly Machine[] = []
): string {
  const fm = fleetMachines.find((m) => m.machine === machine || m.config_name === machine);
  if (fm?.label && KNOWN_HOSTS[fm.label.toLowerCase()]) return KNOWN_HOSTS[fm.label.toLowerCase()];
  if (fm?.label) return fm.label;
  if (KNOWN_HOSTS[machine.toLowerCase()]) return KNOWN_HOSTS[machine.toLowerCase()];
  if (machine === LOCAL) return machineLabel(LOCAL, bridgeMachines);
  return machineLabel(machine, bridgeMachines);
}

export function isMachineOffline(
  machine: string,
  fleetMachines: readonly FleetMachine[] = [],
  bridgeMachines: readonly Machine[] = []
): boolean {
  const fm = fleetMachines.find((m) => m.machine === machine || m.config_name === machine);
  if (fm) return fm.reachable === false;
  const bm = bridgeMachines.find((m) => m.name === machine || m.label === machine);
  if (bm) return bm.reachable === false;
  return false;
}

export function offlineSinceLabel(m: FleetMachine, now = Date.now()): string {
  const stamp = m.last_transport_ok_at || m.last_complete_snapshot_at || m.updated_at;
  if (!stamp) return 'offline';
  const rel = relativeTime(stamp, now);
  if (!rel || rel === 'just now') return 'offline';
  // Keep compact pill wording: "offline 3h" or "offline 14 min"
  const compact = rel
    .replace(/\s+ago$/, '')
    .replace(/\s+h(?:r|rs)?$/, 'h')
    .replace(/\s+min$/, 'm');
  return `offline ${compact}`;
}

export function paneProviderKey(
  pane: Pick<FleetPane, 'provider' | 'has_agent'>
): 'agy' | 'claude' | 'codex' | 'shell' | 'unknown' {
  const p = (pane.provider ?? '').toLowerCase();
  if (p === 'agy' || p === 'claude' || p === 'codex' || p === 'shell') return p;
  if (pane.has_agent === false) return 'shell';
  return 'unknown';
}

export function paneProviderLabel(pane: Pick<FleetPane, 'provider' | 'has_agent'>): string {
  const key = paneProviderKey(pane);
  if (key === 'agy') return 'AGY';
  if (key === 'claude') return 'Claude';
  if (key === 'codex') return 'Codex';
  if (key === 'shell') return 'Shell';
  return '';
}

export function isShellPane(pane: Pick<FleetPane, 'provider' | 'has_agent'>): boolean {
  return paneProviderKey(pane) === 'shell';
}

export function isPaneOffline(
  pane: Pick<FleetPane, 'state' | 'machine'>,
  fleetMachines: readonly FleetMachine[] = [],
  bridgeMachines: readonly Machine[] = []
): boolean {
  return pane.state === 'offline' || isMachineOffline(pane.machine, fleetMachines, bridgeMachines);
}

export function paneDisplayTitle(pane: FleetPane): string {
  const tab = pane.tab_label?.trim();
  if (tab) return tab;
  const taskTitle = pane.task?.title?.trim();
  if (taskTitle) return taskTitle;
  const ws = pane.workspace_label?.trim();
  if (ws) return ws;
  return pane.pane_id;
}

export function paneRepoLabel(pane: Pick<FleetPane, 'repo_slug' | 'cwd'>): string {
  if (pane.repo_slug?.trim()) return pane.repo_slug.trim();
  const parts = (pane.cwd ?? '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function orderedFleetMachines(
  fleetMachines: readonly FleetMachine[],
  projects: readonly FleetProject[] = [],
  unsorted: readonly FleetWorkspace[] = []
): FleetMachine[] {
  const byName = new Map<string, FleetMachine>();
  for (const m of fleetMachines) {
    byName.set(m.machine, m);
  }
  const addSynthetic = (machine: string, state: 'live' | 'offline') => {
    if (!machine || byName.has(machine)) return;
    byName.set(machine, { machine, reachable: state !== 'offline' });
  };
  for (const p of projects) {
    for (const pane of p.panes ?? []) addSynthetic(pane.machine, pane.state);
  }
  for (const w of unsorted) {
    addSynthetic(w.machine, w.state);
  }
  return [...byName.values()].sort(
    (a, b) => hostOrderRank(a.machine) - hostOrderRank(b.machine) || a.machine.localeCompare(b.machine)
  );
}

export function projectCheckouts(project: FleetProject) {
  return project.routing?.checkouts ?? project.checkouts ?? [];
}

export function workspaceSuggestion(ws: FleetWorkspace): {
  projectId: number | null;
  projectName: string;
  reason: string;
} {
  const projectId = ws.suggestion?.project_id ?? ws.suggested_project_id ?? null;
  const projectName = ws.suggestion?.project_name ?? ws.suggested_project_name ?? '';
  const reason = ws.suggestion?.reason ?? ws.suggestion_reason ?? '';
  return { projectId, projectName, reason };
}

export function projectHosts(project: FleetProject): string[] {
  const hosts = new Set<string>();
  for (const h of project.hosts ?? []) if (h) hosts.add(h);
  for (const p of project.panes ?? []) if (p.machine) hosts.add(p.machine);
  for (const w of project.workspaces ?? []) if (w.machine) hosts.add(w.machine);
  for (const c of projectCheckouts(project)) if (c.machine) hosts.add(c.machine);
  return [...hosts].sort((a, b) => hostOrderRank(a) - hostOrderRank(b) || a.localeCompare(b));
}

export function activeQueuedJobs(project: FleetProject): FleetQueuedJob[] {
  return (project.queued_jobs ?? []).filter((j) => j.status === 'queued' || j.status === 'claimed');
}

export interface ProjectLiveStats {
  totalPanes: number;
  livePanes: number;
  offlinePanes: number;
  working: number;
  blocked: number;
  cachedOfflineBlocked: number;
  shells: number;
  queued: number;
  unlinkedRunning: number;
  staleQueued: number;
  allOffline: boolean;
  hasLiveSignal: boolean;
}

export function projectLiveStats(
  project: FleetProject,
  fleetMachines: readonly FleetMachine[] = []
): ProjectLiveStats {
  const panes = project.panes ?? [];
  let livePanes = 0;
  let offlinePanes = 0;
  let working = 0;
  let blocked = 0;
  let cachedOfflineBlocked = 0;
  let shells = 0;

  for (const p of panes) {
    const offline = isPaneOffline(p, fleetMachines);
    if (isShellPane(p)) shells += 1;
    if (offline) {
      offlinePanes += 1;
      if (p.agent_status === 'blocked') cachedOfflineBlocked += 1;
    } else {
      livePanes += 1;
      if (p.agent_status === 'working') working += 1;
      else if (p.agent_status === 'blocked') blocked += 1;
    }
  }

  const queuedJobs = activeQueuedJobs(project).length;
  const queuedTasks = project.queued_tasks?.length ?? 0;
  const queued =
    project.queued_jobs !== undefined || project.queued_tasks !== undefined
      ? queuedJobs + queuedTasks
      : project.counts?.queued !== undefined
        ? project.counts.queued
        : project.counts?.queued_jobs !== undefined || project.counts?.queued_tasks !== undefined
          ? (project.counts?.queued_jobs ?? 0) + (project.counts?.queued_tasks ?? 0)
          : (project.task_counts?.queued ?? 0);

  const unlinkedRunning =
    project.unlinked_running_tasks?.length ??
    project.counts?.unlinked_running_tasks ??
    project.counts?.unlinked_running ??
    0;
  const staleQueued =
    project.stale_queued_jobs?.length ?? project.counts?.stale_queued_jobs ?? 0;
  const allOffline = panes.length > 0 && livePanes === 0;
  const hasLiveSignal =
    panes.length > 0 || queued > 0 || unlinkedRunning > 0 || staleQueued > 0;

  return {
    totalPanes: panes.length,
    livePanes,
    offlinePanes,
    working,
    blocked,
    cachedOfflineBlocked,
    shells,
    queued,
    unlinkedRunning,
    staleQueued,
    allOffline,
    hasLiveSignal,
  };
}

export function sortPanesForDisplay(
  panes: readonly FleetPane[],
  fleetMachines: readonly FleetMachine[] = []
): FleetPane[] {
  return [...panes].sort((a, b) => {
    const offA = isPaneOffline(a, fleetMachines) ? 1 : 0;
    const offB = isPaneOffline(b, fleetMachines) ? 1 : 0;
    if (offA !== offB) return offA - offB;

    const shellA = isShellPane(a) ? 1 : 0;
    const shellB = isShellPane(b) ? 1 : 0;
    if (shellA !== shellB) return shellA - shellB;

    const rankA = PANE_STATUS_RANK[a.agent_status] ?? 9;
    const rankB = PANE_STATUS_RANK[b.agent_status] ?? 9;
    if (rankA !== rankB) return rankA - rankB;

    const hostDiff = hostOrderRank(a.machine) - hostOrderRank(b.machine);
    if (hostDiff !== 0) return hostDiff;

    return paneDisplayTitle(a).localeCompare(paneDisplayTitle(b));
  });
}

export function paneMatchesFilters(
  pane: FleetPane,
  hostFilter: string,
  providerFilter: ProviderFilter
): boolean {
  if (hostFilter !== 'all' && pane.machine !== hostFilter) return false;
  if (providerFilter === 'all' || providerFilter === 'queued') return true;
  if (providerFilter === 'agents') return !isShellPane(pane);
  return paneProviderKey(pane) === providerFilter;
}

export function filteredProjectPanes(
  project: FleetProject,
  hostFilter: string,
  providerFilter: ProviderFilter,
  fleetMachines: readonly FleetMachine[] = []
): FleetPane[] {
  const matched = (project.panes ?? []).filter((p) =>
    paneMatchesFilters(p, hostFilter, providerFilter)
  );
  return sortPanesForDisplay(matched, fleetMachines);
}

export function projectMatchesQuery(project: FleetProject, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const parts: string[] = [project.name, project.description ?? ''];
  for (const h of projectHosts(project)) parts.push(h, KNOWN_HOSTS[h] ?? '');
  for (const w of project.workspaces ?? []) parts.push(w.label, w.workspace_id);
  for (const p of project.panes ?? []) {
    parts.push(
      p.tab_label ?? '',
      p.workspace_label,
      p.pane_id,
      p.bridge_pane_id,
      p.git_branch ?? '',
      p.repo_slug ?? '',
      p.cwd,
      paneProviderLabel(p),
      p.task?.title ?? ''
    );
  }
  for (const j of project.queued_jobs ?? []) parts.push(j.title);
  for (const t of project.unlinked_running_tasks ?? []) parts.push(t.title);
  return parts.join(' ').toLowerCase().includes(normalizedQuery);
}

export function workspaceMatchesFilters(
  ws: FleetWorkspace,
  hostFilter: string,
  providerFilter: ProviderFilter,
  normalizedQuery: string
): boolean {
  if (hostFilter !== 'all' && ws.machine !== hostFilter) return false;
  if (providerFilter === 'queued') return false;
  if (providerFilter !== 'all') {
    const anyPane = (ws.panes ?? []).some((p) => paneMatchesFilters(p, hostFilter, providerFilter));
    if (!anyPane) return false;
  }
  if (!normalizedQuery) return true;
  const sug = workspaceSuggestion(ws);
  const parts: string[] = [
    ws.label,
    ws.workspace_id,
    ws.machine,
    KNOWN_HOSTS[ws.machine] ?? '',
    sug.projectName,
    sug.reason,
  ];
  for (const p of ws.panes ?? []) {
    parts.push(
      p.tab_label ?? '',
      p.pane_id,
      p.git_branch ?? '',
      p.repo_slug ?? '',
      p.cwd,
      paneProviderLabel(p)
    );
  }
  return parts.join(' ').toLowerCase().includes(normalizedQuery);
}

export function filterAndSortFleetProjects(
  projects: readonly FleetProject[],
  opts: {
    filter: FleetFilter;
    hostFilter: string;
    providerFilter: ProviderFilter;
    query: string;
    fleetMachines?: readonly FleetMachine[];
  }
): FleetProject[] {
  const { filter, hostFilter, providerFilter, fleetMachines = [] } = opts;
  const q = opts.query.trim().toLowerCase();
  if (filter === 'unsorted') return [];

  const matched = projects.filter((p) => {
    const stats = projectLiveStats(p, fleetMachines);

    // Search searches across all non-dead projects (or all when filter === 'all')
    if (!q) {
      if (filter === 'live' && !stats.hasLiveSignal) return false;
      if (filter === 'active') {
        if (p.status !== 'active' && !stats.hasLiveSignal) return false;
      }
    } else if (filter !== 'all' && p.status === 'dead' && !stats.hasLiveSignal) {
      return false;
    }

    if (hostFilter !== 'all') {
      const hasHostPane = (p.panes ?? []).some((pane) => pane.machine === hostFilter);
      const hasHostCheckout = projectCheckouts(p).some((c) => c.machine === hostFilter);
      const preferredMatch =
        (p.routing?.preferred_machine ?? p.preferred_machine) === hostFilter;
      if (!hasHostPane && !hasHostCheckout && !preferredMatch) return false;
    }

    if (providerFilter === 'queued') {
      if (stats.queued === 0 && stats.staleQueued === 0) return false;
    } else if (providerFilter !== 'all') {
      const anyPane = (p.panes ?? []).some((pane) =>
        paneMatchesFilters(pane, hostFilter, providerFilter)
      );
      if (!anyPane) return false;
    }

    return projectMatchesQuery(p, q);
  });

  return matched.sort((a, b) => {
    const sa = projectLiveStats(a, fleetMachines);
    const sb = projectLiveStats(b, fleetMachines);

    // Dead projects always sink to the bottom in 'all' view (unless they somehow have live panes).
    if (filter === 'all') {
      const deadA = a.status === 'dead' && !sa.hasLiveSignal ? 1 : 0;
      const deadB = b.status === 'dead' && !sb.hasLiveSignal ? 1 : 0;
      if (deadA !== deadB) return deadA - deadB;
    }

    const rank = (s: ProjectLiveStats) => {
      if (s.blocked > 0) return 0; // Needs attention pinned on top!
      if (s.working > 0) return 1;
      if (s.unlinkedRunning > 0 || s.staleQueued > 0) return 2;
      if (s.livePanes > 0) return 3;
      if (s.queued > 0) return 4;
      if (s.offlinePanes > 0) return 5; // Cached offline dimmed below live work
      return 6;
    };

    const ra = rank(sa);
    const rb = rank(sb);
    if (ra !== rb) return ra - rb;

    if (sa.blocked !== sb.blocked) return sb.blocked - sa.blocked;
    if (sa.working !== sb.working) return sb.working - sa.working;

    const tsA = Date.parse(a.routing?.last_live_activity_at || a.last_activity || a.updated_at || '') || 0;
    const tsB = Date.parse(b.routing?.last_live_activity_at || b.last_activity || b.updated_at || '') || 0;
    if (tsA !== tsB) return tsB - tsA;
    return a.name.localeCompare(b.name);
  });
}

export interface HostTabGroup {
  tabKey: string;
  tabLabel: string;
  workspaceLabel: string;
  panes: FleetPane[];
}

export interface ProjectHostPaneGroup {
  machine: string;
  label: string;
  offline: boolean;
  offlineNote: string;
  agentPanes: FleetPane[];
  agentTabs: HostTabGroup[];
  shellPanes: FleetPane[];
  totalPanes: number;
}

export function groupProjectPanesByHost(
  panes: readonly FleetPane[],
  fleetMachines: readonly FleetMachine[] = [],
  bridgeMachines: readonly Machine[] = []
): ProjectHostPaneGroup[] {
  const byMachine = new Map<string, FleetPane[]>();
  for (const p of panes) {
    const list = byMachine.get(p.machine) ?? [];
    list.push(p);
    byMachine.set(p.machine, list);
  }

  const machinesOrdered = [...byMachine.keys()].sort(
    (a, b) => hostOrderRank(a) - hostOrderRank(b) || a.localeCompare(b)
  );

  return machinesOrdered.map((machine) => {
    const raw = sortPanesForDisplay(byMachine.get(machine) ?? [], fleetMachines);
    const fm = fleetMachines.find((m) => m.machine === machine);
    const offline =
      isMachineOffline(machine, fleetMachines, bridgeMachines) ||
      (raw.length > 0 && raw.every((p) => p.state === 'offline'));
    const offlineNote = offline && fm ? offlineSinceLabel(fm) : offline ? 'offline' : '';

    const agentPanes = raw.filter((p) => !isShellPane(p));
    const shellPanes = raw.filter((p) => isShellPane(p));

    // Group split panes sharing the same non-null tab_id under one tab header.
    const tabMap = new Map<string, HostTabGroup>();
    for (const p of agentPanes) {
      const tabKey = p.tab_id ? `${p.workspace_id}::${p.tab_id}` : `pane::${p.terminal_id || p.pane_id}`;
      let group = tabMap.get(tabKey);
      if (!group) {
        group = {
          tabKey,
          tabLabel: paneDisplayTitle(p),
          workspaceLabel: p.workspace_label,
          panes: [],
        };
        tabMap.set(tabKey, group);
      }
      group.panes.push(p);
    }

    return {
      machine,
      label: fleetMachineLabel(machine, fleetMachines, bridgeMachines),
      offline,
      offlineNote,
      agentPanes,
      agentTabs: [...tabMap.values()],
      shellPanes,
      totalPanes: raw.length,
    };
  });
}

export function projectRoutingBadge(
  project: FleetProject,
  fleetMachines: readonly FleetMachine[] = [],
  bridgeMachines: readonly Machine[] = []
): string {
  const kind = project.routing?.project_kind ?? project.project_kind;
  const preferred = project.routing?.preferred_machine ?? project.preferred_machine;
  const checkouts = projectCheckouts(project);

  if (kind === 'personal') {
    const host = fleetMachineLabel(preferred || 'mini', fleetMachines, bridgeMachines);
    return `Personal · ${host}`;
  }
  if (kind === 'repo') {
    const hosts = [...new Set(checkouts.map((c) => c.machine))];
    if (hosts.length > 0) {
      hosts.sort((a, b) => hostOrderRank(a) - hostOrderRank(b));
      const names = hosts.map((h) => fleetMachineLabel(h, fleetMachines, bridgeMachines)).join(', ');
      return `Repo · ${names}`;
    }
    if (preferred) {
      return `Repo · ${fleetMachineLabel(preferred, fleetMachines, bridgeMachines)}`;
    }
    return 'Repo';
  }
  return '';
}

/**
 * Extract guarded-I/O preconditions from the freshest known occupant metadata.
 * Returns `undefined` when no occupant metadata is known (e.g. legacy hubs).
 */
export function buildPanePreconditions(sources: {
  read?: Partial<PaneRead> | null;
  livePane?: Partial<Pane> | null;
  fleetPane?: Partial<FleetPane> | null;
}): PanePreconditions | undefined {
  const guard = sources.fleetPane?.guard ?? null;
  const terminal_id =
    sources.read?.terminal_id ||
    sources.livePane?.terminal_id ||
    guard?.expected_terminal_id ||
    sources.fleetPane?.terminal_id ||
    undefined;
  const provider =
    sources.read?.provider ||
    sources.livePane?.provider ||
    guard?.expected_provider ||
    sources.fleetPane?.provider ||
    undefined;
  const agent_session_id =
    sources.read?.agent_session_id ||
    sources.livePane?.agent_session_id ||
    guard?.expected_agent_session_id ||
    sources.fleetPane?.agent_session_id ||
    undefined;
  const occupancy_seq =
    sources.read?.occupancy_seq ??
    sources.livePane?.occupancy_seq ??
    guard?.expected_occupancy_seq ??
    sources.fleetPane?.occupancy_seq;

  const pre: PanePreconditions = {};
  if (terminal_id) pre.expected_terminal_id = terminal_id;
  if (provider) pre.expected_provider = provider;
  if (agent_session_id) pre.expected_agent_session_id = agent_session_id;
  if (typeof occupancy_seq === 'number' && Number.isFinite(occupancy_seq)) {
    pre.expected_occupancy_seq = occupancy_seq;
  }

  return Object.keys(pre).length > 0 ? pre : undefined;
}

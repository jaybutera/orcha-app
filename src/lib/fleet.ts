// Pure helpers for the Unified Fleet view (Phase 2B), Project Detail grouping,
// offline host rendering, and guarded pane I/O precondition extraction.

import { relativeTime } from './format';
import { LOCAL, machineLabel } from './pane-id';
import type {
  FleetMachine,
  FleetPane,
  FleetProject,
  FleetQueuedJob,
  FleetResponse,
  FleetWorkspace,
  LoopAction,
  LoopKind,
  LoopPriority,
  LoopState,
  Machine,
  OpenLoop,
  Pane,
  PanePreconditions,
  PaneRead,
  SyncPaneRecord,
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
 * Coherent occupant identity for a single pane observation.
 *
 * Unlike field-by-field blending across multiple polls, every field on a
 * `PaneOccupant` belongs to ONE verified occupant so a draft composed for
 * terminal A can never silently inherit terminal B's guard fields (Audit B1/B4).
 */
export interface PaneOccupant {
  terminal_id: string;
  provider: string;
  agent_session_id: string | null;
  occupancy_seq?: number;
  has_agent?: boolean;
  source: 'read' | 'pane' | 'sync' | 'fleet' | 'live' | 'loop';
}

function normStr(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normProvider(value: string | null | undefined, hasAgent?: boolean): string {
  const p = normStr(value).toLowerCase();
  if (p) return p;
  if (hasAgent === false) return 'shell';
  return '';
}

function normSessionId(
  agentSessionId: string | null | undefined,
  sessionId?: string | null | undefined
): string | null {
  const s = normStr(agentSessionId) || normStr(sessionId);
  return s || null;
}

function normOccupancySeq(seq: number | null | undefined): number | undefined {
  return typeof seq === 'number' && Number.isInteger(seq) && seq >= 1 ? seq : undefined;
}

export function extractOccupantFromRead(read?: Partial<PaneRead> | null): PaneOccupant | null {
  if (!read) return null;
  const terminal_id = normStr(read.terminal_id);
  if (!terminal_id) return null;
  return {
    terminal_id,
    provider: normProvider(read.provider, read.has_agent),
    agent_session_id: normSessionId(read.agent_session_id, read.session_id),
    occupancy_seq: normOccupancySeq(read.occupancy_seq),
    has_agent: read.has_agent,
    source: 'read',
  };
}

export function extractOccupantFromPane(
  pane?: Partial<Pane> | null,
  source: 'pane' | 'live' = 'pane'
): PaneOccupant | null {
  if (!pane) return null;
  const terminal_id = normStr(pane.terminal_id);
  if (!terminal_id) return null;
  return {
    terminal_id,
    provider: normProvider(pane.provider, pane.has_agent),
    agent_session_id: normSessionId(pane.agent_session_id, pane.session_id),
    occupancy_seq: normOccupancySeq(pane.occupancy_seq),
    has_agent: pane.has_agent,
    source,
  };
}

export function extractOccupantFromSyncPane(
  pane?: Partial<SyncPaneRecord> | null
): PaneOccupant | null {
  if (!pane) return null;
  const terminal_id = normStr(pane.terminal_id);
  if (!terminal_id) return null;
  return {
    terminal_id,
    provider: normProvider(pane.provider, pane.has_agent),
    agent_session_id: normSessionId(pane.agent_session_id),
    occupancy_seq: normOccupancySeq(pane.occupancy_seq),
    has_agent: pane.has_agent,
    source: 'sync',
  };
}

export function extractOccupantFromFleetPane(
  pane?: Partial<FleetPane> | null
): PaneOccupant | null {
  if (!pane) return null;
  const guard = pane.guard ?? null;
  const terminal_id = normStr(guard?.expected_terminal_id) || normStr(pane.terminal_id);
  if (!terminal_id) return null;
  const provider =
    normProvider(guard?.expected_provider) || normProvider(pane.provider, pane.has_agent);
  const agent_session_id = normSessionId(
    guard?.expected_agent_session_id ?? pane.agent_session_id,
    pane.session_id
  );
  const occupancy_seq = normOccupancySeq(guard?.expected_occupancy_seq ?? pane.occupancy_seq);
  return {
    terminal_id,
    provider,
    agent_session_id,
    occupancy_seq,
    has_agent: pane.has_agent,
    source: 'fleet',
  };
}

/**
 * Compare two occupant snapshots. Returns a human-readable mismatch reason when
 * any identity field differs, or `null` when both describe the exact same occupant.
 */
export function occupantChanged(
  expected: PaneOccupant,
  observed: PaneOccupant
): string | null {
  if (expected.terminal_id !== observed.terminal_id) {
    return `terminal_id changed (${expected.terminal_id} -> ${observed.terminal_id})`;
  }
  if (expected.provider && observed.provider && expected.provider !== observed.provider) {
    return `provider changed (${expected.provider} -> ${observed.provider})`;
  }
  if (
    (expected.agent_session_id || observed.agent_session_id) &&
    expected.agent_session_id !== observed.agent_session_id
  ) {
    return `agent_session_id changed (${expected.agent_session_id ?? 'none'} -> ${observed.agent_session_id ?? 'none'})`;
  }
  if (
    expected.occupancy_seq !== undefined &&
    observed.occupancy_seq !== undefined &&
    expected.occupancy_seq !== observed.occupancy_seq
  ) {
    return `occupancy_seq changed (${expected.occupancy_seq} -> ${observed.occupancy_seq})`;
  }
  return null;
}

/**
 * Combine multiple snapshots ONLY when every present snapshot agrees on the same
 * occupant. Returns `{ ok: true, occupant }` when consistent, or `{ ok: false, reason }`
 * when two sources disagree (e.g. stale Fleet cache vs live `/panes/:id`).
 */
export function resolveConsistentOccupant(
  candidates: readonly (PaneOccupant | null | undefined)[]
): { ok: true; occupant: PaneOccupant | null } | { ok: false; reason: string } {
  const present = candidates.filter((c): c is PaneOccupant => c != null);
  if (present.length === 0) return { ok: true, occupant: null };

  const primary = present[0];
  let provider = primary.provider;
  let agent_session_id = primary.agent_session_id;
  let occupancy_seq = primary.occupancy_seq;
  let has_agent = primary.has_agent;

  for (let i = 1; i < present.length; i += 1) {
    const other = present[i];
    const diff = occupantChanged(
      {
        ...primary,
        provider,
        agent_session_id,
        occupancy_seq,
      },
      other
    );
    if (diff) return { ok: false, reason: diff };
    if (!provider && other.provider) provider = other.provider;
    if (!agent_session_id && other.agent_session_id) agent_session_id = other.agent_session_id;
    if (occupancy_seq === undefined && other.occupancy_seq !== undefined) {
      occupancy_seq = other.occupancy_seq;
    }
    if (has_agent === undefined && other.has_agent !== undefined) has_agent = other.has_agent;
  }

  return {
    ok: true,
    occupant: {
      terminal_id: primary.terminal_id,
      provider,
      agent_session_id,
      occupancy_seq,
      has_agent,
      source: primary.source,
    },
  };
}

/**
 * Returns a human-readable reason when a pinned occupant lacks a complete
 * durable guard identity for guarded pane writes (Audit v3 A2).
 *
 * A durable `agent_session_id` is mandatory for guarded writes so a replacement
 * agent sharing the same `terminal_id` can never receive a message intended for
 * an earlier occupant.
 */
export function occupantGuardIncompleteReason(
  occupant: PaneOccupant | null | undefined
): string | null {
  if (!occupant || !occupant.terminal_id) {
    return 'Missing live terminal identity — refresh before sending.';
  }
  if (!occupant.agent_session_id) {
    if (occupant.provider === 'shell' || occupant.has_agent === false) {
      return 'Shell panes lack a durable agent session ID — guarded writes are disabled.';
    }
    return 'Missing durable agent session ID — composer is locked until session identity is confirmed.';
  }
  return null;
}

/** True iff the occupant carries both a terminal_id and durable agent_session_id. */
export function isOccupantGuardComplete(
  occupant: PaneOccupant | null | undefined
): boolean {
  return occupantGuardIncompleteReason(occupant) === null;
}

/** Convert one coherent `PaneOccupant` into guarded-I/O request preconditions. */
export function preconditionsForOccupant(
  occupant: PaneOccupant | null | undefined
): PanePreconditions | undefined {
  if (!occupant || !occupant.terminal_id) return undefined;
  const pre: PanePreconditions = {
    expected_terminal_id: occupant.terminal_id,
  };
  if (occupant.provider) pre.expected_provider = occupant.provider;
  if (occupant.agent_session_id) pre.expected_agent_session_id = occupant.agent_session_id;
  if (occupant.occupancy_seq !== undefined) pre.expected_occupancy_seq = occupant.occupancy_seq;
  return pre;
}

/**
 * Extract guarded-I/O preconditions from the freshest coherent occupant source
 * without mixing identity fields across two different occupants (Audit B1/B4).
 * Returns `undefined` when no occupant metadata is known (e.g. legacy hubs).
 */
export function buildPanePreconditions(sources: {
  read?: Partial<PaneRead> | null;
  livePane?: Partial<Pane> | null;
  syncPane?: Partial<SyncPaneRecord> | null;
  fleetPane?: Partial<FleetPane> | null;
}): PanePreconditions | undefined {
  const ordered = [
    extractOccupantFromRead(sources.read),
    extractOccupantFromPane(sources.livePane, 'pane'),
    extractOccupantFromSyncPane(sources.syncPane),
    extractOccupantFromFleetPane(sources.fleetPane),
  ].filter((o): o is PaneOccupant => o !== null);

  if (ordered.length === 0) return undefined;

  // Start from the highest-priority coherent occupant and only enrich missing
  // optional fields (such as occupancy_seq) from other snapshots that strictly
  // match the SAME occupant.
  const primary = { ...ordered[0] };
  for (let i = 1; i < ordered.length; i += 1) {
    const other = ordered[i];
    if (occupantChanged(primary, other) !== null) continue;
    if (!primary.provider && other.provider) primary.provider = other.provider;
    if (!primary.agent_session_id && other.agent_session_id) {
      primary.agent_session_id = other.agent_session_id;
    }
    if (primary.occupancy_seq === undefined && other.occupancy_seq !== undefined) {
      primary.occupancy_seq = other.occupancy_seq;
    }
  }
  return preconditionsForOccupant(primary);
}

// ---------- Open Loops helpers (Phase 3 / OPEN-LOOPS-SPEC v8) ----------

export interface ProjectOpenLoopStats {
  openCount: number;
  snoozedCount: number;
  uncertainCount: number;
  p0Count: number;
  topLoops: OpenLoop[];
}

export function loopEffectiveState(loop: Pick<OpenLoop, 'state' | 'effective_state'>): LoopState {
  return loop.effective_state ?? loop.state;
}

export function loopPriorityLabel(priority: LoopPriority | number): string {
  if (priority === 0) return 'P0';
  if (priority === 1) return 'P1';
  if (priority === 2) return 'P2';
  return 'P3';
}

export function loopKindLabel(kind: LoopKind): string {
  switch (kind) {
    case 'blocked_prompt':
      return 'Blocked';
    case 'ready_to_ship':
      return 'Ready to ship';
    case 'awaiting_approval':
      return 'Approval';
    case 'awaiting_decision':
      return 'Decision';
    case 'needs_review':
      return 'Review';
    case 'fyi':
      return 'FYI';
  }
}

/**
 * Unconditional Phase 1/3 confirmation policy (OPEN-LOOPS-SPEC v8 §3.5):
 * EVERY pane-mutating action (`prompt`, `keys`) requires 2-step verbatim confirmation.
 */
export function loopRequiresConfirmation(action: LoopAction): boolean {
  if (action.type === 'prompt' || action.type === 'keys') return true;
  return Boolean(action.requires_confirmation ?? action.confirm);
}

function loopStateRank(state: LoopState): number {
  if (state === 'open') return 0;
  if (state === 'snoozed') return 1;
  return 2;
}

/**
 * Deterministic triage queue order matching OPEN-LOOPS-SPEC v8 §4.2:
 * `effective_rank ASC (open=0, snoozed=1, closed=2)`, `priority ASC (0..3)`,
 * `created_at ASC` (FIFO within priority), `id ASC`.
 */
export function sortLoopsForTriage(loops: readonly OpenLoop[]): OpenLoop[] {
  return [...loops].sort((a, b) => {
    const rankDiff = loopStateRank(loopEffectiveState(a)) - loopStateRank(loopEffectiveState(b));
    if (rankDiff !== 0) return rankDiff;
    if (a.priority !== b.priority) return a.priority - b.priority;
    const createdDiff = a.created_at.localeCompare(b.created_at);
    if (createdDiff !== 0) return createdDiff;
    return a.id - b.id;
  });
}

/**
 * Compute per-project Open Loop pill counts and preview items from Fleet enrichment
 * (`counts.open_loops`, `counts.snoozed_loops`, `open_loops`, plus optional flat aliases
 * `open_loops_count`, `open_loops_p0_count`, `open_loops_top`) and optional live loops cache.
 */
export function projectOpenLoopStats(
  project: FleetProject,
  liveOpenLoops?: readonly OpenLoop[]
): ProjectOpenLoopStats {
  const fromProject = project.open_loops ?? project.open_loops_top ?? [];
  const fromLive = liveOpenLoops
    ? liveOpenLoops.filter((l) => l.project_id === project.id)
    : [];
  const candidateLoops = fromProject.length > 0 ? fromProject : fromLive;
  const topLoops = sortLoopsForTriage(
    candidateLoops.filter((l) => loopEffectiveState(l) === 'open')
  );

  const openCount =
    project.counts?.open_loops ??
    project.open_loops_count ??
    topLoops.length;

  const snoozedCount =
    project.counts?.snoozed_loops ??
    candidateLoops.filter((l) => loopEffectiveState(l) === 'snoozed').length;

  const p0FromList = topLoops.filter((l) => l.priority === 0).length;
  const p0FromLive = fromLive.filter(
    (l) => loopEffectiveState(l) === 'open' && l.priority === 0
  ).length;
  const p0Count =
    project.counts?.open_loops_p0 ??
    project.open_loops_p0_count ??
    Math.max(p0FromList, p0FromLive);

  const uncertainFromList = candidateLoops.filter((l) => l.active_run?.status === 'unknown').length;
  const uncertainFromLive = fromLive.filter((l) => l.active_run?.status === 'unknown').length;
  const uncertainCount =
    project.counts?.uncertain_loops ?? Math.max(uncertainFromList, uncertainFromLive);

  return {
    openCount,
    snoozedCount,
    uncertainCount,
    p0Count,
    topLoops,
  };
}

/**
 * Extract the authoritative expected occupant identity captured when an Open Loop
 * was recorded (Audit P0.2). Used as the initial expected occupant when navigating
 * from Inbox so a recycled live Fleet occupant can never silently replace it.
 */
export function extractOccupantFromLoop(loop?: OpenLoop | null): PaneOccupant | null {
  if (!loop) return null;
  const guard = loop.guard ?? {};
  const terminal_id = normStr(guard.expected_terminal_id) || normStr(loop.terminal_id);
  if (!terminal_id) return null;
  const provider = normProvider(guard.expected_provider ?? loop.provider);
  const agent_session_id = normSessionId(
    guard.expected_agent_session_id ?? loop.agent_session_id
  );
  const occupancy_seq = normOccupancySeq(guard.expected_occupancy_seq ?? loop.occupancy_seq);
  return {
    terminal_id,
    provider,
    agent_session_id,
    occupancy_seq,
    has_agent: provider ? provider !== 'shell' : undefined,
    source: 'loop',
  };
}

/**
 * Capability-aware prompt check for socket-only remote linked tasks (OPEN-LOOPS-SPEC v8 §4.4,
 * Audit P1.5). Socket-only remotes lack the HTTP runner turn-marker endpoint required for
 * linked-task follow-up prompts, so `prompt` buttons must be hidden for those loops.
 *
 * Supports:
 *  1. Explicit backend capability fields (`loop.capabilities.prompt`, `loop.remote_followup_supported`,
 *     `loop.machine_transport`, `machine.transport`, `machine.features`)
 *  2. Current backend wire shape (`projtrack/sync.py:453-459` + `fleet.py:179-194` + `app-api.mjs:425-436`):
 *     a live socket-only worker is reachable via `/machines` while projtrack HTTP `/topology`
 *     sync records `reachable: false`, `last_snapshot_status: 'unreachable'`, and zero HTTP
 *     transport/snapshot timestamps (or `last_poll_err` naming socket transport).
 *  3. Runtime-learned `socketOnlyMachines` populated on HTTP 501 `socket_remote_followup_unsupported`.
 */
export function isLoopPromptSupported(
  loop: OpenLoop,
  ctx?: {
    fleet?: FleetResponse | null;
    machines?: readonly Machine[];
    socketOnlyMachines?: Readonly<Record<string, boolean>>;
    /** True while initial Fleet / machines capability metadata is still loading (Audit P1.5). */
    capabilityLoading?: boolean;
  }
): { supported: boolean; pending?: boolean; reason?: string } {
  if (loop.capabilities?.prompt === false) {
    return {
      supported: false,
      reason: 'Prompt actions are unavailable for this loop on its current machine transport.',
    };
  }
  if (loop.capabilities?.prompt === true || loop.remote_followup_supported === true) {
    return { supported: true };
  }
  if (loop.task_id == null) return { supported: true };

  const machine = loop.machine?.trim();
  if (!machine || machine === 'local') return { supported: true };

  const hubMachine = ctx?.fleet?.hub_machine?.trim();
  if (hubMachine && machine === hubMachine) return { supported: true };

  const socketReason = `Prompt actions are hidden for linked tasks on socket-only remote machine "${machine}". Open the session directly to inspect.`;

  if (loop.remote_followup_supported === false || loop.machine_transport === 'socket') {
    return { supported: false, reason: socketReason };
  }
  if (loop.machine_transport === 'http' || loop.machine_transport === 'local') {
    return { supported: true };
  }

  if (ctx?.socketOnlyMachines?.[machine]) {
    return { supported: false, reason: socketReason };
  }

  const fleetMach = ctx?.fleet?.machines?.find(
    (m) => m.machine === machine || m.config_name === machine
  );
  if (fleetMach?.is_hub) return { supported: true };

  const bridgeMach = ctx?.machines?.find((m) => m.name === machine || m.label === machine);
  if (bridgeMach?.is_hub) return { supported: true };

  if (
    fleetMach &&
    (fleetMach.transport === 'socket' ||
      (Array.isArray(fleetMach.features) && fleetMach.features.includes('socket_only')))
  ) {
    return { supported: false, reason: socketReason };
  }
  if (fleetMach?.transport === 'http' || fleetMach?.transport === 'local') {
    return { supported: true };
  }

  if (
    bridgeMach &&
    (bridgeMach.transport === 'socket' ||
      (Array.isArray(bridgeMach.features) && bridgeMach.features.includes('socket_only')))
  ) {
    return { supported: false, reason: socketReason };
  }
  if (bridgeMach?.transport === 'http' || bridgeMach?.transport === 'local') {
    return { supported: true };
  }

  // Real current backend wire shape detection (sync.py:453-459 + fleet.py:179-194 + app-api.mjs:425-436):
  if (fleetMach) {
    if (
      typeof fleetMach.last_poll_err === 'string' &&
      /transport\s+['"]?socket['"]?/i.test(fleetMach.last_poll_err)
    ) {
      return { supported: false, reason: socketReason };
    }
    if (
      bridgeMach?.reachable === true &&
      fleetMach.reachable === false &&
      !fleetMach.last_transport_ok_at &&
      !fleetMach.last_complete_snapshot_at &&
      fleetMach.last_snapshot_status === 'unreachable'
    ) {
      return { supported: false, reason: socketReason };
    }
  }

  // While initial Fleet/machines metadata is loading for a linked remote task without
  // authoritative loop-level capability fields, keep prompt actions pending/non-clickable (Audit P1.5).
  if (ctx?.capabilityLoading && (!fleetMach || !bridgeMach)) {
    return {
      supported: true,
      pending: true,
      reason: 'Checking remote machine transport capability…',
    };
  }

  return { supported: true };
}

/**
 * Construct display + guard `FleetPane` metadata directly from an `OpenLoop`'s
 * authoritative pane snapshot.
 *
 * Intentionally omits `task` (Audit P0.2): historical loop metadata can NEVER
 * fabricate a verified current live task-to-pane binding in TaskDetail.
 */
export function buildFleetPaneFromLoop(loop: OpenLoop): FleetPane | undefined {
  const bridgePaneId = loop.bridge_pane_id?.trim() || '';
  const paneId = loop.pane_id?.trim() || '';
  if (!bridgePaneId && !paneId) return undefined;

  const terminalId = loop.guard?.expected_terminal_id || loop.terminal_id || '';
  const provider = loop.guard?.expected_provider || loop.provider || 'unknown';
  const agentSessionId = loop.guard?.expected_agent_session_id ?? loop.agent_session_id ?? null;
  const occupancySeq = loop.guard?.expected_occupancy_seq ?? loop.occupancy_seq ?? 0;

  return {
    machine: loop.machine || 'local',
    terminal_id: terminalId,
    pane_id: paneId || bridgePaneId,
    bridge_pane_id: bridgePaneId || paneId,
    occupancy_seq: occupancySeq,
    provider,
    has_agent: provider !== 'shell',
    agent_status: loop.kind === 'blocked_prompt' ? 'blocked' : 'idle',
    agent_session_id: agentSessionId,
    workspace_id: '',
    workspace_label: loop.project_name || `Project #${loop.project_id}`,
    tab_label: loop.headline,
    cwd: '',
    state: 'live',
    guard:
      loop.guard && Object.keys(loop.guard).length > 0
        ? loop.guard
        : terminalId
          ? {
              expected_terminal_id: terminalId,
              ...(provider ? { expected_provider: provider } : {}),
              ...(agentSessionId ? { expected_agent_session_id: agentSessionId } : {}),
              ...(occupancySeq >= 1 ? { expected_occupancy_seq: occupancySeq } : {}),
            }
          : null,
  };
}

// Application state. Svelte 5 runes in a .svelte.ts module, so screens read
// plain properties and the reactivity is handled here.

import { DEFAULTS, loadSettings, saveSettings, POLL_INTERVALS, type Settings } from './settings';
import { paneIndex, type PaneIndex } from './live';
import {
  buildFleetPaneFromLoop,
  extractOccupantFromLoop,
  loopEffectiveState,
  projectOpenLoopStats,
  sortLoopsForTriage,
  type PaneOccupant,
} from './fleet';
import type {
  FleetPane,
  FleetProject,
  FleetResponse,
  LoopListResponse,
  LoopState,
  Machine,
  MachinesMeta,
  OpenLoop,
  Pane,
} from './types';

export type Tab = 'inbox' | 'fleet' | 'chat' | 'usage';
export type FleetRoot = 'fleet' | 'sessions' | 'projects';

export type FleetRoute =
  | { screen: 'fleet' }
  | { screen: 'projects' }
  | { screen: 'project'; projectId: number }
  | {
      screen: 'task';
      taskId: number;
      projectId: number;
      paneId?: string;
      /** Intended pane destination from an Open Loop (never enables sessionOnly or fabricates live binding). */
      expectedPaneId?: string;
      /** Authoritative expected occupant snapshot from an Open Loop (Audit P0.2). */
      expectedOccupant?: PaneOccupant;
      paneMeta?: FleetPane;
      unlinked?: boolean;
    }
  /**
   * A session addressed by its pane, with no projtrack task in the way.
   *
   * The task route can only reach a session projtrack has a row for, and the
   * ledger is not a reliable index of what is running: measured against the
   * live daemon on 2026-09-14, 5 of 11 running panes had no task at all (the
   * Codex pane among them) and 16 of 22 task session_refs named panes that no
   * longer existed. Those five had no route into the app, and the sixteen
   * opened onto a dead pane. This route addresses the pane the bridge is
   * actually serving, so every live session can be opened and answered.
   */
  | {
      screen: 'session';
      paneId: string;
      paneMeta?: FleetPane;
      /** Authoritative expected occupant snapshot from an Open Loop (Audit P0.2). */
      expectedOccupant?: PaneOccupant;
    }
  /** The list of those sessions, straight from the bridge's /panes. */
  | { screen: 'sessions' };

class AppStore {
  settings = $state<Settings>({ ...DEFAULTS });
  settingsLoaded = $state(false);

  tab = $state<Tab>('fleet');
  /** The Fleet stack. Index 0 is the active Fleet root: Unified Fleet by default, falling back to Sessions/Projects on legacy hubs. */
  stack = $state<FleetRoute[]>([{ screen: 'fleet' }]);
  settingsOpen = $state(false);

  /** Latest Unified Fleet snapshot from GET /projtrack/fleet (Phase 2B). */
  fleet = $state<FleetResponse | null>(null);
  /** True only when GET /projtrack/fleet returned 404/501 on an older hub. */
  fleetLegacyFallback = $state(false);

  /** Latest ranked open loops cached from GET /projtrack/loops (Phase 3). */
  openLoops = $state<OpenLoop[]>([]);
  /** Aggregate Open Loop counts from the latest loops or fleet sync. */
  openLoopsTotal = $state(0);
  snoozedLoopsTotal = $state(0);
  uncertainLoopsTotal = $state(0);
  /** True after at least one successful GET /projtrack/loops poll. */
  loopsKnown = $state(false);
  /** True only when GET /projtrack/loops returned 404/501 on an older backend. */
  loopsUnsupported = $state(false);
  /** Timestamp of the latest successful Open Loops sync. */
  loopsUpdatedAt = $state<string | null>(null);
  /** Optional project filter pre-selected when jumping to Inbox from a Fleet card. */
  inboxProjectFilter = $state<number | null>(null);
  /** Monotonic revision bumped after loop mutations to trigger live cross-sync. */
  loopsSyncRevision = $state(0);
  /** Remote machines learned to be socket-only via 501 `socket_remote_followup_unsupported` (Audit P1.5). */
  socketOnlyMachines = $state<Record<string, boolean>>({});
  /** Monotonic generation incremented whenever bridgeUrl or bearer token changes (Audit P1.1). */
  connectionGeneration = $state(0);
  /** Monotonic epoch guarding global Open Loops snapshot writes against stale background polls (Audit P2.1). */
  private loopsSnapshotEpoch = 0;
  /** LIFO back-button dismissers for active modals/sheets (Audit P0.1). */
  private backDismissers: (() => boolean)[] = [];

  get connectionKey(): string {
    return `${this.settings.bridgeUrl}\0${this.settings.token}`;
  }

  /** Scroll offsets kept per tab so switching tabs restores position. */
  scroll = $state<Record<string, number>>({});

  toast = $state<{ text: string; tone: 'normal' | 'alert'; id: number } | null>(null);
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  /** Consecutive failures across all sources; two in a row raise OfflineStrip. */
  failures = $state(0);
  /** Panes cached from the bridge. The live half of every task status. */
  panes = $state<Pane[]>([]);
  /** False until the first pane poll lands; nothing is judged live before then. */
  panesKnown = $state(false);
  /** Machines the bridge can reach. Empty until /machines has answered. */
  machines = $state<Machine[]>([]);
  /** Optional capability metadata returned alongside /machines. */
  machinesMeta = $state<MachinesMeta | null>(null);
  /**
   * Why the pane bridge is not answering, while it is not.
   *
   * The pane polls deliberately keep the last list they had rather than
   * emptying it on a failure, which is right — but it also meant a bridge that
   * had never answered at all was indistinguishable from one that was merely
   * quiet, and every screen that waits on the pane list waited forever without
   * saying what for. This is that missing sentence.
   */
  bridgeError = $state<string | null>(null);
  /**
   * The newest chat message that has been in front of Casper. 0 until the chat
   * has been read or the watcher has looked once; the watcher seeds it rather
   * than announcing the whole history the first time it runs.
   */
  chatSeenId = $state(0);
  /** Orchestrator and event messages that have arrived since (section 3.2). */
  chatUnreadCount = $state(0);

  /** Set when chat has messages the user has not seen. Drives the tab dot. */
  get chatUnread(): boolean {
    return this.chatUnreadCount > 0;
  }

  /** Page visibility drives every poll (section 9). */
  visible = $state(true);

  get intervals() {
    return POLL_INTERVALS[this.settings.pollSpeed];
  }

  get route(): FleetRoute {
    return this.stack[this.stack.length - 1];
  }

  get fleetRoot(): FleetRoot {
    const first = this.stack[0]?.screen;
    if (first === 'fleet') return 'fleet';
    if (first === 'projects') return 'projects';
    return 'sessions';
  }

  get offline(): boolean {
    return this.failures >= 2;
  }

  /** Total effective-open loops for the Inbox navigation badge. */
  get openLoopsBadgeCount(): number {
    if (this.loopsUnsupported) return 0;
    if (this.loopsKnown) return this.openLoopsTotal;
    return this.fleet?.totals?.open_loops ?? 0;
  }

  /** Number of P0 open loops driving high-urgency badge emphasis. */
  get openLoopsP0Count(): number {
    if (this.loopsUnsupported) return 0;
    if (this.loopsKnown) {
      return this.openLoops.filter(
        (l) => loopEffectiveState(l) === 'open' && l.priority === 0
      ).length;
    }
    if (this.fleet?.totals?.open_loops_p0 !== undefined) {
      return this.fleet.totals.open_loops_p0;
    }
    if (this.fleet?.projects?.length) {
      return this.fleet.projects.reduce((sum, p) => sum + projectOpenLoopStats(p).p0Count, 0);
    }
    return 0;
  }

  /** Total loops currently blocked on an `unknown` uncertain-delivery run. */
  get openLoopsUncertainCount(): number {
    if (this.loopsUnsupported) return 0;
    if (this.loopsKnown) return this.uncertainLoopsTotal;
    return this.fleet?.totals?.uncertain_loops ?? 0;
  }

  get needsAttention(): boolean {
    if (this.openLoopsBadgeCount > 0 || this.openLoopsUncertainCount > 0) return true;
    if (this.fleet) return (this.fleet.totals?.blocked ?? 0) > 0;
    return this.panes.some((p) => p.agent_status === 'blocked');
  }

  /**
   * Lookup map of Fleet panes keyed strictly by bridge_pane_id.
   *
   * Remote panes (`macbook/w2:p1`, `desktop/w2:p1`) are NEVER indexed under
   * bare `pane_id` (`w2:p1`), preventing cross-host guard collisions (Audit B4).
   */
  get fleetPaneIndex(): Map<string, FleetPane> {
    const map = new Map<string, FleetPane>();
    if (!this.fleet) return map;
    const hubMachine = this.fleet.hub_machine;
    const add = (p: FleetPane) => {
      if (p.bridge_pane_id) {
        map.set(p.bridge_pane_id, p);
        return;
      }
      // Only fall back to bare pane_id when bridge_pane_id is absent AND the
      // pane belongs to the hub's own local host.
      const isHubLocal =
        p.machine === 'local' || (!!hubMachine && p.machine === hubMachine);
      if (isHubLocal && p.pane_id) {
        map.set(p.pane_id, p);
      }
    };
    for (const proj of this.fleet.projects ?? []) {
      for (const p of proj.panes ?? []) add(p);
    }
    for (const ws of this.fleet.unsorted_workspaces ?? []) {
      for (const p of ws.panes ?? []) add(p);
    }
    for (const ws of this.fleet.ignored_workspaces ?? []) {
      for (const p of ws.panes ?? []) add(p);
    }
    return map;
  }

  fleetPaneFor(bridgePaneId: string | undefined): FleetPane | undefined {
    if (!bridgePaneId) return undefined;
    return this.fleetPaneIndex.get(bridgePaneId);
  }

  /**
   * Returns the exact verified Fleet pane associated with `taskId` (excluding
   * ignored workspaces per Phase 2A contract), or `undefined` if none exists.
   *
   * Used by TaskDetail so a verified task that moved to another pane targets
   * its exact verified `bridge_pane_id` rather than a recycled historical
   * `session_ref` (Audit v2 B2).
   */
  verifiedFleetPaneForTask(taskId: number | undefined): FleetPane | undefined {
    if (taskId === undefined || !this.fleet || this.fleetLegacyFallback) return undefined;
    for (const proj of this.fleet.projects ?? []) {
      for (const pane of proj.panes ?? []) {
        if (pane.task?.id === taskId) return pane;
      }
    }
    for (const ws of this.fleet.unsorted_workspaces ?? []) {
      for (const pane of ws.panes ?? []) {
        if (pane.task?.id === taskId) return pane;
      }
    }
    return undefined;
  }

  /**
   * True when `taskId` has a positively verified live pane binding in Fleet
   * (non-ignored workspace) matching `paneId` (Audit v3 B2).
   */
  hasVerifiedTaskPane(taskId: number | undefined, paneId?: string): boolean {
    const verified = this.verifiedFleetPaneForTask(taskId);
    if (!verified) return false;
    return paneId === undefined || verified.bridge_pane_id === paneId;
  }

  /**
   * True when Fleet explicitly classifies `taskId` as an unlinked running task
   * (`no_verified_live_pane`), OR when Fleet is active and has no verified live
   * pane linked to that running task (Audit B2).
   */
  isTaskUnlinkedInFleet(taskId: number | undefined, taskStatus?: string): boolean {
    if (taskId === undefined || !this.fleet || this.fleetLegacyFallback) return false;
    if ((this.fleet.unlinked_running_tasks ?? []).some((t) => t.id === taskId)) return true;
    for (const proj of this.fleet.projects ?? []) {
      if ((proj.unlinked_running_tasks ?? []).some((t) => t.id === taskId)) return true;
    }
    if (taskStatus === 'running') {
      return !this.verifiedFleetPaneForTask(taskId);
    }
    return false;
  }

  /** True when the connected hub supports guarded pane I/O identity metadata. */
  get guardedIoActive(): boolean {
    if (this.fleet && !this.fleetLegacyFallback) return true;
    if (this.machinesMeta?.features?.includes('guarded_pane_io')) return true;
    return this.panes.some((p) => Boolean(p.terminal_id));
  }

  fleetProjectFor(projectId: number): FleetProject | undefined {
    return this.fleet?.projects?.find((p) => p.id === projectId);
  }

  isFleetMachineOffline(machine: string): boolean {
    const m = this.fleet?.machines?.find(
      (x) => x.machine === machine || x.config_name === machine
    );
    return m ? m.reachable === false : false;
  }

  setFleet(data: FleetResponse, expectedConnGen?: number): boolean {
    if (expectedConnGen !== undefined && expectedConnGen !== this.connectionGeneration) {
      return false;
    }
    this.fleet = data;
    this.fleetLegacyFallback = false;
    // Hydrate Open Loops counts from Fleet enrichment before the first loops poll lands.
    if (
      !this.loopsKnown &&
      !this.loopsUnsupported &&
      data.totals &&
      (data.totals.open_loops !== undefined ||
        data.totals.snoozed_loops !== undefined ||
        data.totals.uncertain_loops !== undefined)
    ) {
      this.openLoopsTotal = data.totals.open_loops ?? 0;
      this.snoozedLoopsTotal = data.totals.snoozed_loops ?? 0;
      this.uncertainLoopsTotal = data.totals.uncertain_loops ?? 0;
    }
    return true;
  }

  /** Record a remote machine as socket-only after 501 `socket_remote_followup_unsupported` (Audit P1.5). */
  markMachineSocketOnly(machine: string | null | undefined, expectedConnGen?: number) {
    if (!machine?.trim()) return;
    if (expectedConnGen !== undefined && expectedConnGen !== this.connectionGeneration) return;
    const key = machine.trim();
    if (!this.socketOnlyMachines[key]) {
      this.socketOnlyMachines = { ...this.socketOnlyMachines, [key]: true };
    }
  }

  /** Capture a generation token before starting a global Open Loops snapshot fetch (Audit P2.1). */
  beginLoopsSnapshot(): { epoch: number; connGen: number } {
    return { epoch: this.loopsSnapshotEpoch, connGen: this.connectionGeneration };
  }

  /**
   * Record a snapshot from GET /projtrack/loops (typically unfiltered `state=open`).
   * Drops stale snapshots if a newer mutation, snapshot, or hub switch occurred while in flight.
   */
  setOpenLoopsSnapshot(
    res: LoopListResponse,
    opts: { replaceList?: boolean; expectedEpoch?: number; expectedConnGen?: number } = {}
  ): boolean {
    if (
      opts.expectedConnGen !== undefined &&
      opts.expectedConnGen !== this.connectionGeneration
    ) {
      return false;
    }
    if (opts.expectedEpoch !== undefined && opts.expectedEpoch !== this.loopsSnapshotEpoch) {
      return false;
    }
    this.openLoopsTotal = res.total_open ?? 0;
    this.snoozedLoopsTotal = res.total_snoozed ?? 0;
    this.uncertainLoopsTotal = res.total_uncertain ?? 0;
    this.loopsKnown = true;
    this.loopsUnsupported = false;
    this.loopsUpdatedAt = res.generated_at ?? new Date().toISOString();
    if (opts.replaceList !== false) {
      this.openLoops = sortLoopsForTriage(res.loops ?? []);
    }
    this.loopsSnapshotEpoch += 1;
    return true;
  }

  /** Graceful backward compatibility when an older backend returns 404/501 for /projtrack/loops. */
  enableLoopsUnsupported(expectedConnGen?: number) {
    if (expectedConnGen !== undefined && expectedConnGen !== this.connectionGeneration) return;
    this.loopsUnsupported = true;
    this.loopsKnown = false;
    this.openLoops = [];
    this.openLoopsTotal = 0;
    this.snoozedLoopsTotal = 0;
    this.uncertainLoopsTotal = 0;
    this.loopsSnapshotEpoch += 1;
  }

  /**
   * Optimistically reflect a single loop mutation into the global cache and bump
   * `loopsSnapshotEpoch` + `loopsSyncRevision` so older background snapshots cannot
   * overwrite the mutation (Audit P2.1) and Fleet/AppShell cross-sync immediately.
   *
   * Pass `prevStateHint` when mutating a loop outside the partial open-only cache
   * (e.g. unsnoozing or reopening) so aggregate counts stay accurate.
   */
  applyLoopMutation(
    updated: OpenLoop,
    opts: { prevStateHint?: LoopState; prevUncertainHint?: boolean; expectedConnGen?: number } = {}
  ) {
    if (
      opts.expectedConnGen !== undefined &&
      opts.expectedConnGen !== this.connectionGeneration
    ) {
      return;
    }
    const prev = this.openLoops.find((l) => l.id === updated.id);
    const prevState = prev ? loopEffectiveState(prev) : (opts.prevStateHint ?? null);
    const nextState = loopEffectiveState(updated);
    const prevUncertain = prev
      ? prev.active_run?.status === 'unknown'
      : opts.prevUncertainHint;
    const nextUncertain = updated.active_run?.status === 'unknown';

    if (nextState === 'open') {
      const rest = this.openLoops.filter((l) => l.id !== updated.id);
      this.openLoops = sortLoopsForTriage([...rest, updated]);
      if (this.loopsKnown && prevState !== null && prevState !== 'open') {
        this.openLoopsTotal += 1;
        if (prevState === 'snoozed') {
          this.snoozedLoopsTotal = Math.max(0, this.snoozedLoopsTotal - 1);
        }
      }
    } else {
      if (prev) {
        this.openLoops = this.openLoops.filter((l) => l.id !== updated.id);
      }
      if (this.loopsKnown && prevState !== null) {
        if (prevState === 'open') {
          this.openLoopsTotal = Math.max(0, this.openLoopsTotal - 1);
        }
        if (nextState === 'snoozed' && prevState !== 'snoozed') {
          this.snoozedLoopsTotal += 1;
        } else if (prevState === 'snoozed' && nextState !== 'snoozed') {
          this.snoozedLoopsTotal = Math.max(0, this.snoozedLoopsTotal - 1);
        }
      }
    }

    if (this.loopsKnown && prevUncertain !== undefined) {
      if (!prevUncertain && nextUncertain) this.uncertainLoopsTotal += 1;
      else if (prevUncertain && !nextUncertain) {
        this.uncertainLoopsTotal = Math.max(0, this.uncertainLoopsTotal - 1);
      }
    }

    this.loopsSnapshotEpoch += 1;
    this.loopsSyncRevision += 1;
  }

  bumpLoopsSync() {
    this.loopsSyncRevision += 1;
  }

  /** Reset Open Loops cache (used on hub switch or in tests). */
  resetLoopsState() {
    this.openLoops = [];
    this.openLoopsTotal = 0;
    this.snoozedLoopsTotal = 0;
    this.uncertainLoopsTotal = 0;
    this.loopsKnown = false;
    this.loopsUnsupported = false;
    this.loopsUpdatedAt = null;
    this.inboxProjectFilter = null;
    this.loopsSyncRevision = 0;
    this.socketOnlyMachines = {};
    this.loopsSnapshotEpoch += 1;
  }

  /**
   * Graceful legacy hub fallback when GET /projtrack/fleet returns 404/501.
   * Switches Fleet root to Phase 0 Sessions/Projects without losing navigation.
   */
  enableLegacyFleetFallback(expectedConnGen?: number): boolean {
    if (expectedConnGen !== undefined && expectedConnGen !== this.connectionGeneration) {
      return false;
    }
    this.fleetLegacyFallback = true;
    this.fleet = null;
    if (this.stack[0]?.screen === 'fleet') {
      const tail = this.stack.slice(1);
      this.stack = [{ screen: 'sessions' }, ...tail];
    }
    return true;
  }

  /** Pane lookup by id, rebuilt only when the pane list itself changes. */
  get paneIndex(): PaneIndex {
    return paneIndex(this.panes);
  }

  /**
   * The machines the bridge knows about, from /machines when that has answered
   * and otherwise from the machines the panes themselves name.
   *
   * Both are needed. /machines is the only thing that lists a machine with no
   * panes on it, which is how a machine shows as offline rather than simply
   * absent. The panes are the fallback for a bridge too old to serve
   * /machines, and they arrive first.
   */
  get machineNames(): string[] {
    const names = new Set(this.machines.map((m) => m.name));
    for (const p of this.panes) if (p.machine) names.add(p.machine);
    return [...names];
  }

  /** Record a pane poll, including an empty-but-successful one. */
  setPanes(panes: Pane[]) {
    this.panes = panes;
    this.panesKnown = true;
  }

  setMachines(machines: Machine[], meta: MachinesMeta | null = null, expectedConnGen?: number): boolean {
    if (expectedConnGen !== undefined && expectedConnGen !== this.connectionGeneration) {
      return false;
    }
    this.machines = machines;
    this.machinesMeta = meta;
    return true;
  }

  async init() {
    this.settings = await loadSettings();
    this.settingsLoaded = true;
  }

  async updateSettings(patch: Partial<Settings>) {
    const prevKey = this.connectionKey;
    this.settings = { ...this.settings, ...patch };
    const nextKey = this.connectionKey;
    if (prevKey !== nextKey) {
      // Hub URL or bearer token changed: invalidate all hub-scoped caches and bump
      // connectionGeneration so stale cards/responses can never mutate the new hub (Audit P1.1).
      this.connectionGeneration += 1;
      this.fleet = null;
      this.fleetLegacyFallback = false;
      this.panes = [];
      this.panesKnown = false;
      this.machines = [];
      this.machinesMeta = null;
      this.bridgeError = null;
      this.failures = 0;
      this.resetLoopsState();
    }
    await saveSettings(this.settings);
  }

  /** Register a LIFO Android Back dismisser (e.g. an open confirmation sheet) (Audit P0.1). */
  registerBackDismisser(fn: () => boolean): () => void {
    this.backDismissers.push(fn);
    return () => {
      const idx = this.backDismissers.lastIndexOf(fn);
      if (idx !== -1) this.backDismissers.splice(idx, 1);
    };
  }

  // ---------- navigation ----------

  /** Wraps a state change in a view transition when the platform has one. */
  transition(fn: () => void) {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      fn();
      return;
    }
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { finished: Promise<void> };
    };
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    if (doc.startViewTransition && !reduced) doc.startViewTransition(fn);
    else fn();
  }

  push(route: FleetRoute) {
    this.transition(() => {
      this.stack = [...this.stack, route];
    });
  }

  pop() {
    if (this.stack.length <= 1) return false;
    this.transition(() => {
      this.stack = this.stack.slice(0, -1);
    });
    return true;
  }

  setTab(tab: Tab) {
    if (tab === this.tab) return;
    this.transition(() => {
      this.tab = tab;
    });
    if (tab === 'chat') this.chatUnreadCount = 0;
    if (typeof location !== 'undefined') history.replaceState(history.state, '', tab === 'fleet' ? location.pathname + location.search : `#${tab}`);
  }

  setFleetRoot(root: FleetRoot) {
    if (this.stack.length === 1 && this.stack[0]?.screen === root) return;
    this.transition(() => {
      this.stack = [{ screen: root }];
    });
  }

  /** Open a session by its bridge pane id, from Fleet, Sessions, Inbox, or a chat event. */
  openSession(paneId: string, paneMeta?: FleetPane, expectedOccupant?: PaneOccupant) {
    const root: FleetRoute =
      this.fleetRoot === 'fleet' && !this.fleetLegacyFallback
        ? { screen: 'fleet' }
        : { screen: 'sessions' };
    this.stack = [
      root,
      {
        screen: 'session',
        paneId,
        ...(paneMeta ? { paneMeta } : {}),
        ...(expectedOccupant ? { expectedOccupant } : {}),
      },
    ];
    this.setTab('fleet');
  }

  /** Jump to the Inbox tab, optionally filtered to a single project. */
  openInbox(projectId?: number | null) {
    this.inboxProjectFilter = projectId ?? null;
    this.setTab('inbox');
  }

  /** Deep link from a chat event or Open Loop: push the task and switch to Fleet. */
  openTask(
    taskId: number,
    projectId: number,
    opts?: {
      paneId?: string;
      expectedPaneId?: string;
      expectedOccupant?: PaneOccupant;
      paneMeta?: FleetPane;
    }
  ) {
    const root: FleetRoute =
      this.fleetRoot === 'fleet' && !this.fleetLegacyFallback
        ? { screen: 'fleet' }
        : { screen: 'projects' };
    this.stack = [
      root,
      { screen: 'project', projectId },
      {
        screen: 'task',
        taskId,
        projectId,
        ...(opts?.paneId ? { paneId: opts.paneId } : {}),
        ...(opts?.expectedPaneId ? { expectedPaneId: opts.expectedPaneId } : {}),
        ...(opts?.expectedOccupant ? { expectedOccupant: opts.expectedOccupant } : {}),
        ...(opts?.paneMeta ? { paneMeta: opts.paneMeta } : {}),
      },
    ];
    this.setTab('fleet');
  }

  /**
   * 1-tap guarded jump from an Open Loop into TaskDetail, live guarded session,
   * or ProjectDetail (Audit P0.2).
   *
   * ALWAYS preserves the loop's own authoritative occupant snapshot as `expectedOccupant`
   * (never substituting a newer Fleet occupant) and NEVER fabricates a live task binding
   * from historical loop metadata.
   */
  openLoopTarget(loop: OpenLoop) {
    const bridgePaneId = loop.bridge_pane_id?.trim() || undefined;
    const expectedOccupant = extractOccupantFromLoop(loop) ?? undefined;
    const loopPaneMeta = buildFleetPaneFromLoop(loop);

    if (loop.task_id != null) {
      this.openTask(loop.task_id, loop.project_id, {
        expectedPaneId: bridgePaneId,
        expectedOccupant,
        paneMeta: loopPaneMeta,
      });
      return;
    }
    if (bridgePaneId) {
      this.openSession(bridgePaneId, loopPaneMeta, expectedOccupant);
      return;
    }
    const root: FleetRoute =
      this.fleetRoot === 'fleet' && !this.fleetLegacyFallback
        ? { screen: 'fleet' }
        : { screen: 'projects' };
    this.stack = [root, { screen: 'project', projectId: loop.project_id }];
    this.setTab('fleet');
  }

  /** Android back: dismiss active sheets/modals first, else pop Fleet stack, else leave secondary tab. */
  handleBack(): boolean {
    if (this.settingsOpen) {
      this.settingsOpen = false;
      return true;
    }
    for (let i = this.backDismissers.length - 1; i >= 0; i -= 1) {
      if (this.backDismissers[i]()) return true;
    }
    if (this.tab === 'inbox' || this.tab === 'chat' || this.tab === 'usage') {
      this.setTab('fleet');
      return true;
    }
    return this.pop();
  }

  // ---------- the orchestrator's news ----------

  /** Everything up to `id` has been seen. Called by the Chat screen while it
   *  is on screen, and by the watcher when it first looks. */
  noteChatSeen(id: number) {
    if (id > this.chatSeenId) this.chatSeenId = id;
    this.chatUnreadCount = 0;
  }

  /** `count` messages arrived while Casper was somewhere else. */
  noteChatArrivals(id: number, count: number) {
    if (id > this.chatSeenId) this.chatSeenId = id;
    this.chatUnreadCount += count;
  }

  // ---------- feedback ----------

  showToast(text: string, tone: 'normal' | 'alert' = 'normal') {
    this.toast = { text, tone, id: Date.now() };
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (this.toast = null), 3000);
  }

  noteSuccess() {
    this.failures = 0;
  }

  noteFailure() {
    this.failures += 1;
  }
}

export const app = new AppStore();

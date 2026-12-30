<script lang="ts">
  // Section 5.3. One screen, two modes: running tasks with a session_ref get the
  // live view, everything else gets history.
  import Header from '../components/Header.svelte';
  import LiveStatusLine from '../components/LiveStatusLine.svelte';
  import SegmentedFilter from '../components/SegmentedFilter.svelte';
  import MessageBlock from '../components/MessageBlock.svelte';
  import UserBlock from '../components/UserBlock.svelte';
  import ToolLine from '../components/ToolLine.svelte';
  import DialogCard from '../components/DialogCard.svelte';
  import SpinnerLine from '../components/SpinnerLine.svelte';
  import TerminalView from '../components/TerminalView.svelte';
  import Composer from '../components/Composer.svelte';
  import QuickKeys from '../components/QuickKeys.svelte';
  import SectionLabel from '../components/SectionLabel.svelte';
  import ErrorBanner from '../components/ErrorBanner.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import StatusDot from '../components/StatusDot.svelte';
  import TimeDivider from '../components/TimeDivider.svelte';
  import ActionSheet from '../components/ActionSheet.svelte';
  import { app } from '../lib/store.svelte';
  import {
    ApiError,
    apiFailureText,
    bridge,
    guardedIoUnsupportedReason,
    isFleetUnsupportedError,
    isGuardedIoUnsupportedError,
    isOccupantChangedError,
    occupantChangedReason,
    PANE_LINES,
    PANE_LINES_MAX,
    projtrack,
  } from '../lib/api';
  import {
    extractOccupantFromFleetPane,
    extractOccupantFromPane,
    extractOccupantFromRead,
    extractOccupantFromSyncPane,
    fleetMachineLabel,
    isOccupantGuardComplete,
    isPaneOffline,
    occupantChanged,
    occupantGuardIncompleteReason,
    preconditionsForOccupant,
    resolveConsistentOccupant,
    type PaneOccupant,
  } from '../lib/fleet';
  import { parsePane, type Block } from '../lib/pane-parse';
  import {
    isRefUnresolved,
    isRemote,
    LOCAL,
    machineForPaneId,
    machineForRef,
    paneIdForRef,
  } from '../lib/pane-id';
  import { isSettled, liveTaskStatus, paneIsGone, shouldPollPane } from '../lib/live';
  import { clockTime, dayKey, dayLabel, relativeTime, statusSpec } from '../lib/format';
  import type {
    AgentStatus,
    FleetPane,
    Pane,
    PaneRead,
    SyncPaneRecord,
    TaskDetail,
  } from '../lib/types';
  import { onMount, tick } from 'svelte';

  /**
   * One screen, two ways in.
   *
   * `taskId` opens a projtrack task and finds its session from `session_ref`.
   * `paneId` opens a session directly, with no task in the way: the Sessions
   * list addresses the panes the bridge is serving, most of which the ledger
   * either does not know about or names with a ref whose pane is long gone.
   * Exactly one is given. Everything below the pane id is shared, which is the
   * point: the live transcript, the composer and the quick keys are the same
   * code either way.
   */
  let {
    taskId,
    paneId,
    expectedPaneId,
    expectedOccupant,
    paneMeta,
    unlinked = false,
    onBack,
    onComposerFocus,
  }: {
    taskId?: number;
    paneId?: string;
    /** Intended pane destination from an Open Loop (never activates sessionOnly or fabricates live binding). */
    expectedPaneId?: string;
    /** Authoritative expected occupant snapshot from an Open Loop (Audit P0.2). */
    expectedOccupant?: PaneOccupant;
    paneMeta?: FleetPane;
    /** Explicit flag from Fleet/ProjectDetail for unlinked running tasks (Audit B2). */
    unlinked?: boolean;
    onBack: () => void;
    onComposerFocus?: (focused: boolean) => void;
  } = $props();

  /** True when this screen was opened on a pane rather than on a task. */
  const sessionOnly = $derived(paneId !== undefined);
  const linkedTaskId = $derived(taskId ?? paneMeta?.task?.id);

  let task = $state<TaskDetail | null>(null);
  let loadingTask = $state(true);
  let taskError = $state<string | null>(null);

  /**
   * True when Fleet classifies this task as having no verified live pane (Audit B2).
   * Unlinked tasks ALWAYS stay in read-only history mode so a recycled `session_ref`
   * can never open or write into an unrelated live pane.
   */
  const taskIsUnlinked = $derived(
    !sessionOnly && (Boolean(unlinked) || app.isTaskUnlinkedInFleet(taskId, task?.status))
  );

  // Live mode state.
  let paneText = $state('');
  let paneStatus = $state<AgentStatus>('unknown');
  let paneLabel = $state<string | undefined>(undefined);
  let paneGone = $state(false);
  let paneError = $state<string | null>(null);
  /** Set when the bridge answered but could not reach the machine the pane is on. */
  let machineUnreachable = $state(false);
  let paneFailures = 0;
  /**
   * Whether any read has come back with an answer, as opposed to having run.
   *
   * This replaces a `firstRead` flag cleared in the read's `finally`, which
   * went false on a read that threw. The difference is the whole bug: a bridge
   * that failed on the first call put "This session has not printed anything
   * yet" on screen — a statement about the agent — when nothing had been read
   * at all, and it stood for up to two more poll intervals before the failure
   * count reached three and the error banner replaced it. Only a read that
   * answered can say what the agent has or has not printed.
   */
  let paneAnswered = $state(false);
  let view = $state<'messages' | 'terminal' | 'events'>('messages');
  /** Set when a finished task's session is still alive and the user opened it. */
  let forceLive = $state(false);
  let sessionAlive = $state(false);
  let menuOpen = $state(false);
  /** Freshest occupant metadata observed from read/pane/sync refreshes. */
  let lastReadMeta = $state<Partial<PaneRead> | null>(null);
  let freshPaneMeta = $state<Partial<Pane> | null>(null);
  let syncPaneMeta = $state<SyncPaneRecord | null>(null);
  /**
   * Single coherent occupant pinned to the conversation and composer draft (Audit B1).
   * Once pinned, background polls NEVER silently retarget it; any change locks the
   * composer until the user explicitly accepts a verified refresh.
   */
  let pinnedOccupant = $state<PaneOccupant | null>(null);
  /** Incremented whenever a new occupant is accepted to clear any old draft (Audit B1). */
  let draftEpoch = $state(0);
  /** Set when occupant identity changed (live poll mismatch or HTTP 409). */
  let occupantConflict = $state<string | null>(null);
  let refreshingConflict = $state(false);
  /** Set while verifying initial occupant identity on cold start / guarded hubs (Audit B1/B4). */
  let identityLoading = $state(false);
  let identityError = $state<string | null>(null);
  /** Set when a guarded write returns HTTP 501 `guarded_io_unsupported` (Phase 2A §3.2). */
  let guardedUnsupportedNote = $state<string | null>(null);
  /** True while verifying a task's destination pane via GET /projtrack/fleet (Audit v3 B2). */
  let verifyingTaskFleet = $state(false);
  /** Human-readable status when Fleet verification fails or is unavailable (Audit v4 Bug B). */
  let taskFleetStatus = $state<string | null>(null);
  let destroyed = false;

  /** Locally echoed sends, shown at 60% until the pane read contains them or 5s
   *  pass, whichever comes first (section 5.3a). */
  let pending = $state<{ text: string; at: number }[]>([]);

  let scroller: HTMLDivElement | undefined = $state();
  let atBottom = $state(true);
  let showJump = $state(false);

  /**
   * How much scrollback this screen is reading, and whether a wider read is in
   * flight (section 5.3a).
   *
   * The poll asks for `PANE_LINES` until Casper taps "Earlier", and for
   * `PANE_LINES_MAX` from then until the screen closes. It stays widened on
   * purpose: dropping back to 200 on the next tick would take the history away
   * two seconds after it arrived.
   */
  let paneLines = $state(PANE_LINES);
  let expanding = $state(false);

  /**
   * When Fleet is active and a task is opened by `taskId`, resolve the exact
   * verified Fleet pane associated with this task so a moved task ALWAYS targets
   * its verified `bridge_pane_id` rather than a recycled historical `session_ref`
   * (Audit v2 B2).
   */
  const verifiedTaskPane = $derived(
    !sessionOnly ? app.verifiedFleetPaneForTask(taskId) : undefined
  );

  /**
   * The bridge pane id for this task's session.
   *
   * The ledger stores `box:w6:p1` and the bridge addresses `box/w6:p1`, so
   * every call that reaches a pane goes through this rather than through
   * session_ref directly. When Fleet provides a verified task pane, that exact
   * `bridge_pane_id` supersedes any stale historical `session_ref`.
   */
  const bridgePaneId = $derived(
    paneId ??
      (verifiedTaskPane
        ? verifiedTaskPane.bridge_pane_id
        : expectedPaneId ?? paneIdForRef(task?.session_ref, app.machineNames))
  );
  /**
   * Which machine this session is on, shown when it is not this laptop.
   */
  const sessionMachine = $derived(
    paneId
      ? machineForPaneId(paneId)
      : verifiedTaskPane
        ? machineForPaneId(verifiedTaskPane.bridge_pane_id)
        : expectedPaneId
          ? machineForPaneId(expectedPaneId)
          : machineForRef(task?.session_ref, app.machineNames)
  );
  /**
   * True while a `<machine>:<id>` ref has no machine list to resolve against.
   * Verified Fleet panes already carry a bridge-issued `bridge_pane_id`.
   */
  const refPending = $derived(
    sessionOnly || Boolean(verifiedTaskPane) || Boolean(expectedPaneId)
      ? false
      : isRefUnresolved(task?.session_ref, app.machineNames)
  );

  /**
   * True when the machine this session is on is known to be down.
   *
   * Two sources, and they are split because only one of them can gate a poll.
   * `machineListedDown` is the bridge's own /machines list, which keeps arriving
   * from App's poll whether or not this screen reads anything, so the gate
   * clears itself the moment the machine answers again. `machineUnreachable` is
   * the 503 a read against a down machine returns; gating on that would switch
   * off the only call that could clear it. The banner reads both, the poll gate
   * reads the list alone.
   *
   * Only for a session on another machine. `sessionMachine` is `local` both for
   * a genuinely local pane and for a remote ref the machine list has not
   * resolved yet, so naming it here would put "Can't reach local" on a laptop
   * session, and would do it in exactly the window where nothing is known.
   */
  /** Refreshed Fleet metadata ALWAYS takes priority over stale initial `paneMeta` (Audit B4). */
  const refreshedFleetPane = $derived(app.fleetPaneFor(bridgePaneId));
  const fleetPane = $derived(refreshedFleetPane ?? paneMeta);
  const fleetOffline = $derived(
    !!fleetPane && isPaneOffline(fleetPane, app.fleet?.machines ?? [], app.machines)
  );
  const fleetMachineOffline = $derived(app.isFleetMachineOffline(sessionMachine));
  const machineListedDown = $derived(
    isRemote(sessionMachine) && app.machines.some((m) => m.name === sessionMachine && !m.reachable)
  );
  const machineDown = $derived(isRemote(sessionMachine) && (machineUnreachable || machineListedDown));
  const offlineLocked = $derived(fleetOffline || fleetMachineOffline || machineDown);
  const offlineHostName = $derived(
    fleetMachineLabel(
      fleetPane?.machine || sessionMachine,
      app.fleet?.machines ?? [],
      app.machines
    )
  );

  /** The ledger crossed with the pane list, for the header and the banner. */
  const live = $derived(task ? liveTaskStatus(task, app.paneIndex, app.panesKnown, app.machineNames) : 'queued');

  // Live mode still turns on for a ledger-running task whose agent has stopped:
  // the transcript is the most useful thing on screen, and the composer is how
  // Casper answers. What changes is that the header stops calling it Running and
  // a banner says what actually happened.
  /**
   * Whether the pane list holds this pane. `undefined` until the list arrives.
   *
   * This, and not the agent's state, is what says a pane exists. A pane the list
   * holds is there whether its agent is working, blocked, idle or done; asking
   * about the agent instead conflated "the list has dropped it" with "the list
   * has it and it is not busy", and the second is most of the fleet.
   */
  const paneListed = $derived(
    !app.panesKnown || refPending || !bridgePaneId ? undefined : app.paneIndex.has(bridgePaneId)
  );

  /**
   * A 404 from the pane read, believed only when the pane list has dropped the
   * pane too.
   *
   * The list is the same signal every other screen judges this task by, and it
   * addresses the pane by the id the bridge itself issued. While it still holds
   * the pane, a 404 from the read is a failed read: the bridge answers 404 for
   * anything that is not a missing socket, its own 15 s exec timeout included.
   * Letting one win is what put "Pane gone" on a session that was running on
   * box, and then on every listed-but-idle pane whose read timed out once.
   */
  const paneReallyGone = $derived(paneIsGone(paneGone, paneListed));

  // Unlinked running tasks NEVER open in live mode (Audit B2).
  // Verified Fleet task panes open live even if historical `session_ref` is empty/stale.
  const isLive = $derived(
    taskIsUnlinked
      ? false
      : sessionOnly
        ? !paneReallyGone
        : !!task &&
            (Boolean(verifiedTaskPane) || Boolean(task.session_ref)) &&
            (task.status === 'running' || forceLive) &&
            !paneReallyGone
  );

  const shouldPoll = $derived(
    taskIsUnlinked
      ? false
      : shouldPollPane({
          hasSession:
            sessionOnly || Boolean(verifiedTaskPane) || (!!task && !!task.session_ref),
          ledgerRunning: sessionOnly || task?.status === 'running',
          forceLive,
          refPending,
          paneReallyGone,
          machineListedDown: machineListedDown || fleetOffline || fleetMachineOffline,
        })
  );

  /**
   * The pane read is the freshest signal; fall back to the polled pane list.
   *
   * While the ref is unresolved nothing has been read and the pane list cannot
   * be looked up either, so the only thing left is the ledger. Rendering that as
   * "Working" states a fact about the agent that nothing has checked, next to a
   * body that honestly says "Reading pane…". `pending` says that instead, and is
   * not `unknown`, whose label "No agent" would be a different false claim.
   */
  const headerStatus = $derived(
    paneReallyGone
      ? 'gone'
      : paneStatus !== 'unknown'
        ? paneStatus
        : refPending
          ? 'pending'
          : liveToPane(live)
  );

  /** Map a live task status onto the pane vocabulary the header line speaks. */
  function liveToPane(v: string): string {
    if (v === 'running') return 'working';
    if (v === 'blocked') return 'blocked';
    if (v === 'finished') return 'done';
    if (v === 'stalled') return 'idle';
    if (v === 'orphan') return 'gone';
    return 'unknown';
  }

  /** Shown when the ledger still calls this running but the agent has stopped. */
  const staleNote = $derived.by(() => {
    if (!task || task.status !== 'running' || !isSettled(live)) return null;
    if (live === 'finished') return 'This agent has finished. projtrack still lists the task as running.';
    if (live === 'stalled') return 'This agent stopped without reporting a result.';
    return 'No live session for this task. It is still listed as running.';
  });
  const blocks = $derived<Block[]>(paneText ? parsePane(paneText) : []);

  const visiblePending = $derived(
    pending.filter((p) => Date.now() - p.at < 5000 || !paneText.includes(p.text.slice(0, 40)))
  );

  async function loadTask() {
    // Opened on a pane with no linked task: there is no task to load, and asking
    // projtrack for one would raise a banner about a backend this screen does not need.
    if (linkedTaskId === undefined) {
      loadingTask = false;
      return;
    }
    try {
      task = await projtrack.task(app.settings, linkedTaskId);
      taskError = null;
      app.noteSuccess();
    } catch (e) {
      taskError = apiFailureText('projtrack', e, !!app.settings.token);
      app.noteFailure();
    } finally {
      loadingTask = false;
    }
  }

  /**
   * What the empty transcript is waiting for.
   *
   * It used to say "Reading pane…" in every case, including the two where
   * nothing is being read at all: `readPane` returns before it starts when the
   * ref cannot be resolved yet, so a bridge that never answers left that line
   * on screen for as long as the screen was open, under a header that said
   * "Finding session", with nothing anywhere naming the bridge. A wait with no
   * end and no reason is the one thing a status line must not be.
   */
  const waitingLabel = $derived(
    refPending && app.bridgeError
      ? app.bridgeError
      : refPending
        ? 'Finding the session…'
        : 'Reading pane…'
  );

  async function readPane(): Promise<boolean> {
    const paneId = bridgePaneId;
    if (!paneId || taskIsUnlinked) return false;
    // The machine list has not arrived, so `paneId` is not yet the id the
    // bridge knows. Asking anyway returns 404 for a live session.
    if (refPending) return false;
    try {
      const r = await bridge.read(app.settings, paneId, paneLines);
      // Re-render only when the text actually changed (section 5.3a).
      if (r.text !== paneText) {
        // The first transcript jumps; only later output glides in. Smoothing
        // the first one animated the whole scrollback past the reader, and in
        // a backgrounded window, where Chrome runs no animation frames, it
        // never arrived at all: the screen opened at the oldest line.
        const first = !paneText;
        paneText = r.text;
        await tick();
        if (atBottom) scrollToBottom(!first);
      }
      paneStatus = r.agent_status;
      if (
        r.terminal_id ||
        r.provider ||
        r.agent_session_id ||
        r.session_id ||
        typeof r.occupancy_seq === 'number'
      ) {
        lastReadMeta = r;
      }
      paneGone = false;
      paneError = null;
      machineUnreachable = false;
      paneFailures = 0;
      paneAnswered = true;
      app.noteSuccess();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        paneGone = true;
        paneError = null;
        machineUnreachable = false;
        return false;
      }
      if (e instanceof ApiError && e.status === 503) {
        machineUnreachable = true;
        paneError = null;
        paneFailures = 0;
        app.noteSuccess();
        return false;
      }
      machineUnreachable = false;
      paneFailures += 1;
      if (paneFailures >= 3)
        paneError = apiFailureText(
          `the pane bridge at ${app.settings.bridgeUrl}`,
          e,
          !!app.settings.token
        );
      app.noteFailure();
      return false;
    }
  }

  /** A finished task whose pane is still alive gets an "Open session" button. */
  async function checkSession() {
    // Already in the live view, or explicitly unlinked: never offer a recycled ref.
    if (sessionOnly || taskIsUnlinked) return;
    if (!task?.session_ref || task.status === 'running') return;
    // When Fleet is active, never probe a historical session_ref unless Fleet
    // verified a live pane belonging to this exact task (Audit v2 B2).
    if (app.fleet && !app.fleetLegacyFallback && !verifiedTaskPane) {
      sessionAlive = false;
      return;
    }
    // Same unresolved-ref race as readPane: a 404 here would report a live
    // session on another machine as dead.
    if (refPending) return;
    try {
      const p = await bridge.pane(app.settings, bridgePaneId);
      sessionAlive = true;
      paneLabel = p.label;
    } catch {
      sessionAlive = false;
    }
  }

  /**
   * Widen this screen's read to the whole window herdr will give (section 5.3a).
   *
   * The extra lines arrive above what is already on screen, so the viewport is
   * held at its distance from the bottom rather than its offset from the top:
   * anchoring to the top would leave Casper looking at a point ~800 lines
   * further back than the one they tapped from.
   */
  async function expandScrollback() {
    if (paneLines >= PANE_LINES_MAX || expanding) return;
    expanding = true;
    const fromBottom = scroller ? scroller.scrollHeight - scroller.scrollTop : 0;
    const wasAtBottom = atBottom;
    paneLines = PANE_LINES_MAX;
    try {
      await readPane();
    } finally {
      expanding = false;
    }
    await tick();
    // At the bottom, readPane has already scrolled there and that is where the
    // newest output belongs; only a scrolled-up viewport needs holding.
    if (scroller && !wasAtBottom) scroller.scrollTop = scroller.scrollHeight - fromBottom;
  }

  function scrollToBottom(smooth = false) {
    if (!scroller) return;
    if (typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }

  function onScroll() {
    if (!scroller) return;
    const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    atBottom = gap < 24;
    // Autoscroll stops once the user is more than 80px up (section 5.3a).
    showJump = gap > 80;
  }

  const currentPane = $derived(bridgePaneId ? app.paneIndex.get(bridgePaneId) : undefined);

  // Coherent occupant observations from each live source (never blended across different occupants).
  // When opened from an Open Loop, `expectedOccupant` ALWAYS takes precedence as the initial
  // expected identity so a recycled live Fleet occupant cannot silently replace it (Audit P0.2).
  const initialMetaOccupant = $derived(expectedOccupant ?? extractOccupantFromFleetPane(paneMeta));
  const observedReadOccupant = $derived(extractOccupantFromRead(lastReadMeta));
  const observedFreshPaneOccupant = $derived(extractOccupantFromPane(freshPaneMeta, 'pane'));
  const observedSyncOccupant = $derived(extractOccupantFromSyncPane(syncPaneMeta));
  const observedFleetOccupant = $derived(extractOccupantFromFleetPane(refreshedFleetPane));
  const observedPolledPaneOccupant = $derived(extractOccupantFromPane(currentPane, 'live'));

  function liveObservations(): PaneOccupant[] {
    return [
      observedReadOccupant,
      observedFreshPaneOccupant,
      observedSyncOccupant,
      observedFleetOccupant,
      observedPolledPaneOccupant,
    ].filter((o): o is PaneOccupant => o !== null);
  }

  /**
   * Pin one coherent occupant identity on entry and lock immediately if ANY live
   * source later observes a different occupant (Audit B1, B4, & P0.2).
   */
  $effect(() => {
    if (taskIsUnlinked) return;
    const obs = liveObservations();
    const initial = initialMetaOccupant;

    // If opened from a loop naming a specific pane and Fleet now maps the task to a
    // different pane, lock into read-only conflict mode rather than silently retargeting.
    if (
      !sessionOnly &&
      expectedPaneId &&
      verifiedTaskPane &&
      verifiedTaskPane.bridge_pane_id !== expectedPaneId
    ) {
      if (!pinnedOccupant && initial) pinnedOccupant = initial;
      if (!occupantConflict) {
        occupantConflict = `Task pane changed (${expectedPaneId} -> ${verifiedTaskPane.bridge_pane_id})`;
      }
      return;
    }

    if (!pinnedOccupant) {
      if (occupantConflict) return;
      if (initial) {
        // If live/refreshed sources already disagree with the pane card the user tapped,
        // pin the expected occupant and lock immediately so no draft can target a newcomer.
        for (const o of obs) {
          const diff = occupantChanged(initial, o);
          if (diff) {
            pinnedOccupant = initial;
            occupantConflict = diff;
            return;
          }
        }
      }
      const resolved = resolveConsistentOccupant([...obs, initial]);
      if (!resolved.ok) {
        pinnedOccupant = initial ?? obs[0] ?? null;
        occupantConflict = resolved.reason;
        return;
      }
      if (resolved.occupant) {
        pinnedOccupant = resolved.occupant;
        identityError = null;
        // Clear any pre-pin draft so text entered before identity resolved can
        // never retarget onto a newly observed occupant (Audit v2 B1).
        draftEpoch += 1;
      }
      return;
    }

    // Already pinned: check every live observation against the pinned occupant.
    for (const o of obs) {
      const diff = occupantChanged(pinnedOccupant, o);
      if (diff) {
        if (!occupantConflict) occupantConflict = diff;
        return;
      }
    }

    // Only enrich missing occupancy_seq when every identity field matches the pinned occupant.
    if (pinnedOccupant.occupancy_seq === undefined) {
      const seqSource = obs.find((o) => o.occupancy_seq !== undefined);
      if (seqSource?.occupancy_seq !== undefined) {
        pinnedOccupant = { ...pinnedOccupant, occupancy_seq: seqSource.occupancy_seq };
      }
    }
  });

  function syncLookupTarget(paneIdValue: string): { machine: string; barePaneId: string } {
    const slash = paneIdValue.indexOf('/');
    if (slash > 0) {
      return {
        machine: paneIdValue.slice(0, slash),
        barePaneId: paneIdValue.slice(slash + 1),
      };
    }
    const localCanon =
      app.fleet?.hub_machine ||
      app.machines.find((m) => m.name === LOCAL)?.label ||
      LOCAL;
    return { machine: localCanon, barePaneId: paneIdValue };
  }

  /**
   * Actively fetch live occupant identity on cold start, newly opened tabs, and
   * deep links before enabling writes (Audit v4 Bug B & B1/B4).
   * Never unlocks unguarded writes when durable identity is missing.
   */
  async function fetchPaneIdentity(paneIdValue: string): Promise<void> {
    if (!paneIdValue || taskIsUnlinked || refPending || offlineLocked) return;
    identityLoading = true;
    identityError = null;
    try {
      let gotAny = false;
      if (typeof bridge.pane === 'function') {
        try {
          const p = await bridge.pane(app.settings, paneIdValue);
          if (destroyed) return;
          freshPaneMeta = p;
          if (extractOccupantFromPane(p, 'pane')) {
            gotAny = true;
          }
        } catch {
          if (destroyed) return;
        }
      }
      if (!app.fleetLegacyFallback && typeof projtrack.syncPane === 'function') {
        try {
          const { machine, barePaneId } = syncLookupTarget(paneIdValue);
          const res = await projtrack.syncPane(app.settings, { machine, paneId: barePaneId });
          if (destroyed) return;
          if (res?.found && res.pane) {
            syncPaneMeta = res.pane;
            if (extractOccupantFromSyncPane(res.pane)) {
              gotAny = true;
            }
          }
        } catch {
          /* optional on older hubs */
        }
      }
      if (destroyed) return;
      if (!pinnedOccupant && !gotAny && !liveObservations().length) {
        identityError =
          'Durable terminal and session identity could not be verified — composer is locked in read-only mode.';
      }
    } finally {
      identityLoading = false;
    }
  }

  const preconditions = $derived(preconditionsForOccupant(pinnedOccupant));

  function handleSendError(err: unknown, revertText?: string): false {
    if (revertText !== undefined) {
      pending = pending.filter((p) => p.text !== revertText);
    }
    if (isOccupantChangedError(err)) {
      // Never retry into a changed occupant; pause composer and ask user to refresh.
      occupantConflict = occupantChangedReason(err);
      guardedUnsupportedNote = null;
      app.showToast('Pane occupant changed — refresh before sending', 'alert');
      return false;
    }
    if (isGuardedIoUnsupportedError(err)) {
      guardedUnsupportedNote = guardedIoUnsupportedReason(err);
      app.showToast('Guarded write not supported for this operation', 'alert');
      return false;
    }
    app.showToast(err instanceof Error ? err.message : 'Send failed', 'alert');
    return false;
  }

  /**
   * Refresh Fleet to positively verify a running task's live pane binding while
   * Fleet is pending or recovering from an outage (Audit v3 B2 / v4 Bug B).
   * Even on 404/501/503, task-based writes remain strictly read-only without
   * positive Fleet verification.
   */
  async function verifyTaskFleet(): Promise<void> {
    if (sessionOnly || typeof projtrack.fleet !== 'function') return;
    if (verifyingTaskFleet) return;
    verifyingTaskFleet = true;
    taskFleetStatus = null;
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    try {
      const next = await projtrack.fleet(reqSettings);
      if (destroyed || reqConnGen !== app.connectionGeneration) return;
      app.setFleet(next, reqConnGen);
    } catch (e) {
      if (destroyed || reqConnGen !== app.connectionGeneration) return;
      if (isFleetUnsupportedError(e)) {
        app.fleetLegacyFallback = true;
        taskFleetStatus =
          'This hub does not expose Fleet verification — task composer stays read-only to prevent writing to a recycled pane.';
      } else {
        taskFleetStatus =
          'Fleet is currently unavailable — task composer stays read-only until the task pane binding is verified.';
      }
    } finally {
      verifyingTaskFleet = false;
    }
  }

  /**
   * Synchronous pre-flight guard check right before any send/keys/text call (Audit v4 Bug B).
   * Strictly requires BOTH positive task-to-pane verification (for task routes) AND
   * durable occupant identity (`terminal_id` + non-empty `agent_session_id`).
   * Zero unguarded or unverified writes are ever permitted from TaskDetail.
   */
  function preflightGuardCheck(): boolean {
    if (taskIsUnlinked || refPending || offlineLocked || occupantConflict) return false;
    // B2 (v4): ALL task-based writes require positive task-to-pane verification —
    // including during Fleet outages (503/501/network) and legacy 404 fallback.
    if (!sessionOnly && (!hasVerifiedTaskBinding || taskDestinationUnverified)) {
      app.showToast('Task pane binding not verified — read-only mode', 'alert');
      return false;
    }
    // A2 + B1/B4 (v4): ALL TaskDetail writes require a pinned durable occupant
    // carrying both `terminal_id` and non-empty `agent_session_id`.
    if (identityUnverified || !pinnedOccupant || !isOccupantGuardComplete(pinnedOccupant)) {
      identityError =
        'Durable terminal and session identity is required before sending — nothing sent.';
      app.showToast('Durable occupant identity required — nothing sent', 'alert');
      return false;
    }
    for (const o of liveObservations()) {
      const diff = occupantChanged(pinnedOccupant, o);
      if (diff) {
        occupantConflict = diff;
        app.showToast('Pane occupant changed — refresh before sending', 'alert');
        return false;
      }
    }
    return true;
  }

  /**
   * Require a successful, LIVE, consistent occupant + transcript refresh before
   * clearing a 409/mismatch conflict lock (Audit v2 B3). Cached Fleet/sync data
   * alone can NEVER unlock a conflict when live lookups fail.
   */
  async function refreshAfterConflict() {
    const paneIdValue = bridgePaneId;
    if (!paneIdValue || refreshingConflict) return;
    refreshingConflict = true;
    try {
      let liveCandidate: PaneOccupant | null = null;
      let syncCandidate: PaneOccupant | null = null;
      let fleetCandidate: PaneOccupant | null = null;
      let readCandidate: PaneOccupant | null = null;

      if (typeof bridge.pane === 'function') {
        try {
          const p = await bridge.pane(app.settings, paneIdValue);
          if (destroyed) return;
          freshPaneMeta = p;
          liveCandidate = extractOccupantFromPane(p, 'pane');
        } catch {
          /* handled by strict live confirmation below */
        }
      }
      if (typeof bridge.panes === 'function') {
        try {
          const all = await bridge.panes(app.settings);
          if (destroyed) return;
          app.setPanes(all.panes ?? []);
          if (!liveCandidate) {
            const hit = (all.panes ?? []).find((x) => x.pane_id === paneIdValue);
            liveCandidate = extractOccupantFromPane(hit, 'live');
          }
        } catch {
          /* handled by strict live confirmation below */
        }
      }
      if (!app.fleetLegacyFallback && typeof projtrack.syncPane === 'function') {
        try {
          const { machine, barePaneId } = syncLookupTarget(paneIdValue);
          const res = await projtrack.syncPane(app.settings, { machine, paneId: barePaneId });
          if (destroyed) return;
          if (res?.found && res.pane) {
            syncPaneMeta = res.pane;
            syncCandidate = extractOccupantFromSyncPane(res.pane);
          }
        } catch {
          /* optional on older hubs */
        }
      }
      if (!app.fleetLegacyFallback && typeof projtrack.fleet === 'function') {
        const reqConnGen = app.connectionGeneration;
        const reqSettings = { ...app.settings };
        try {
          const refreshed = await projtrack.fleet(reqSettings);
          if (destroyed || reqConnGen !== app.connectionGeneration) return;
          app.setFleet(refreshed, reqConnGen);
          fleetCandidate = extractOccupantFromFleetPane(app.fleetPaneFor(paneIdValue));
        } catch {
          /* handled by strict live confirmation below */
        }
      }

      if (destroyed) return;
      const prevRead = lastReadMeta;
      lastReadMeta = null;
      const readOk = await readPane();
      if (destroyed) return;
      readCandidate = readOk ? extractOccupantFromRead(lastReadMeta) : null;
      if (!readOk && prevRead && !lastReadMeta) lastReadMeta = prevRead;

      if (!readOk) {
        occupantConflict =
          'Could not read the pane to confirm its new occupant — composer remains locked.';
        app.showToast('Refresh failed — composer remains locked', 'alert');
        return;
      }

      // B3: Require positive LIVE occupant confirmation (`bridge.pane`, `bridge.panes`,
      // or `bridge.read` carrying `terminal_id`). Cached Fleet/sync metadata alone
      // must NEVER clear a conflict lock when live bridge lookups fail.
      const hasLiveConfirmation = Boolean(liveCandidate || readCandidate);
      if (!hasLiveConfirmation) {
        occupantConflict =
          'Could not confirm the live pane occupant (live lookup unavailable) — composer remains locked.';
        app.showToast('Live occupant check failed — composer remains locked', 'alert');
        return;
      }

      const resolved = resolveConsistentOccupant([
        liveCandidate,
        readCandidate,
        syncCandidate,
        fleetCandidate,
      ]);

      if (!resolved.ok) {
        occupantConflict = `Pane identity sources disagree (${resolved.reason}) — try refreshing again.`;
        app.showToast('Pane identity not consistent yet — composer remains locked', 'alert');
        return;
      }

      if (!resolved.occupant) {
        occupantConflict =
          'Could not verify the new pane occupant identity — composer remains locked.';
        app.showToast('Could not confirm occupant — composer remains locked', 'alert');
        return;
      }

      pinnedOccupant = resolved.occupant;
      occupantConflict = null;
      identityError = null;
      guardedUnsupportedNote = null;
      draftEpoch += 1;
      app.showToast('Pane refreshed');
    } finally {
      refreshingConflict = false;
    }
  }

  async function sendText(text: string): Promise<boolean> {
    const paneIdValue = bridgePaneId;
    if (!paneIdValue) return false;
    if (!preflightGuardCheck() || !preconditions) return false;
    pending = [...pending, { text, at: Date.now() }];
    try {
      await bridge.send(app.settings, paneIdValue, text, isShellPane, preconditions);
      app.showToast('Sent');
      await readPane();
      return true;
    } catch (e) {
      return handleSendError(e, text);
    }
  }

  async function sendKey(key: string) {
    const paneIdValue = bridgePaneId;
    if (!paneIdValue) return;
    if (!preflightGuardCheck() || !preconditions) return;
    try {
      await bridge.keys(app.settings, paneIdValue, [key], preconditions);
      app.showToast('Sent');
      setTimeout(() => void readPane(), 250);
    } catch (e) {
      handleSendError(e);
    }
  }

  async function sendDigit(digit: string) {
    const paneIdValue = bridgePaneId;
    if (!paneIdValue) return;
    if (!preflightGuardCheck() || !preconditions) return;
    try {
      await bridge.text(app.settings, paneIdValue, digit, preconditions);
      setTimeout(() => void readPane(), 250);
    } catch (e) {
      handleSendError(e);
    }
  }

  // Both of these write to a projtrack row. Neither is reachable without one:
  // the note composer belongs to history/events mode and the menu is only offered
  // when a task loaded, so the guard is the type's, not a case to handle.
  async function addNote(note: string) {
    if (linkedTaskId === undefined) return;
    try {
      await projtrack.addNote(app.settings, linkedTaskId, note);
      app.showToast('Note added');
      await loadTask();
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not add note', 'alert');
    }
  }

  async function abandon() {
    if (linkedTaskId === undefined) return;
    try {
      await projtrack.setTaskStatus(app.settings, linkedTaskId, 'abandoned');
      app.showToast('Marked abandoned');
      await loadTask();
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not update', 'alert');
    }
  }

  onMount(() => {
    // A session opened on its pane reads immediately (unless cached offline):
    // always run identity verification on cold start unless legacy fallback is already confirmed.
    if (sessionOnly && !fleetOffline && !fleetMachineOffline) {
      void readPane();
      if (!pinnedOccupant && bridgePaneId) {
        void fetchPaneIdentity(bridgePaneId);
      }
    }
    void loadTask().then(() => {
      if (destroyed || taskIsUnlinked) return;
      void checkSession();
      if (
        !sessionOnly &&
        task?.status === 'running' &&
        !hasVerifiedTaskBinding &&
        !app.fleet
      ) {
        void verifyTaskFleet();
      }
      if (
        !sessionOnly &&
        task?.status === 'running' &&
        (Boolean(verifiedTaskPane) || Boolean(task.session_ref)) &&
        !fleetOffline &&
        !fleetMachineOffline
      ) {
        void readPane();
        if (!pinnedOccupant && bridgePaneId) {
          void fetchPaneIdentity(bridgePaneId);
        }
      }
    });

    const paneTimer = setInterval(() => {
      if (app.visible && shouldPoll) void readPane();
    }, app.intervals.pane);
    const taskTimer = setInterval(() => {
      if (app.visible && linkedTaskId !== undefined) void loadTask();
    }, 15_000);
    return () => {
      destroyed = true;
      clearInterval(paneTimer);
      clearInterval(taskTimer);
    };
  });

  let wasVisible = true;
  $effect(() => {
    const now = app.visible;
    if (now && !wasVisible && shouldPoll) void readPane();
    wasVisible = now;
  });

  // Offline-to-online recovery: when a sleeping machine reconnects while this
  // pane is open, fetch fresh transcript + occupant identity automatically.
  let wasOfflineLocked = false;
  $effect(() => {
    const now = offlineLocked;
    if (wasOfflineLocked && !now && !taskIsUnlinked && bridgePaneId) {
      void readPane();
      if (!app.fleetLegacyFallback) void fetchPaneIdentity(bridgePaneId);
    }
    wasOfflineLocked = now;
  });

  // The first read of a remote session usually cannot happen on mount: the
  // machine list comes from App's own poll and may land after this screen does.
  // Reading on the edge where the ref becomes resolvable shows a box task's
  // transcript as soon as the list arrives, rather than a pane interval later.
  // It also clears a `paneGone` left over from a read that raced the list.
  let wasPending = false;
  $effect(() => {
    const pending = refPending;
    if (wasPending && !pending) {
      paneGone = false;
      if (shouldPoll) {
        void readPane();
        if (!pinnedOccupant && !app.fleetLegacyFallback && bridgePaneId) {
          void fetchPaneIdentity(bridgePaneId);
        }
      } else {
        void checkSession();
      }
    }
    wasPending = pending;
  });

  // Opening the live view of a still-alive finished session starts its poll.
  $effect(() => {
    if (forceLive && !paneText && !taskIsUnlinked) {
      void readPane();
      if (!pinnedOccupant && !app.fleetLegacyFallback && bridgePaneId) {
        void fetchPaneIdentity(bridgePaneId);
      }
    }
  });

  // When Fleet arrives and resolves a task's verified destination onto a different
  // pane (e.g. historical `w2:p1` -> verified `w2:p2`), reset stale pane identity
  // & transcript cleanly so the composer only ever binds to the verified pane (Audit v3 B2).
  let lastActivePaneId = '';
  $effect(() => {
    const nextPane = bridgePaneId;
    if (!nextPane) return;
    if (lastActivePaneId && nextPane !== lastActivePaneId) {
      if (expectedPaneId && nextPane !== expectedPaneId) {
        occupantConflict = `Task pane changed (${expectedPaneId} -> ${nextPane})`;
        lastActivePaneId = nextPane;
        return;
      }
      pinnedOccupant = null;
      lastReadMeta = null;
      freshPaneMeta = null;
      syncPaneMeta = null;
      paneText = '';
      paneAnswered = false;
      paneGone = false;
      occupantConflict = null;
      identityError = null;
      guardedUnsupportedNote = null;
      draftEpoch += 1;
      if (!taskIsUnlinked && !refPending && !offlineLocked) {
        void readPane();
        if (!app.fleetLegacyFallback) void fetchPaneIdentity(nextPane);
      }
    }
    lastActivePaneId = nextPane;
  });

  /**
   * What the history line calls this task, and which vocabulary says it.
   *
   * Normally the ledger's own word in the task vocabulary. With the pane gone
   * that word is still "running", which put "Running · 14 min ago" directly
   * above a banner reading "Pane gone": the header and the banner describing
   * one task two ways. The live vocabulary has the honest word for it,
   * `orphan`, "Session gone" - the ledger says running and there is no such
   * pane. Saying `abandoned` instead would invent a ledger state projtrack has
   * not written.
   */
  const histStatus = $derived<{ domain: 'task' | 'live'; value: string }>(
    paneReallyGone && task?.status === 'running'
      ? { domain: 'live', value: 'orphan' }
      : { domain: 'task', value: task?.status ?? 'queued' }
  );

  /** History events grouped with a divider whenever the day changes. */
  const events = $derived(task?.events ?? []);

  /**
   * What the header calls this screen.
   *
   * A task has a title. A session has whatever the pane list calls it, which is
   * the agent's own name where it set one and the workspace label otherwise;
   * the pane id is the last resort, and is at least unambiguous.
   */
  const isShellPane = $derived(
    pinnedOccupant
      ? pinnedOccupant.provider === 'shell' || pinnedOccupant.has_agent === false
      : (freshPaneMeta?.provider ?? currentPane?.provider ?? fleetPane?.provider) === 'shell' ||
          (freshPaneMeta?.has_agent ?? currentPane?.has_agent ?? fleetPane?.has_agent) === false
  );

  const screenTitle = $derived.by(() => {
    if (!sessionOnly) return task?.title ?? '';
    return (
      fleetPane?.tab_label ||
      fleetPane?.task?.title ||
      currentPane?.label ||
      paneLabel ||
      fleetPane?.workspace_label ||
      bridgePaneId
    );
  });

  /**
   * Strict fail-closed identity & destination gates (Audit v4 Bug B):
   * - NO `legacyConfirmed` exemption may ever unlock unguarded or unverified writes.
   * - Every TaskDetail write requires a pinned durable occupant (`terminal_id` +
   *   non-empty `agent_session_id`), and every task-based write additionally
   *   requires positive Fleet/explicit task-to-pane verification.
   */
  const identityUnverified = $derived(!pinnedOccupant);

  const hasVerifiedTaskBinding = $derived(
    sessionOnly ||
      app.hasVerifiedTaskPane(taskId, bridgePaneId) ||
      (paneMeta?.task?.id === taskId &&
        Boolean(bridgePaneId) &&
        bridgePaneId === (paneMeta?.bridge_pane_id || paneMeta?.pane_id))
  );
  const taskDestinationUnverified = $derived(
    !sessionOnly && !hasVerifiedTaskBinding && (task?.status === 'running' || forceLive)
  );

  const guardIncompleteReason = $derived(
    pinnedOccupant ? occupantGuardIncompleteReason(pinnedOccupant) : null
  );

  const composerDisabled = $derived(
    paneReallyGone ||
      refPending ||
      offlineLocked ||
      !!occupantConflict ||
      identityUnverified ||
      taskDestinationUnverified ||
      Boolean(guardIncompleteReason)
  );
  const composerPlaceholder = $derived(
    occupantConflict
      ? 'Pane occupant changed — refresh to send'
      : offlineLocked
        ? `${offlineHostName} is offline — reconnect to send`
        : refPending
          ? isShellPane
            ? 'Run shell command…'
            : 'Message this session…'
          : taskDestinationUnverified
            ? verifyingTaskFleet
              ? 'Verifying task pane binding…'
              : 'Read-only — task pane unverified'
            : identityUnverified
              ? identityLoading || !paneAnswered
                ? 'Verifying pane identity…'
                : 'Pane identity unverified — refresh to send'
              : guardIncompleteReason
                ? 'Session identity required to send'
                : isShellPane
                  ? 'Run shell command…'
                  : 'Message this session…'
  );
</script>

<Header title={screenTitle} onBack={onBack} compact onMore={task ? () => (menuOpen = true) : undefined}>
  {#snippet subtitle()}
    {#if task || sessionOnly}
      {#if isLive}
        <!-- The ledger's ref where there is one, so the line keeps naming the
             session the way the task does; the bridge's own id otherwise. -->
        <LiveStatusLine
          agentStatus={headerStatus}
          paneId={verifiedTaskPane?.bridge_pane_id ?? task?.session_ref ?? bridgePaneId}
          machine={sessionMachine}
          label={sessionOnly ? undefined : paneLabel}
        />
      {:else if task}
        <!-- `histStatus` rather than `task.status`: with the pane gone the
             ledger still says running, and printing that put "Running" directly
             above a banner reading "Pane gone". -->
        <div class="hist-status">
          <StatusDot domain={histStatus.domain} value={histStatus.value} size={9} />
          <span class="t-meta">
            {statusSpec(histStatus.domain, histStatus.value).label} · {relativeTime(task.updated_at)}
          </span>
        </div>
      {/if}
    {/if}
  {/snippet}
</Header>

{#if machineDown}
  <!-- The bridge answered; it just cannot reach the machine. Saying "can't
       reach the pane bridge" here sent Casper to check a service that was up. -->
  <div class="pad">
    <ErrorBanner
      text="Can't reach {sessionMachine}. The pane bridge is up."
      onRetry={() => void readPane()}
    />
  </div>
{:else if fleetOffline || fleetMachineOffline}
  <div class="pad" data-testid="offline-pane-banner">
    <ErrorBanner text="{offlineHostName} is offline — reconnect to send." />
  </div>
{:else if paneReallyGone}
  <div class="pad"><ErrorBanner text="Pane gone" /></div>
{:else if staleNote}
  <div class="pad"><p class="t-meta stale">{staleNote}</p></div>
{/if}

{#if fleetPane?.task?.placement_mismatch}
  <div class="pad">
    <p class="t-meta stale" data-testid="placement-mismatch-note">
      Pane moved — linked task belongs to another project.
    </p>
  </div>
{/if}

{#if isLive}
  <div class="pad toggle">
    <SegmentedFilter
      options={task
        ? [
            { value: 'messages', label: 'Messages' },
            { value: 'terminal', label: 'Terminal' },
            { value: 'events', label: 'Events' },
          ]
        : [
            { value: 'messages', label: 'Messages' },
            { value: 'terminal', label: 'Terminal' },
          ]}
      value={view}
      onChange={(v) => (view = v as 'messages' | 'terminal' | 'events')}
    />
  </div>

  <div class="scroll" bind:this={scroller} onscroll={onScroll}>
    {#if view === 'events' && task}
      {#if task.result_summary?.trim()}
        <SectionLabel text="Result" />
        <div class="result t-body selectable">{task.result_summary}</div>
      {/if}
      {#if events.length}
        <SectionLabel text="History" />
        {#each events as ev, i (ev.id)}
          {#if i === 0 || dayKey(ev.created_at) !== dayKey(events[i - 1].created_at)}
            <TimeDivider label={dayLabel(ev.created_at)} />
          {/if}
          <div class="event">
            <span class="mono time">{clockTime(ev.created_at)}</span>
            <span class="t-body note selectable">{ev.note}</span>
          </div>
        {/each}
      {:else if !task.result_summary?.trim()}
        <EmptyState text="Nothing recorded for this task yet" />
      {/if}
    {:else}
      <!-- Both views read the same text, so the scrollback control sits above
           the switch rather than inside the messages branch. -->
      {#if paneText}
        {#if paneLines < PANE_LINES_MAX}
          <button class="earlier t-meta" onclick={() => void expandScrollback()} disabled={expanding}>
            {expanding ? 'Loading earlier…' : '↑ Earlier'}
          </button>
        {:else}
          <p class="earlier-end t-meta">Start of available scrollback</p>
        {/if}
      {/if}
      {#if !paneText && !paneAnswered}
        {#if fleetOffline || fleetMachineOffline}
          <EmptyState text="{offlineHostName} is offline. Live output will appear once it reconnects." />
        {:else}
          <p class="t-meta center">{waitingLabel}</p>
        {/if}
      {:else if !paneText}
        <EmptyState text="This session has not printed anything yet" />
      {:else if view === 'terminal'}
        <TerminalView text={paneText} />
      {:else}
        {#each blocks as b, i (i)}
          {#if b.kind === 'message'}
            <MessageBlock text={b.text} />
          {:else if b.kind === 'tool'}
            <ToolLine head={b.head} result={b.result} />
          {:else if b.kind === 'user'}
            <UserBlock text={b.text} />
          {:else if b.kind === 'dialog'}
            <DialogCard lines={b.lines} />
          {:else if b.kind === 'spinner'}
            <SpinnerLine word={b.word} elapsed={b.elapsed} />
          {:else if b.kind === 'raw'}
            <TerminalView text={b.text} />
          {/if}
        {/each}
        {#each visiblePending as p (p.at)}
          <UserBlock text={p.text} pending />
        {/each}
      {/if}
    {/if}
  </div>

  {#if showJump && view !== 'events'}
    <button class="jump" onclick={() => { scrollToBottom(true); showJump = false; atBottom = true; }}>
      ⌄ latest
    </button>
  {/if}

  <div class="foot">
    {#if occupantConflict}
      <div class="conflict-banner" role="alert" data-testid="occupant-conflict-banner">
        <div class="conflict-text">
          <strong>Pane occupant changed</strong>
          <span>
            {occupantConflict} Nothing was sent to avoid typing into the wrong agent.
          </span>
        </div>
        <button
          type="button"
          class="conflict-refresh"
          disabled={refreshingConflict}
          onclick={() => void refreshAfterConflict()}
        >
          {refreshingConflict ? 'Refreshing…' : 'Refresh pane'}
        </button>
      </div>
    {:else if taskDestinationUnverified}
      <div class="conflict-banner" role="alert" data-testid="task-unverified-banner">
        <div class="conflict-text">
          <strong>Read-only — task pane unverified</strong>
          <span>
            {taskFleetStatus ??
              'Waiting for Fleet to verify which live pane belongs to this task before enabling sends.'}
          </span>
        </div>
        <button
          type="button"
          class="conflict-refresh"
          disabled={verifyingTaskFleet}
          onclick={() => void verifyTaskFleet()}
        >
          {verifyingTaskFleet ? 'Verifying…' : 'Verify pane'}
        </button>
      </div>
    {:else if identityError && identityUnverified}
      <div class="conflict-banner" role="alert" data-testid="identity-unverified-banner">
        <div class="conflict-text">
          <strong>Pane identity unverified</strong>
          <span>{identityError}</span>
        </div>
        <button
          type="button"
          class="conflict-refresh"
          disabled={identityLoading || refreshingConflict}
          onclick={() => void refreshAfterConflict()}
        >
          {refreshingConflict || identityLoading ? 'Refreshing…' : 'Refresh pane'}
        </button>
      </div>
    {:else if guardIncompleteReason}
      <div class="conflict-banner" role="alert" data-testid="incomplete-guard-banner">
        <div class="conflict-text">
          <strong>Session identity required</strong>
          <span>{guardIncompleteReason}</span>
        </div>
        <button
          type="button"
          class="conflict-refresh"
          disabled={refreshingConflict}
          onclick={() => void refreshAfterConflict()}
        >
          {refreshingConflict ? 'Refreshing…' : 'Refresh pane'}
        </button>
      </div>
    {/if}
    {#if guardedUnsupportedNote}
      <div class="conflict-banner" role="alert" data-testid="guarded-unsupported-banner">
        <div class="conflict-text">
          <strong>Guarded write not supported</strong>
          <span>{guardedUnsupportedNote}</span>
        </div>
        <button
          type="button"
          class="conflict-refresh"
          onclick={() => (guardedUnsupportedNote = null)}
        >
          Dismiss
        </button>
      </div>
    {/if}
    {#if paneError}
      <ErrorBanner
        text={paneError}
        onRetry={() => void readPane()}
      />
    {/if}
    {#if view === 'events' && task}
      <Composer placeholder="Add a note…" onSend={addNote} onFocusChange={onComposerFocus} />
    {:else}
      <Composer
        placeholder={composerPlaceholder}
        disabled={composerDisabled}
        {draftEpoch}
        onSend={sendText}
        onFocusChange={onComposerFocus}
      />
      <QuickKeys
        onKey={sendKey}
        onText={sendDigit}
        disabled={composerDisabled}
        alertDigits={paneStatus === 'blocked' && !offlineLocked}
      />
    {/if}
  </div>
{:else if sessionOnly}
  <!-- Opened on a pane the bridge no longer has. There is no ledger row behind
       this screen to fall back to, so it says that plainly rather than offering
       a note composer for a task that does not exist. -->
  <div class="scroll">
    <EmptyState text="This session is gone. The pane bridge no longer lists it." />
  </div>
{:else}
  <!-- 5.3b history mode -->
  <div class="scroll">
    {#if taskIsUnlinked}
      <div data-testid="unlinked-task-banner">
        <ErrorBanner text="No verified live pane for this task — opened in read-only history mode." />
      </div>
    {/if}
    {#if taskError}
      <ErrorBanner text={taskError} onRetry={loadTask} />
    {/if}

    {#if loadingTask && !task}
      <p class="t-meta center">Loading…</p>
    {:else if task}
      {#if sessionAlive && !forceLive && !taskIsUnlinked}
        <button class="open-session" onclick={() => (forceLive = true)}>Open session</button>
      {/if}

      {#if task.result_summary?.trim()}
        <SectionLabel text="Result" />
        <div class="result t-body selectable">{task.result_summary}</div>
      {/if}

      {#if events.length}
        <SectionLabel text="History" />
        {#each events as ev, i (ev.id)}
          {#if i === 0 || dayKey(ev.created_at) !== dayKey(events[i - 1].created_at)}
            <TimeDivider label={dayLabel(ev.created_at)} />
          {/if}
          <div class="event">
            <span class="mono time">{clockTime(ev.created_at)}</span>
            <span class="t-body note selectable">{ev.note}</span>
          </div>
        {/each}
      {:else if !task.result_summary?.trim()}
        <EmptyState text="Nothing recorded for this task yet" />
      {/if}
    {/if}
  </div>

  {#if !taskIsUnlinked}
    <div class="foot">
      <Composer placeholder="Add a note…" onSend={addNote} onFocusChange={onComposerFocus} />
    </div>
  {/if}
{/if}

<ActionSheet
  open={menuOpen}
  title={task?.title ?? ''}
  onClose={() => (menuOpen = false)}
  actions={[
    {
      label: 'Abandon task',
      destructive: true,
      disabled: !task || ['done', 'abandoned'].includes(task.status),
      onSelect: abandon,
    },
  ]}
/>

<style>
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px var(--pad-screen) 12px;
  }
  .pad {
    padding: 0 var(--pad-screen);
  }
  .toggle {
    padding-top: 8px;
    padding-bottom: 4px;
  }
  .foot {
    flex: none;
    padding: 4px var(--pad-screen) calc(8px + env(safe-area-inset-bottom));
    border-top: 1px solid var(--hairline);
    background: var(--bg);
  }
  .conflict-banner {
    display: flex;
    align-items: center;
    gap: 10px;
    background: color-mix(in srgb, var(--c-alert) 14%, var(--surface));
    border: 1px solid color-mix(in srgb, var(--c-alert) 45%, transparent);
    color: var(--c-alert);
    border-radius: var(--r-button);
    padding: 10px 12px;
    margin-bottom: 8px;
    font-size: 13px;
    line-height: 18px;
  }
  .conflict-text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .conflict-refresh {
    flex: none;
    min-height: 34px;
    padding: 0 10px;
    border-radius: var(--r-button);
    background: var(--c-alert);
    color: #fff;
    font-size: 12px;
    font-weight: 600;
  }
  .conflict-refresh:disabled {
    opacity: 0.55;
  }
  .center {
    text-align: center;
    padding: 32px 0;
  }
  /* The correction sits above the transcript, in done-green rather than alert
     red: nothing is broken, the ledger is just behind. */
  .stale {
    margin: 6px 0 0;
    padding: 8px 10px;
    border-radius: var(--r-card);
    color: var(--t-primary);
    background: color-mix(in srgb, var(--c-done) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--c-done) 30%, var(--hairline));
  }
  .hist-status {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  /* Sits at the head of the transcript, where a scrolled-up reader meets it.
     Quiet by default: it is a way further back, not an action on the task. */
  .earlier {
    display: block;
    width: 100%;
    padding: 8px 0 10px;
    min-height: 44px;
    text-align: center;
    color: var(--t-secondary);
  }
  .earlier:disabled {
    color: var(--t-tertiary);
  }
  .earlier-end {
    margin: 0;
    padding: 8px 0 10px;
    text-align: center;
    color: var(--t-tertiary);
  }
  .jump {
    position: absolute;
    right: var(--pad-screen);
    bottom: 132px;
    z-index: 5;
    padding: 8px 14px;
    border-radius: var(--r-chip);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-primary);
    font-size: 13px;
    animation: block-in var(--d-base) var(--ease-out);
  }
  .result {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
    padding: 14px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .event {
    display: flex;
    gap: 12px;
    padding: 8px 0;
    align-items: baseline;
  }
  .time {
    color: var(--t-secondary);
    flex: none;
  }
  .note {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .open-session {
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
    padding: 10px 0;
    min-height: 44px;
  }
</style>

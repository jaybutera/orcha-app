<script lang="ts">
  /**
   * "Next Up" Open Loops Triage Inbox (Phase 3 / OPEN-LOOPS-SPEC v8).
   *
   * - Ranked P0 -> P3 triage queue backed by GET /projtrack/loops with cursor pagination
   * - Status filters (Open / Snoozed / Resolved / All) + Project filter pills
   * - Scope & connectionGeneration guards preventing stale pagination or cross-hub mutations
   * - 1-tap safe controls (Snooze 1h/4h/24h, Unsnooze, Resolve, Dismiss, Reopen)
   *   with expected_version optimistic concurrency & client_op_id idempotency
   * - 2-step verbatim confirmation sheet for ALL confirmation-required actions
   *   (pane `prompt`/`keys` AND confirmed ledger actions with full payload review):
   *   POST /projtrack/loops/:id/confirm -> POST /projtrack/loops/:id/action on Confirm, OR
   *   token-specific POST /projtrack/loops/:id/confirm/revoke on Cancel/dismiss/Back/unmount/replacement/pre-claim failure
   * - Uncertain-delivery reconciliation (POST /projtrack/loops/:id/reconcile)
   * - 1-tap jump into guarded TaskDetail / session view
   * - Live cross-sync with AppShell badge & Fleet project pills
   */
  import Header from '../components/Header.svelte';
  import Icon from '../components/Icon.svelte';
  import SegmentedFilter from '../components/SegmentedFilter.svelte';
  import Skeleton from '../components/Skeleton.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import ErrorBanner from '../components/ErrorBanner.svelte';
  import Sheet from '../components/Sheet.svelte';
  import LoopCard from '../components/LoopCard.svelte';
  import { app } from '../lib/store.svelte';
  import {
    apiFailureText,
    bridge,
    generateClientOpId,
    isActionInFlightError,
    isDeliveryUncertainError,
    isFleetUnsupportedError,
    isLoopStateChangedError,
    isLoopsUnsupportedError,
    isPaneBlockedDialogError,
    isSocketRemoteUnsupportedError,
    projtrack,
  } from '../lib/api';
  import {
    fleetMachineLabel,
    isLoopPromptSupported,
    loopEffectiveState,
    loopRequiresConfirmation,
    sortLoopsForTriage,
  } from '../lib/fleet';
  import type { Settings } from '../lib/settings';
  import type {
    LoopAction,
    LoopConfirmation,
    LoopListResponse,
    LoopReconcileOutcome,
    LoopState,
    OpenLoop,
    SnoozeTarget,
  } from '../lib/types';
  import { onMount } from 'svelte';

  type InboxStatusFilter = 'open' | 'snoozed' | 'resolved' | 'all';

  let {
    onOpenLoopTarget,
  }: {
    onOpenLoopTarget?: (loop: OpenLoop) => void;
  } = $props();

  let statusFilter = $state<InboxStatusFilter>('open');
  let projectFilter = $state<number | null>(app.inboxProjectFilter);
  let loops = $state<OpenLoop[]>([]);
  let totalOpen = $state(app.openLoopsTotal);
  let totalSnoozed = $state(app.snoozedLoopsTotal);
  let totalUncertain = $state(app.uncertainLoopsTotal);
  let nextCursor = $state<string | null>(null);
  let loading = $state(!app.loopsKnown);
  let loadingMore = $state(false);
  let refreshing = $state(false);
  let capabilityLoading = $state(!app.fleet && !app.fleetLegacyFallback);
  let error = $state<string | null>(null);
  let busyLoopIds = $state<Record<number, boolean>>({});

  interface ConfirmDraft {
    /** Immutable monotonic owner ID so execution continuations only ever touch their own draft (Audit P0.1). */
    draftId: number;
    loop: OpenLoop;
    action: LoopAction;
    confirmation: LoopConfirmation;
    clientOpId: string;
    settingsSnapshot: Settings;
    connectionGeneration: number;
    submitting: boolean;
    /** True once Confirm & Send has been invoked (prevents blind duplicate execution). */
    submissionAttempted: boolean;
    /** True ONLY when the server confirmed token consumption (success/uncertain/run created). */
    tokenConsumed: boolean;
    error: string | null;
  }

  let confirmDraft = $state<ConfirmDraft | null>(null);
  let destroyed = false;
  let nextDraftId = 0;
  let confirmGen = 0;
  let loadSeq = 0;
  let paginationGen = 0;
  let capabilitySeq = 0;
  let mountedConnGen = app.connectionGeneration;
  const revokedTokenKeys = new Set<string>();

  function hasSubmittingDraft(): boolean {
    return Boolean(confirmDraft?.submitting);
  }

  function invalidatePagination() {
    paginationGen += 1;
    loadingMore = false;
  }

  /**
   * Populate Fleet & bridge `/machines` capability metadata whenever Inbox mounts with
   * an empty Fleet/machines cache or switches hubs (Audit P1.5). Guarded by
   * `connectionGeneration` so delayed responses from a prior hub are always dropped.
   */
  async function ensureCapabilityMetadata(expectedConnGen = app.connectionGeneration) {
    const needFleet =
      !app.fleet && !app.fleetLegacyFallback && typeof projtrack.fleet === 'function';
    const needMachines =
      app.machines.length === 0 && typeof bridge.machines === 'function';
    if (!needFleet && !needMachines) {
      capabilityLoading = false;
      return;
    }

    const reqCapSeq = ++capabilitySeq;
    const reqSettings = { ...app.settings };
    capabilityLoading = true;
    try {
      const tasks: Promise<void>[] = [];
      if (needFleet) {
        tasks.push(
          Promise.resolve(projtrack.fleet(reqSettings))
            .then((f) => {
              if (
                !destroyed &&
                expectedConnGen === app.connectionGeneration &&
                f &&
                typeof f === 'object'
              ) {
                app.setFleet(f, expectedConnGen);
              }
            })
            .catch((e) => {
              if (
                !destroyed &&
                expectedConnGen === app.connectionGeneration &&
                isFleetUnsupportedError(e)
              ) {
                app.enableLegacyFleetFallback(expectedConnGen);
              }
            })
        );
      }
      if (needMachines) {
        tasks.push(
          Promise.resolve(bridge.machines(reqSettings))
            .then((m) => {
              if (
                !destroyed &&
                expectedConnGen === app.connectionGeneration &&
                m &&
                typeof m === 'object'
              ) {
                app.setMachines(
                  m.machines ?? [],
                  {
                    capabilities: m.capabilities,
                    features: m.features,
                    multi_machine_tabs: m.multi_machine_tabs,
                  },
                  expectedConnGen
                );
              }
            })
            .catch(() => {
              // Best-effort bridge /machines fetch; runtime 501 fallback still protects actions.
            })
        );
      }
      await Promise.all(tasks);
    } finally {
      if (!destroyed && reqCapSeq === capabilitySeq && expectedConnGen === app.connectionGeneration) {
        capabilityLoading = false;
      }
    }
  }

  const p0Count = $derived(
    loops.filter((l) => loopEffectiveState(l) === 'open' && l.priority === 0).length
  );

  // Merge projects known from Fleet and from loaded loops for the Project filter bar.
  const projectOptions = $derived.by(() => {
    const map = new Map<number, string>();
    for (const p of app.fleet?.projects ?? []) {
      if (p.status !== 'dead') map.set(p.id, p.name);
    }
    for (const l of [...app.openLoops, ...loops]) {
      if (!map.has(l.project_id)) {
        map.set(l.project_id, l.project_name?.trim() || `Project #${l.project_id}`);
      }
    }
    if (projectFilter !== null && !map.has(projectFilter)) {
      map.set(projectFilter, `Project #${projectFilter}`);
    }
    return [...map.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  });

  const activeProjectName = $derived(
    projectFilter !== null
      ? (projectOptions.find((p) => p.id === projectFilter)?.name ?? `Project #${projectFilter}`)
      : null
  );

  function currentScopeKey(
    connGen = app.connectionGeneration,
    st = statusFilter,
    pid = projectFilter
  ): string {
    return `${connGen}|${st}|${pid ?? 'all'}`;
  }

  function setBusy(loopId: number, value: boolean) {
    if (value) busyLoopIds = { ...busyLoopIds, [loopId]: true };
    else {
      const next = { ...busyLoopIds };
      delete next[loopId];
      busyLoopIds = next;
    }
  }

  /**
   * Issue at most ONE token-specific POST /projtrack/loops/:id/confirm/revoke
   * against the exact hub settings that issued the token (Audit P0.1 & P1.1).
   */
  function revokeTokenOnce(
    settingsSnap: Settings,
    connGen: number,
    loopId: number,
    token: string,
    actionId?: string
  ): Promise<void> {
    if (!token) return Promise.resolve();
    const key = `${connGen}:${loopId}:${token}`;
    if (revokedTokenKeys.has(key)) return Promise.resolve();
    revokedTokenKeys.add(key);
    return projtrack.loops
      .revokeConfirm(settingsSnap, loopId, {
        token,
        ...(actionId ? { action_id: actionId } : {}),
        actor: 'app',
      })
      .then(() => undefined)
      .catch(() => undefined);
  }

  function applyListResponse(
    res: LoopListResponse,
    opts: {
      append: boolean;
      reqStatus: InboxStatusFilter;
      reqProject: number | null;
      reqConnGen: number;
      reqSnapEpoch: number;
    }
  ) {
    const incoming = res.loops ?? [];
    if (opts.append) {
      const byId = new Map<number, OpenLoop>();
      for (const item of loops) byId.set(item.id, item);
      for (const item of incoming) byId.set(item.id, item);
      loops = sortLoopsForTriage([...byId.values()]);
    } else {
      loops = sortLoopsForTriage(incoming);
    }
    totalOpen = res.total_open ?? 0;
    totalSnoozed = res.total_snoozed ?? 0;
    totalUncertain = res.total_uncertain ?? 0;
    nextCursor = res.next_cursor ?? null;

    // Update global AppStore snapshot strictly using the request's captured scope & epoch (Audit P1.3 & P2.1).
    if (opts.reqProject === null && opts.reqStatus === 'open') {
      const applied = app.setOpenLoopsSnapshot(res, {
        replaceList: !opts.append,
        expectedEpoch: opts.reqSnapEpoch,
        expectedConnGen: opts.reqConnGen,
      });
      if (applied && opts.append) {
        app.openLoops = loops;
      }
    } else if (opts.reqProject === null) {
      app.setOpenLoopsSnapshot(res, {
        replaceList: false,
        expectedEpoch: opts.reqSnapEpoch,
        expectedConnGen: opts.reqConnGen,
      });
    } else if (opts.reqConnGen === app.connectionGeneration) {
      app.loopsUnsupported = false;
    }
  }

  async function load(quiet = false) {
    const reqSeq = ++loadSeq;
    // Supersede any in-flight pagination and release Load More busy state immediately (Audit P1.3).
    invalidatePagination();
    const reqStatus = statusFilter;
    const reqProject = projectFilter;
    const reqConnGen = app.connectionGeneration;
    const reqScope = currentScopeKey(reqConnGen, reqStatus, reqProject);
    const reqSettings = { ...app.settings };
    const reqSnap = app.beginLoopsSnapshot();

    // Preserve expanded pagination windows (even >200 items) during quiet background refreshes (Audit P1.3).
    const expandedTarget = quiet && loops.length > 50 ? loops.length : 0;
    const pageLimit = expandedTarget > 0 ? Math.min(200, expandedTarget) : 50;

    if (quiet) refreshing = true;
    else if (loops.length === 0) loading = true;

    try {
      let res = await projtrack.loops.list(reqSettings, {
        state: reqStatus,
        ...(reqProject !== null ? { project_id: reqProject } : {}),
        limit: pageLimit,
      });
      if (destroyed || reqSeq !== loadSeq || reqScope !== currentScopeKey()) return;

      let combinedLoops = [...(res.loops ?? [])];
      let pageCount = 1;
      const MAX_REFRESH_PAGES = 10;
      while (
        expandedTarget > 200 &&
        combinedLoops.length < expandedTarget &&
        res.next_cursor &&
        pageCount < MAX_REFRESH_PAGES
      ) {
        const nextPage = await projtrack.loops.list(reqSettings, {
          state: reqStatus,
          ...(reqProject !== null ? { project_id: reqProject } : {}),
          cursor: res.next_cursor,
          limit: Math.min(200, expandedTarget - combinedLoops.length),
        });
        if (destroyed || reqSeq !== loadSeq || reqScope !== currentScopeKey()) return;
        combinedLoops = [...combinedLoops, ...(nextPage.loops ?? [])];
        res = {
          ...nextPage,
          loops: combinedLoops,
          count: combinedLoops.length,
        };
        pageCount += 1;
      }

      applyListResponse(res, {
        append: false,
        reqStatus,
        reqProject,
        reqConnGen,
        reqSnapEpoch: reqSnap.epoch,
      });
      error = null;
      app.noteSuccess();
    } catch (e) {
      if (destroyed || reqSeq !== loadSeq || reqScope !== currentScopeKey()) return;
      if (isLoopsUnsupportedError(e)) {
        app.enableLoopsUnsupported(reqConnGen);
        loops = [];
        error = null;
        return;
      }
      error = apiFailureText(`projtrack at ${reqSettings.bridgeUrl}`, e, !!reqSettings.token);
      app.noteFailure();
    } finally {
      if (reqSeq === loadSeq && reqConnGen === app.connectionGeneration) {
        loading = false;
        refreshing = false;
      }
    }
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    const reqPagGen = ++paginationGen;
    const reqSeq = loadSeq;
    const reqStatus = statusFilter;
    const reqProject = projectFilter;
    const reqConnGen = app.connectionGeneration;
    const reqScope = currentScopeKey(reqConnGen, reqStatus, reqProject);
    const reqSettings = { ...app.settings };
    const reqCursor = nextCursor;
    const reqSnap = app.beginLoopsSnapshot();

    loadingMore = true;
    try {
      const res = await projtrack.loops.list(reqSettings, {
        state: reqStatus,
        ...(reqProject !== null ? { project_id: reqProject } : {}),
        cursor: reqCursor,
        limit: 50,
      });
      // Reject stale pagination responses if superseded by a refresh, scope switch, or hub switch (Audit P1.3).
      if (
        destroyed ||
        reqPagGen !== paginationGen ||
        reqSeq !== loadSeq ||
        reqScope !== currentScopeKey()
      ) {
        return;
      }
      applyListResponse(res, {
        append: true,
        reqStatus,
        reqProject,
        reqConnGen,
        reqSnapEpoch: reqSnap.epoch,
      });
      error = null;
    } catch (e) {
      if (
        destroyed ||
        reqPagGen !== paginationGen ||
        reqSeq !== loadSeq ||
        reqScope !== currentScopeKey()
      ) {
        return;
      }
      app.showToast(e instanceof Error ? e.message : 'Could not load more loops', 'alert');
    } finally {
      // Only the current pagination owner releases `loadingMore` (Audit P1.3).
      if (reqPagGen === paginationGen) {
        loadingMore = false;
      }
    }
  }

  async function syncGlobalOpenLoopsAndFleet(expectedConnGen = app.connectionGeneration) {
    if (destroyed || expectedConnGen !== app.connectionGeneration) return;
    const reqSettings = { ...app.settings };
    // Refresh global unfiltered open loops when currently on another filter/project so badge stays exact.
    if (projectFilter !== null || statusFilter !== 'open') {
      const snap = app.beginLoopsSnapshot();
      try {
        const res = await projtrack.loops.list(reqSettings, { state: 'open', limit: 50 });
        app.setOpenLoopsSnapshot(res, {
          expectedEpoch: snap.epoch,
          expectedConnGen,
        });
      } catch {
        // Best-effort badge refresh
      }
    }
    if (
      expectedConnGen === app.connectionGeneration &&
      app.fleet &&
      !app.fleetLegacyFallback &&
      typeof projtrack.fleet === 'function'
    ) {
      try {
        const freshFleet = await projtrack.fleet(reqSettings);
        app.setFleet(freshFleet, expectedConnGen);
      } catch {
        // Best-effort Fleet cross-sync
      }
    }
  }

  function handleMutationError(
    err: unknown,
    fallback: string,
    reqConnGen: number,
    loopMachine?: string | null
  ) {
    if (destroyed || reqConnGen !== app.connectionGeneration) return;
    if (isLoopStateChangedError(err)) {
      app.showToast('Loop changed elsewhere — refreshing latest state', 'alert');
      void load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
      return;
    }
    if (isDeliveryUncertainError(err)) {
      app.showToast('Delivery uncertain — reconcile required before editing', 'alert');
      void load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
      return;
    }
    if (isActionInFlightError(err)) {
      app.showToast('Another action is currently in flight for this loop', 'alert');
      void load(true);
      return;
    }
    if (isSocketRemoteUnsupportedError(err)) {
      app.markMachineSocketOnly(loopMachine, reqConnGen);
      app.showToast(
        'Prompt actions are unavailable for linked tasks on socket-only remote machines.',
        'alert'
      );
      return;
    }
    app.showToast(err instanceof Error ? err.message : fallback, 'alert');
  }

  function applyLocalLoopUpdate(
    updated: OpenLoop,
    opts: { prevStateHint?: LoopState; prevUncertainHint?: boolean; reqConnGen: number }
  ) {
    if (destroyed || opts.reqConnGen !== app.connectionGeneration) return;
    app.applyLoopMutation(updated, {
      prevStateHint: opts.prevStateHint,
      prevUncertainHint: opts.prevUncertainHint,
      expectedConnGen: opts.reqConnGen,
    });
    const st = loopEffectiveState(updated);
    const belongsInView =
      (statusFilter === 'all' ||
        (statusFilter === 'open' && st === 'open') ||
        (statusFilter === 'snoozed' && st === 'snoozed') ||
        (statusFilter === 'resolved' && (st === 'resolved' || st === 'dismissed'))) &&
      (projectFilter === null || updated.project_id === projectFilter);

    if (belongsInView) {
      const rest = loops.filter((l) => l.id !== updated.id);
      loops = sortLoopsForTriage([...rest, updated]);
    } else {
      loops = loops.filter((l) => l.id !== updated.id);
    }
  }

  function normalizeSnoozeTarget(target: number | SnoozeTarget): SnoozeTarget | null {
    if (typeof target === 'number') {
      return Number.isFinite(target) && target > 0 ? { minutes: Math.round(target) } : null;
    }
    if ('until' in target && typeof target.until === 'string') {
      const trimmed = target.until.trim();
      if (!trimmed || Number.isNaN(Date.parse(trimmed))) return null;
      return { until: trimmed };
    }
    if ('minutes' in target && typeof target.minutes === 'number') {
      return Number.isFinite(target.minutes) && target.minutes > 0
        ? { minutes: Math.round(target.minutes) }
        : null;
    }
    return null;
  }

  async function handleSnooze(loop: OpenLoop, target: number | SnoozeTarget) {
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    const normalized = normalizeSnoozeTarget(target);
    if (!normalized) {
      app.showToast('Invalid snooze duration or timestamp', 'alert');
      return;
    }
    const prevStateHint = loopEffectiveState(loop);
    const prevUncertainHint = loop.active_run?.status === 'unknown';
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.snooze(reqSettings, loop.id, {
        expected_version: loop.version,
        ...normalized,
        client_op_id: generateClientOpId('loop_snooze'),
      });
      if (destroyed || reqConnGen !== app.connectionGeneration) return;
      if (res?.loop) applyLocalLoopUpdate(res.loop, { prevStateHint, prevUncertainHint, reqConnGen });
      if ('until' in normalized && normalized.until) {
        app.showToast(`Snoozed until ${normalized.until}`);
      } else if ('minutes' in normalized && normalized.minutes !== undefined) {
        const label =
          normalized.minutes >= 60
            ? `${Math.round(normalized.minutes / 60)}h`
            : `${normalized.minutes}m`;
        app.showToast(`Snoozed for ${label}`);
      }
      await load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
    } catch (e) {
      handleMutationError(e, 'Could not snooze loop', reqConnGen);
    } finally {
      if (reqConnGen === app.connectionGeneration) setBusy(loop.id, false);
    }
  }

  async function handleUnsnooze(loop: OpenLoop) {
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    const prevStateHint = loopEffectiveState(loop);
    const prevUncertainHint = loop.active_run?.status === 'unknown';
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.unsnooze(reqSettings, loop.id, {
        expected_version: loop.version,
        client_op_id: generateClientOpId('loop_unsnooze'),
      });
      if (destroyed || reqConnGen !== app.connectionGeneration) return;
      if (res?.loop) applyLocalLoopUpdate(res.loop, { prevStateHint, prevUncertainHint, reqConnGen });
      app.showToast('Loop unsnoozed');
      await load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
    } catch (e) {
      handleMutationError(e, 'Could not unsnooze loop', reqConnGen);
    } finally {
      if (reqConnGen === app.connectionGeneration) setBusy(loop.id, false);
    }
  }

  async function handleResolve(loop: OpenLoop, note?: string) {
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    const prevStateHint = loopEffectiveState(loop);
    const prevUncertainHint = loop.active_run?.status === 'unknown';
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.resolve(reqSettings, loop.id, {
        expected_version: loop.version,
        ...(note ? { note } : {}),
        client_op_id: generateClientOpId('loop_resolve'),
      });
      if (destroyed || reqConnGen !== app.connectionGeneration) return;
      if (res?.loop) applyLocalLoopUpdate(res.loop, { prevStateHint, prevUncertainHint, reqConnGen });
      app.showToast('Loop resolved');
      await load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
    } catch (e) {
      handleMutationError(e, 'Could not resolve loop', reqConnGen);
    } finally {
      if (reqConnGen === app.connectionGeneration) setBusy(loop.id, false);
    }
  }

  async function handleDismiss(loop: OpenLoop, note?: string) {
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    const prevStateHint = loopEffectiveState(loop);
    const prevUncertainHint = loop.active_run?.status === 'unknown';
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.dismiss(reqSettings, loop.id, {
        expected_version: loop.version,
        ...(note ? { note } : {}),
        client_op_id: generateClientOpId('loop_dismiss'),
      });
      if (destroyed || reqConnGen !== app.connectionGeneration) return;
      if (res?.loop) applyLocalLoopUpdate(res.loop, { prevStateHint, prevUncertainHint, reqConnGen });
      app.showToast('Loop dismissed');
      await load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
    } catch (e) {
      handleMutationError(e, 'Could not dismiss loop', reqConnGen);
    } finally {
      if (reqConnGen === app.connectionGeneration) setBusy(loop.id, false);
    }
  }

  async function handleReopen(loop: OpenLoop) {
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    const prevStateHint = loopEffectiveState(loop);
    const prevUncertainHint = loop.active_run?.status === 'unknown';
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.reopen(reqSettings, loop.id, {
        expected_version: loop.version,
        client_op_id: generateClientOpId('loop_reopen'),
      });
      if (destroyed || reqConnGen !== app.connectionGeneration) return;
      if (res?.loop) applyLocalLoopUpdate(res.loop, { prevStateHint, prevUncertainHint, reqConnGen });
      app.showToast('Loop reopened');
      await load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
    } catch (e) {
      handleMutationError(e, 'Could not reopen loop', reqConnGen);
    } finally {
      if (reqConnGen === app.connectionGeneration) setBusy(loop.id, false);
    }
  }

  async function handleReconcile(loop: OpenLoop, outcome: LoopReconcileOutcome) {
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    const runId = loop.active_run?.id;
    if (!runId) {
      app.showToast('No uncertain run found to reconcile', 'alert');
      void load(true);
      return;
    }
    const prevStateHint = loopEffectiveState(loop);
    const prevUncertainHint = loop.active_run?.status === 'unknown';
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.reconcile(reqSettings, loop.id, {
        expected_version: loop.version,
        run_id: runId,
        outcome,
        client_op_id: generateClientOpId('loop_reconcile'),
      });
      if (destroyed || reqConnGen !== app.connectionGeneration) return;
      if (res?.loop) applyLocalLoopUpdate(res.loop, { prevStateHint, prevUncertainHint, reqConnGen });
      app.showToast(
        outcome === 'delivered' ? 'Marked as delivered' : 'Reconciled — ready to retry'
      );
      await load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
    } catch (e) {
      handleMutationError(e, 'Could not reconcile delivery', reqConnGen);
    } finally {
      if (reqConnGen === app.connectionGeneration) setBusy(loop.id, false);
    }
  }

  async function handleTriggerAction(loop: OpenLoop, action: LoopAction) {
    // Never replace or prepare another confirmation while an execution is actively submitting (Audit P0.1).
    if (confirmDraft?.submitting) return;

    // Never allow invoking /confirm on a prompt whose capability is unsupported or still loading (Audit P1.5).
    if (action.type === 'prompt') {
      const promptSupport = isLoopPromptSupported(loop, {
        fleet: app.fleet,
        machines: app.machines,
        socketOnlyMachines: app.socketOnlyMachines,
        capabilityLoading,
      });
      if (!promptSupport.supported || promptSupport.pending) return;
    }

    if (action.type === 'reply') {
      openTarget(loop);
      return;
    }
    if (!loopRequiresConfirmation(action)) {
      if (action.type === 'resolve') {
        await handleResolve(loop, action.payload?.note);
        return;
      }
      if (action.type === 'dismiss') {
        await handleDismiss(loop, action.payload?.note);
        return;
      }
      if (action.type === 'snooze') {
        // Forward discriminated minutes OR absolute `until` payload unchanged (Audit P1.2).
        await handleSnooze(loop, action.payload);
        return;
      }
    }

    // 2-step confirmation flow (OPEN-LOOPS-SPEC v8 §3.5, §4.3, Audit P0.1):
    // Revoke any currently open (non-submitting) draft before replacing it, and serialize via
    // monotonic confirmGen so late/stale/abandoned /confirm responses ALWAYS revoke immediately.
    if (confirmDraft) {
      const oldDraft = confirmDraft;
      confirmDraft = null;
      if (!oldDraft.tokenConsumed) {
        void revokeTokenOnce(
          oldDraft.settingsSnapshot,
          oldDraft.connectionGeneration,
          oldDraft.loop.id,
          oldDraft.confirmation.token,
          oldDraft.action.id
        );
      }
    }

    const reqGen = ++confirmGen;
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    setBusy(loop.id, true);

    try {
      const confirmation = await projtrack.loops.confirm(reqSettings, loop.id, {
        expected_version: loop.version,
        action_id: action.id,
        actor: 'app',
      });
      if (
        destroyed ||
        reqGen !== confirmGen ||
        reqConnGen !== app.connectionGeneration ||
        hasSubmittingDraft()
      ) {
        // Superseded by another request, submitting execution, unmount, or hub switch: revoke immediately!
        void revokeTokenOnce(reqSettings, reqConnGen, loop.id, confirmation.token, action.id);
        return;
      }
      confirmDraft = {
        draftId: ++nextDraftId,
        loop,
        action,
        confirmation,
        clientOpId: generateClientOpId('loop_action'),
        settingsSnapshot: reqSettings,
        connectionGeneration: reqConnGen,
        submitting: false,
        submissionAttempted: false,
        tokenConsumed: false,
        error: null,
      };
    } catch (e) {
      if (destroyed || reqGen !== confirmGen || reqConnGen !== app.connectionGeneration) return;
      handleMutationError(e, 'Could not prepare confirmation', reqConnGen, loop.machine);
    } finally {
      if (reqConnGen === app.connectionGeneration) setBusy(loop.id, false);
    }
  }

  async function cancelConfirmation() {
    const draft = confirmDraft;
    if (!draft) {
      // Also cancel any in-flight /confirm preparation so its late token gets revoked on arrival.
      confirmGen += 1;
      return;
    }
    if (draft.submitting) return;
    confirmGen += 1;
    confirmDraft = null;
    if (draft.tokenConsumed) return;
    await revokeTokenOnce(
      draft.settingsSnapshot,
      draft.connectionGeneration,
      draft.loop.id,
      draft.confirmation.token,
      draft.action.id
    );
  }

  async function executeConfirmedAction() {
    const draft = confirmDraft;
    if (!draft || draft.submitting || draft.submissionAttempted) return;
    const myDraftId = draft.draftId;
    const isCurrentDraft = () => confirmDraft?.draftId === myDraftId;
    const reqConnGen = draft.connectionGeneration;
    const reqSettings = draft.settingsSnapshot;
    const prevStateHint = loopEffectiveState(draft.loop);
    const prevUncertainHint = draft.loop.active_run?.status === 'unknown';

    confirmDraft = {
      ...draft,
      submitting: true,
      submissionAttempted: true,
      error: null,
    };
    setBusy(draft.loop.id, true);

    try {
      const res = await projtrack.loops.execute(reqSettings, draft.loop.id, {
        expected_version: draft.loop.version,
        client_op_id: draft.clientOpId,
        action_id: draft.action.id,
        confirmation_token: draft.confirmation.token,
      });

      if (destroyed || reqConnGen !== app.connectionGeneration) {
        if (!res || typeof res !== 'object' || (res.ok !== true && !res.delivery_uncertain && !res.run)) {
          void revokeTokenOnce(
            reqSettings,
            reqConnGen,
            draft.loop.id,
            draft.confirmation.token,
            draft.action.id
          );
        }
        return;
      }

      if (res && typeof res === 'object' && res.loop) {
        applyLocalLoopUpdate(res.loop, { prevStateHint, prevUncertainHint, reqConnGen });
      }

      if (
        res &&
        typeof res === 'object' &&
        (res.delivery_uncertain === true || res.run?.status === 'unknown')
      ) {
        if (isCurrentDraft()) confirmDraft = null;
        app.showToast('Delivery uncertain — inspect pane and reconcile', 'alert');
        await load(true);
        void syncGlobalOpenLoopsAndFleet(reqConnGen);
        return;
      }

      // Strict execution envelope validation (Audit P2.3): only claim success when `res.ok === true`.
      if (!res || typeof res !== 'object' || res.ok !== true) {
        const detail =
          (res && typeof res === 'object'
            ? res.error || res.code || res.run?.detail
            : undefined) ||
          'Execution did not confirm success — refreshing loop state to verify.';
        const consumed = Boolean(res && typeof res === 'object' && res.run);
        if (isCurrentDraft()) {
          confirmDraft = {
            ...draft,
            submitting: false,
            submissionAttempted: true,
            tokenConsumed: consumed,
            error: detail,
          };
        } else if (!consumed) {
          void revokeTokenOnce(
            reqSettings,
            reqConnGen,
            draft.loop.id,
            draft.confirmation.token,
            draft.action.id
          );
        }
        app.showToast(detail, 'alert');
        await load(true);
        void syncGlobalOpenLoopsAndFleet(reqConnGen);
        return;
      }

      if (isCurrentDraft()) confirmDraft = null;
      const isPane = draft.action.type === 'prompt' || draft.action.type === 'keys';
      app.showToast(isPane ? `Sent "${draft.action.label}"` : `Completed "${draft.action.label}"`);
      await load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
    } catch (e) {
      if (destroyed || reqConnGen !== app.connectionGeneration) {
        if (!isDeliveryUncertainError(e)) {
          void revokeTokenOnce(
            reqSettings,
            reqConnGen,
            draft.loop.id,
            draft.confirmation.token,
            draft.action.id
          );
        }
        return;
      }
      if (isDeliveryUncertainError(e)) {
        if (isCurrentDraft()) confirmDraft = null;
        app.showToast('Delivery uncertain — inspect pane and reconcile', 'alert');
        await load(true);
        void syncGlobalOpenLoopsAndFleet(reqConnGen);
        return;
      }
      if (isLoopStateChangedError(e)) {
        if (isCurrentDraft()) confirmDraft = null;
        void revokeTokenOnce(
          reqSettings,
          reqConnGen,
          draft.loop.id,
          draft.confirmation.token,
          draft.action.id
        );
        app.showToast('Loop changed before confirmation completed — refreshed', 'alert');
        await load(true);
        void syncGlobalOpenLoopsAndFleet(reqConnGen);
        return;
      }
      if (isSocketRemoteUnsupportedError(e)) {
        app.markMachineSocketOnly(draft.loop.machine, reqConnGen);
      }
      const msg = isPaneBlockedDialogError(e)
        ? 'Live pane is currently showing a blocked dialog — nothing was sent. Open the session to inspect.'
        : isSocketRemoteUnsupportedError(e)
          ? 'Prompt actions are unsupported for linked tasks on socket-only remote machines — nothing was sent.'
          : e instanceof Error
            ? e.message
            : 'Action failed';
      // Pre-claim or generic execution failure: token consumption is NOT established, so keep
      // `tokenConsumed: false` so Cancel/dismiss/unmount revokes the token cleanly (Audit P0.1).
      if (isCurrentDraft()) {
        confirmDraft = {
          ...draft,
          submitting: false,
          submissionAttempted: true,
          tokenConsumed: false,
          error: msg,
        };
      } else {
        void revokeTokenOnce(
          reqSettings,
          reqConnGen,
          draft.loop.id,
          draft.confirmation.token,
          draft.action.id
        );
      }
      await load(true);
      void syncGlobalOpenLoopsAndFleet(reqConnGen);
    } finally {
      if (reqConnGen === app.connectionGeneration) setBusy(draft.loop.id, false);
    }
  }

  function openTarget(loop: OpenLoop) {
    if (onOpenLoopTarget) onOpenLoopTarget(loop);
    else app.openLoopTarget(loop);
  }

  function resetScopeAndLoad() {
    loadSeq += 1;
    invalidatePagination();
    loops = [];
    nextCursor = null;
    error = null;
    loading = true;
    void load();
  }

  function selectStatus(next: string) {
    const casted = next as InboxStatusFilter;
    if (casted === statusFilter) return;
    statusFilter = casted;
    resetScopeAndLoad();
  }

  function selectProject(nextProjectId: number | null) {
    if (nextProjectId === projectFilter) return;
    projectFilter = nextProjectId;
    app.inboxProjectFilter = nextProjectId;
    resetScopeAndLoad();
  }

  function formatSnoozeMinutes(minutes: number): string {
    if (minutes >= 1440 && minutes % 1440 === 0) {
      const days = minutes / 1440;
      return `${days} ${days === 1 ? 'day' : 'days'} (${minutes.toLocaleString()} min)`;
    }
    if (minutes >= 60 && minutes % 60 === 0) {
      const hours = minutes / 60;
      return `${hours} ${hours === 1 ? 'hour' : 'hours'} (${minutes.toLocaleString()} min)`;
    }
    return `${minutes.toLocaleString()} minutes`;
  }

  const verbatimAction = $derived(confirmDraft?.confirmation.action ?? confirmDraft?.action ?? null);
  const verbatimIsPaneAction = $derived(
    verbatimAction?.type === 'prompt' || verbatimAction?.type === 'keys'
  );

  const verbatimPayloadView = $derived.by((): {
    label: string;
    meta: string;
    text: string;
  } | null => {
    const act = verbatimAction;
    if (!act) return null;
    if (act.type === 'prompt') {
      const text = act.payload?.text ?? '';
      return {
        label: 'Verbatim Prompt Payload',
        meta: `${text.length} chars`,
        text,
      };
    }
    if (act.type === 'keys') {
      const keys = act.payload?.keys ?? [];
      return {
        label: 'Verbatim Keys Payload',
        meta: `${keys.length} ${keys.length === 1 ? 'key' : 'keys'}`,
        text: keys.join('  '),
      };
    }
    if (act.type === 'snooze') {
      const p = act.payload;
      if ('until' in p && typeof p.until === 'string' && p.until.trim()) {
        return {
          label: 'Snooze Until (Verbatim Timestamp)',
          meta: 'Absolute UTC',
          text: `Until: ${p.until.trim()}`,
        };
      }
      if ('minutes' in p && typeof p.minutes === 'number') {
        return {
          label: 'Snooze Duration',
          meta: `${p.minutes} min`,
          text: `Snooze for ${formatSnoozeMinutes(p.minutes)}`,
        };
      }
      return {
        label: 'Snooze Payload',
        meta: 'JSON',
        text: JSON.stringify(p, null, 2),
      };
    }
    if (act.type === 'resolve' || act.type === 'dismiss') {
      const verb = act.type === 'resolve' ? 'Resolve loop' : 'Dismiss loop';
      const note = act.payload?.note?.trim() ?? '';
      return {
        label: act.type === 'resolve' ? 'Resolve Action Payload' : 'Dismiss Action Payload',
        meta: note ? `${note.length} chars` : 'No note',
        text: note ? `${verb}\nNote: ${note}` : verb,
      };
    }
    return {
      label: 'Action Payload',
      meta: 'JSON',
      text: JSON.stringify(act.payload ?? {}, null, 2),
    };
  });

  // Sync incoming project filter jumps from Fleet project pills.
  $effect(() => {
    const externalProject = app.inboxProjectFilter;
    if (externalProject !== projectFilter) {
      projectFilter = externalProject;
      resetScopeAndLoad();
    }
  });

  // Guard standalone mounts against hub switches (Audit P1.1):
  // revoke outstanding confirmation on the OLD hub, drop stale cards, and reload from the NEW hub.
  $effect(() => {
    const nextGen = app.connectionGeneration;
    if (nextGen !== mountedConnGen) {
      mountedConnGen = nextGen;
      confirmGen += 1;
      if (confirmDraft) {
        const stale = confirmDraft;
        confirmDraft = null;
        if (!stale.tokenConsumed) {
          void revokeTokenOnce(
            stale.settingsSnapshot,
            stale.connectionGeneration,
            stale.loop.id,
            stale.confirmation.token,
            stale.action.id
          );
        }
      }
      busyLoopIds = {};
      void ensureCapabilityMetadata(nextGen);
      resetScopeAndLoad();
    }
  });

  onMount(() => {
    // Android hardware/gesture Back dismisses & revokes confirmation sheet BEFORE leaving Inbox (Audit P0.1).
    const unregisterBack = app.registerBackDismisser(() => {
      if (confirmDraft !== null) {
        void cancelConfirmation();
        return true;
      }
      return false;
    });

    void ensureCapabilityMetadata(app.connectionGeneration);
    void load();
    const timer = setInterval(() => {
      if (app.visible && !app.loopsUnsupported) void load(true);
    }, app.intervals.projects);

    return () => {
      destroyed = true;
      confirmGen += 1;
      unregisterBack();
      clearInterval(timer);
      if (confirmDraft && !confirmDraft.tokenConsumed) {
        void revokeTokenOnce(
          confirmDraft.settingsSnapshot,
          confirmDraft.connectionGeneration,
          confirmDraft.loop.id,
          confirmDraft.confirmation.token,
          confirmDraft.action.id
        );
      }
    };
  });

  let wasVisible = true;
  $effect(() => {
    const now = app.visible;
    if (now && !wasVisible && !app.loopsUnsupported) void load(true);
    wasVisible = now;
  });
</script>

<div
  class="inbox-main"
  inert={confirmDraft !== null}
  aria-hidden={confirmDraft !== null ? 'true' : undefined}
  data-testid="inbox-background"
>
<Header title="Next Up" onGear={() => (app.settingsOpen = true)}>
  {#snippet subtitle()}
    <p class="t-meta summary-line" class:refreshing>
      {#if app.loopsUnsupported}
        Open Loops not available on this hub
      {:else if loading && loops.length === 0}
        Loading open loops
      {:else if totalOpen === 0 && totalUncertain === 0}
        Inbox zero{#if totalSnoozed > 0} · {totalSnoozed} snoozed{/if}
      {:else}
        <span>{totalOpen} open</span>
        {#if p0Count > 0}
          <span class="sep"> · </span>
          <span class="alert-txt">{p0Count} P0</span>
        {/if}
        {#if totalUncertain > 0}
          <span class="sep"> · </span>
          <span class="warn-txt">{totalUncertain} uncertain</span>
        {/if}
        {#if totalSnoozed > 0}
          <span class="sep"> · </span>
          <span>{totalSnoozed} snoozed</span>
        {/if}
      {/if}
    </p>
  {/snippet}

  {#snippet right()}
    <button
      type="button"
      class="icon-btn"
      aria-label="Refresh inbox"
      disabled={refreshing}
      onclick={() => void load(true)}
    >
      <Icon name="refresh" size={19} />
    </button>
  {/snippet}
</Header>

<div class="scroll">
  {#if error}
    <ErrorBanner text={error} onRetry={() => void load()} />
  {/if}

  {#if app.loopsUnsupported}
    <div class="unsupported-wrap" data-testid="inbox-unsupported">
      <EmptyState
        text="This hub doesn't support Open Loops yet (HTTP 404/501). Upgrade projtrack & orcha to Phase 1+ to enable the Next Up triage inbox."
      />
      <button
        type="button"
        class="retry-btn"
        onclick={() => {
          app.loopsUnsupported = false;
          void load();
        }}
      >
        Check again
      </button>
    </div>
  {:else}
    <div class="filter">
      <SegmentedFilter
        options={[
          { value: 'open', label: totalOpen > 0 ? `Open (${totalOpen})` : 'Open' },
          { value: 'snoozed', label: totalSnoozed > 0 ? `Snoozed (${totalSnoozed})` : 'Snoozed' },
          { value: 'resolved', label: 'Resolved' },
          { value: 'all', label: 'All' },
        ]}
        value={statusFilter}
        onChange={selectStatus}
      />
    </div>

    {#if projectOptions.length > 0}
      <div class="chips" role="group" aria-label="Filter by project">
        <button
          type="button"
          class="pill"
          class:active={projectFilter === null}
          onclick={() => selectProject(null)}
        >
          All projects
        </button>
        {#each projectOptions as proj (proj.id)}
          <button
            type="button"
            class="pill"
            class:active={projectFilter === proj.id}
            data-testid="inbox-project-pill"
            data-project-id={proj.id}
            onclick={() => selectProject(projectFilter === proj.id ? null : proj.id)}
          >
            {proj.name}
          </button>
        {/each}
      </div>
    {/if}

    {#if activeProjectName}
      <div class="active-filter-bar" data-testid="inbox-active-project-filter">
        <span class="t-meta">Showing loops for <strong>{activeProjectName}</strong></span>
        <button type="button" class="text-btn" onclick={() => selectProject(null)}>
          Clear filter
        </button>
      </div>
    {/if}

    <div class="body" class:dim={!!error && loops.length > 0}>
      {#if loading && loops.length === 0}
        <Skeleton shape="card" />
        <Skeleton shape="card" />
        <Skeleton shape="card" />
      {:else if loops.length === 0}
        <EmptyState
          text={statusFilter === 'open'
            ? activeProjectName
              ? `No open loops for ${activeProjectName}.`
              : totalSnoozed > 0
                ? `Inbox zero (${totalSnoozed} snoozed).`
                : 'Inbox zero — nothing waiting on you right now.'
            : statusFilter === 'snoozed'
              ? 'No snoozed loops.'
              : statusFilter === 'resolved'
                ? 'No resolved loops.'
                : 'No open loops found.'}
        />
      {:else}
        {#each loops as loop (loop.id)}
          <LoopCard
            {loop}
            busy={!!busyLoopIds[loop.id] || Boolean(confirmDraft?.submitting)}
            {capabilityLoading}
            onSnooze={handleSnooze}
            onUnsnooze={handleUnsnooze}
            onResolve={(l) => void handleResolve(l)}
            onDismiss={(l) => void handleDismiss(l)}
            onReopen={handleReopen}
            onTriggerAction={handleTriggerAction}
            onReconcile={handleReconcile}
            onOpenTarget={openTarget}
            onFilterProject={(pid) => selectProject(pid)}
          />
        {/each}

        {#if nextCursor}
          <div class="more-wrap">
            <button
              type="button"
              class="more-btn"
              disabled={loadingMore}
              data-testid="inbox-load-more"
              onclick={() => void loadMore()}
            >
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          </div>
        {/if}
      {/if}
    </div>
  {/if}
</div>
</div>

<!-- 2-Step Verbatim Confirmation Modal/Sheet (OPEN-LOOPS-SPEC v8 §1.2, §3.5, §4.3) -->
<Sheet open={confirmDraft !== null} onClose={() => void cancelConfirmation()}>
  {#if confirmDraft && verbatimAction}
    <div class="sheet-body" data-testid="loop-confirm-sheet">
      <div class="sheet-head">
        <div class="sheet-title-wrap">
          <span class="type-pill">{verbatimAction.type.toUpperCase()}</span>
          <h2 class="t-heading">Confirm: {verbatimAction.label}</h2>
        </div>
        <button
          type="button"
          class="cancel-link"
          disabled={confirmDraft.submitting}
          onclick={() => void cancelConfirmation()}
        >
          Cancel
        </button>
      </div>

      <p class="t-meta target-line">
        <strong>{confirmDraft.loop.headline}</strong>
      </p>
      {#if verbatimIsPaneAction}
        <div class="target-chips">
          {#if confirmDraft.loop.machine}
            <span class="t-chip">
              {fleetMachineLabel(confirmDraft.loop.machine, app.fleet?.machines ?? [], app.machines)}
            </span>
          {/if}
          {#if confirmDraft.loop.provider}
            <span class="t-chip">{confirmDraft.loop.provider}</span>
          {/if}
          {#if confirmDraft.loop.bridge_pane_id || confirmDraft.loop.pane_id}
            <span class="t-chip mono">
              {confirmDraft.loop.bridge_pane_id || confirmDraft.loop.pane_id}
            </span>
          {/if}
          {#if confirmDraft.loop.terminal_id}
            <span class="t-chip mono">{confirmDraft.loop.terminal_id}</span>
          {/if}
        </div>
      {/if}

      {#if verbatimPayloadView}
        <div class="payload-box">
          <div class="payload-head">
            <span class="t-label">{verbatimPayloadView.label}</span>
            <span class="t-meta mono">{verbatimPayloadView.meta}</span>
          </div>
          <pre
            class="verbatim-payload mono selectable"
            data-testid="confirm-verbatim-payload"
          >{verbatimPayloadView.text}</pre>
        </div>
      {/if}

      {#if confirmDraft.error}
        <div class="sheet-error" role="alert" data-testid="confirm-error">
          {confirmDraft.error}
        </div>
      {/if}

      <p class="t-meta guard-note" data-testid="confirm-guard-note">
        {#if verbatimIsPaneAction}
          Protected by 4-field pane occupant guard and live blocked-dialog verification.
          Cancelling revokes this single-use confirmation token immediately.
        {:else}
          Ledger-only action (does not write to any terminal pane).
          Cancelling revokes this single-use confirmation token immediately.
        {/if}
      </p>

      <div class="sheet-actions">
        <button
          type="button"
          class="sheet-btn secondary"
          disabled={confirmDraft.submitting}
          data-testid="confirm-cancel-btn"
          onclick={() => void cancelConfirmation()}
        >
          Cancel
        </button>
        <button
          type="button"
          class="sheet-btn primary"
          disabled={confirmDraft.submitting || confirmDraft.submissionAttempted}
          data-testid="confirm-execute-btn"
          onclick={() => void executeConfirmedAction()}
        >
          {confirmDraft.submitting
            ? verbatimIsPaneAction
              ? 'Sending…'
              : 'Applying…'
            : verbatimIsPaneAction
              ? 'Confirm & Send'
              : 'Confirm Action'}
        </button>
      </div>
    </div>
  {/if}
</Sheet>

<style>
  .inbox-main {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 4px var(--pad-screen) 24px;
  }
  .summary-line {
    margin: 0;
  }
  .alert-txt {
    color: var(--c-alert);
    font-weight: 600;
  }
  .warn-txt {
    color: var(--c-wait);
    font-weight: 600;
  }
  .icon-btn {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    color: var(--t-secondary);
  }
  .icon-btn:active {
    background: var(--surface-2);
  }
  .icon-btn:disabled {
    opacity: 0.45;
  }
  .filter {
    padding: 4px 0 8px;
  }
  .chips {
    display: flex;
    align-items: center;
    gap: 6px;
    overflow-x: auto;
    padding: 2px 0 8px;
    scrollbar-width: none;
  }
  .chips::-webkit-scrollbar {
    display: none;
  }
  .pill {
    flex: none;
    min-height: 30px;
    padding: 0 10px;
    border-radius: var(--r-chip);
    background: var(--surface);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
    font-size: 12px;
    font-weight: 600;
  }
  .pill.active {
    background: color-mix(in srgb, var(--accent) 18%, var(--surface));
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--t-primary);
  }
  .active-filter-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 2px 8px;
  }
  .text-btn {
    color: var(--accent);
    font-size: 12.5px;
    font-weight: 600;
    padding: 2px 6px;
  }
  .body {
    padding-top: 4px;
    transition: opacity var(--d-base) var(--ease-out);
  }
  .body.dim {
    opacity: 0.6;
  }
  .unsupported-wrap {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 24px 0;
  }
  .retry-btn {
    min-height: 38px;
    padding: 0 16px;
    border-radius: var(--r-button);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-primary);
    font-size: 13px;
    font-weight: 600;
  }
  .more-wrap {
    display: flex;
    justify-content: center;
    padding: 8px 0 16px;
  }
  .more-btn {
    min-height: 38px;
    padding: 0 18px;
    border-radius: var(--r-chip);
    background: var(--surface);
    border: 1px solid var(--hairline);
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
  }
  .more-btn:disabled {
    opacity: 0.5;
  }

  /* Confirmation Sheet */
  .sheet-body {
    padding: 4px var(--pad-screen) 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    overflow-y: auto;
  }
  .sheet-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .sheet-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .sheet-title-wrap h2 {
    margin: 0;
  }
  .type-pill {
    flex: none;
    font-size: 10.5px;
    line-height: 15px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--accent) 22%, var(--surface));
    border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
    color: var(--accent);
  }
  .cancel-link {
    color: var(--t-secondary);
    font-size: 14px;
    min-height: 36px;
    padding: 0 4px;
  }
  .target-line {
    margin: 0;
    color: var(--t-primary);
  }
  .target-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .t-chip {
    font-size: 11px;
    line-height: 15px;
    padding: 2px 7px;
    border-radius: 6px;
    background: var(--surface);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
  }
  .payload-box {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
    overflow: hidden;
  }
  .payload-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    border-bottom: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--surface-2) 55%, var(--surface));
  }
  .verbatim-payload {
    margin: 0;
    padding: 12px;
    max-height: 300px;
    overflow-y: auto;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--t-primary);
  }
  .sheet-error {
    padding: 10px 12px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--c-alert) 14%, var(--surface));
    border: 1px solid color-mix(in srgb, var(--c-alert) 45%, transparent);
    color: var(--c-alert);
    font-size: 13px;
  }
  .guard-note {
    margin: 0;
    font-size: 12px;
  }
  .sheet-actions {
    display: flex;
    gap: 10px;
  }
  .sheet-btn {
    flex: 1;
    min-height: 44px;
    border-radius: var(--r-button);
    font-size: 15px;
    font-weight: 600;
  }
  .sheet-btn.secondary {
    background: var(--surface);
    border: 1px solid var(--hairline);
    color: var(--t-primary);
  }
  .sheet-btn.primary {
    background: var(--accent);
    color: #fff;
  }
  .sheet-btn:disabled {
    opacity: 0.45;
  }
</style>

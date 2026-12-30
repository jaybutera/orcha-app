<script lang="ts">
  /**
   * "Next Up" Open Loops Triage Inbox (Phase 3 / OPEN-LOOPS-SPEC v8).
   *
   * - Ranked P0 -> P3 triage queue backed by GET /projtrack/loops with cursor pagination
   * - Status filters (Open / Snoozed / Resolved / All) + Project filter pills
   * - 1-tap safe controls (Snooze 1h/4h/24h, Unsnooze, Resolve, Dismiss, Reopen)
   *   with expected_version optimistic concurrency & client_op_id idempotency
   * - 2-step verbatim confirmation sheet for guarded pane actions (`prompt` / `keys`):
   *   POST /projtrack/loops/:id/confirm -> full verbatim payload display ->
   *   POST /projtrack/loops/:id/action on Confirm, OR
   *   POST /projtrack/loops/:id/confirm/revoke on Cancel/dismiss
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
    generateClientOpId,
    isActionInFlightError,
    isDeliveryUncertainError,
    isLoopStateChangedError,
    isLoopsUnsupportedError,
    isPaneBlockedDialogError,
    projtrack,
  } from '../lib/api';
  import {
    fleetMachineLabel,
    loopEffectiveState,
    loopRequiresConfirmation,
    sortLoopsForTriage,
  } from '../lib/fleet';
  import type {
    LoopAction,
    LoopConfirmation,
    LoopListResponse,
    LoopReconcileOutcome,
    OpenLoop,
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
  let error = $state<string | null>(null);
  let busyLoopIds = $state<Record<number, boolean>>({});

  interface ConfirmDraft {
    loop: OpenLoop;
    action: LoopAction;
    confirmation: LoopConfirmation;
    clientOpId: string;
    submitting: boolean;
    executed: boolean;
    error: string | null;
  }

  let confirmDraft = $state<ConfirmDraft | null>(null);
  let confirmingActionId = $state<string | null>(null);
  let revokingTokens = new Set<string>();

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

  function setBusy(loopId: number, value: boolean) {
    if (value) busyLoopIds = { ...busyLoopIds, [loopId]: true };
    else {
      const next = { ...busyLoopIds };
      delete next[loopId];
      busyLoopIds = next;
    }
  }

  function applyListResponse(res: LoopListResponse, append: boolean) {
    const incoming = res.loops ?? [];
    if (append) {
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

    // Keep global AppStore snapshot & nav badge synced when viewing unfiltered Open scope.
    if (projectFilter === null && statusFilter === 'open') {
      app.setOpenLoopsSnapshot(res, { replaceList: !append });
      if (append) app.openLoops = loops;
    } else if (projectFilter === null) {
      app.setOpenLoopsSnapshot(res, { replaceList: false });
    } else {
      app.loopsUnsupported = false;
    }
  }

  let fetchSeq = 0;

  async function load(quiet = false) {
    const seq = ++fetchSeq;
    if (quiet) refreshing = true;
    else if (loops.length === 0) loading = true;

    try {
      const res = await projtrack.loops.list(app.settings, {
        state: statusFilter,
        ...(projectFilter !== null ? { project_id: projectFilter } : {}),
        limit: 50,
      });
      if (seq !== fetchSeq) return;
      applyListResponse(res, false);
      error = null;
      app.noteSuccess();
    } catch (e) {
      if (seq !== fetchSeq) return;
      if (isLoopsUnsupportedError(e)) {
        app.enableLoopsUnsupported();
        loops = [];
        error = null;
        return;
      }
      error = apiFailureText(`projtrack at ${app.settings.bridgeUrl}`, e, !!app.settings.token);
      app.noteFailure();
    } finally {
      if (seq === fetchSeq) {
        loading = false;
        refreshing = false;
      }
    }
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    loadingMore = true;
    try {
      const res = await projtrack.loops.list(app.settings, {
        state: statusFilter,
        ...(projectFilter !== null ? { project_id: projectFilter } : {}),
        cursor: nextCursor,
        limit: 50,
      });
      applyListResponse(res, true);
      error = null;
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not load more loops', 'alert');
    } finally {
      loadingMore = false;
    }
  }

  async function syncGlobalOpenLoopsAndFleet() {
    // Refresh global unfiltered open loops when currently on another filter/project so badge stays exact.
    if (projectFilter !== null || statusFilter !== 'open') {
      try {
        const snap = await projtrack.loops.list(app.settings, { state: 'open', limit: 50 });
        app.setOpenLoopsSnapshot(snap);
      } catch {
        // Best-effort badge refresh
      }
    }
    if (app.fleet && !app.fleetLegacyFallback && typeof projtrack.fleet === 'function') {
      try {
        const freshFleet = await projtrack.fleet(app.settings);
        app.setFleet(freshFleet);
      } catch {
        // Best-effort Fleet cross-sync
      }
    }
  }

  function handleMutationError(err: unknown, fallback: string) {
    if (isLoopStateChangedError(err)) {
      app.showToast('Loop changed elsewhere — refreshing latest state', 'alert');
      void load(true);
      void syncGlobalOpenLoopsAndFleet();
      return;
    }
    if (isDeliveryUncertainError(err)) {
      app.showToast('Delivery uncertain — reconcile required before editing', 'alert');
      void load(true);
      void syncGlobalOpenLoopsAndFleet();
      return;
    }
    if (isActionInFlightError(err)) {
      app.showToast('Another action is currently in flight for this loop', 'alert');
      void load(true);
      return;
    }
    app.showToast(err instanceof Error ? err.message : fallback, 'alert');
  }

  function applyLocalLoopUpdate(updated: OpenLoop) {
    app.applyLoopMutation(updated);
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

  async function handleSnooze(loop: OpenLoop, minutes: number) {
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.snooze(app.settings, loop.id, {
        expected_version: loop.version,
        minutes,
        client_op_id: generateClientOpId('loop_snooze'),
      });
      if (res?.loop) applyLocalLoopUpdate(res.loop);
      const label = minutes >= 60 ? `${Math.round(minutes / 60)}h` : `${minutes}m`;
      app.showToast(`Snoozed for ${label}`);
      await load(true);
      void syncGlobalOpenLoopsAndFleet();
    } catch (e) {
      handleMutationError(e, 'Could not snooze loop');
    } finally {
      setBusy(loop.id, false);
    }
  }

  async function handleUnsnooze(loop: OpenLoop) {
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.unsnooze(app.settings, loop.id, {
        expected_version: loop.version,
        client_op_id: generateClientOpId('loop_unsnooze'),
      });
      if (res?.loop) applyLocalLoopUpdate(res.loop);
      app.showToast('Loop unsnoozed');
      await load(true);
      void syncGlobalOpenLoopsAndFleet();
    } catch (e) {
      handleMutationError(e, 'Could not unsnooze loop');
    } finally {
      setBusy(loop.id, false);
    }
  }

  async function handleResolve(loop: OpenLoop, note?: string) {
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.resolve(app.settings, loop.id, {
        expected_version: loop.version,
        ...(note ? { note } : {}),
        client_op_id: generateClientOpId('loop_resolve'),
      });
      if (res?.loop) applyLocalLoopUpdate(res.loop);
      app.showToast('Loop resolved');
      await load(true);
      void syncGlobalOpenLoopsAndFleet();
    } catch (e) {
      handleMutationError(e, 'Could not resolve loop');
    } finally {
      setBusy(loop.id, false);
    }
  }

  async function handleDismiss(loop: OpenLoop, note?: string) {
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.dismiss(app.settings, loop.id, {
        expected_version: loop.version,
        ...(note ? { note } : {}),
        client_op_id: generateClientOpId('loop_dismiss'),
      });
      if (res?.loop) applyLocalLoopUpdate(res.loop);
      app.showToast('Loop dismissed');
      await load(true);
      void syncGlobalOpenLoopsAndFleet();
    } catch (e) {
      handleMutationError(e, 'Could not dismiss loop');
    } finally {
      setBusy(loop.id, false);
    }
  }

  async function handleReopen(loop: OpenLoop) {
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.reopen(app.settings, loop.id, {
        expected_version: loop.version,
        client_op_id: generateClientOpId('loop_reopen'),
      });
      if (res?.loop) applyLocalLoopUpdate(res.loop);
      app.showToast('Loop reopened');
      await load(true);
      void syncGlobalOpenLoopsAndFleet();
    } catch (e) {
      handleMutationError(e, 'Could not reopen loop');
    } finally {
      setBusy(loop.id, false);
    }
  }

  async function handleReconcile(loop: OpenLoop, outcome: LoopReconcileOutcome) {
    const runId = loop.active_run?.id;
    if (!runId) {
      app.showToast('No uncertain run found to reconcile', 'alert');
      void load(true);
      return;
    }
    setBusy(loop.id, true);
    try {
      const res = await projtrack.loops.reconcile(app.settings, loop.id, {
        expected_version: loop.version,
        run_id: runId,
        outcome,
        client_op_id: generateClientOpId('loop_reconcile'),
      });
      if (res?.loop) applyLocalLoopUpdate(res.loop);
      app.showToast(
        outcome === 'delivered' ? 'Marked as delivered' : 'Reconciled — ready to retry'
      );
      await load(true);
      void syncGlobalOpenLoopsAndFleet();
    } catch (e) {
      handleMutationError(e, 'Could not reconcile delivery');
    } finally {
      setBusy(loop.id, false);
    }
  }

  async function handleTriggerAction(loop: OpenLoop, action: LoopAction) {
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
        await handleSnooze(loop, action.payload?.minutes ?? 60);
        return;
      }
    }

    // 2-step confirmation flow (OPEN-LOOPS-SPEC v8 §3.5, §4.3):
    // Step 1: POST /projtrack/loops/:id/confirm -> display FULL verbatim payload.
    const key = `${loop.id}:${action.id}`;
    if (confirmingActionId === key) return;
    confirmingActionId = key;
    setBusy(loop.id, true);
    try {
      const confirmation = await projtrack.loops.confirm(app.settings, loop.id, {
        expected_version: loop.version,
        action_id: action.id,
        actor: 'app',
      });
      confirmDraft = {
        loop,
        action,
        confirmation,
        clientOpId: generateClientOpId('loop_action'),
        submitting: false,
        executed: false,
        error: null,
      };
    } catch (e) {
      handleMutationError(e, 'Could not prepare confirmation');
    } finally {
      confirmingActionId = null;
      setBusy(loop.id, false);
    }
  }

  async function cancelConfirmation() {
    const draft = confirmDraft;
    if (!draft || draft.submitting) return;
    confirmDraft = null;
    if (draft.executed) return;
    const token = draft.confirmation.token;
    if (!token || revokingTokens.has(token)) return;
    revokingTokens.add(token);
    try {
      await projtrack.loops.revokeConfirm(app.settings, draft.loop.id, {
        token,
        action_id: draft.action.id,
        actor: 'app',
      });
    } catch {
      // Best-effort revoke on dismiss; token also expires after 120s server-side.
    } finally {
      revokingTokens.delete(token);
    }
  }

  async function executeConfirmedAction() {
    const draft = confirmDraft;
    if (!draft || draft.submitting) return;
    confirmDraft = { ...draft, submitting: true, error: null };
    setBusy(draft.loop.id, true);

    try {
      const res = await projtrack.loops.execute(app.settings, draft.loop.id, {
        expected_version: draft.loop.version,
        client_op_id: draft.clientOpId,
        action_id: draft.action.id,
        confirmation_token: draft.confirmation.token,
      });

      if (res?.loop) applyLocalLoopUpdate(res.loop);

      if (res?.delivery_uncertain || res?.run?.status === 'unknown') {
        confirmDraft = { ...draft, submitting: false, executed: true, error: null };
        confirmDraft = null;
        app.showToast('Delivery uncertain — inspect pane and reconcile', 'alert');
        await load(true);
        void syncGlobalOpenLoopsAndFleet();
        return;
      }

      confirmDraft = { ...draft, submitting: false, executed: true, error: null };
      confirmDraft = null;
      app.showToast(`Sent "${draft.action.label}"`);
      await load(true);
      void syncGlobalOpenLoopsAndFleet();
    } catch (e) {
      if (isDeliveryUncertainError(e)) {
        confirmDraft = null;
        app.showToast('Delivery uncertain — inspect pane and reconcile', 'alert');
        await load(true);
        void syncGlobalOpenLoopsAndFleet();
        return;
      }
      if (isLoopStateChangedError(e)) {
        confirmDraft = null;
        app.showToast('Loop changed before confirmation completed — refreshed', 'alert');
        await load(true);
        void syncGlobalOpenLoopsAndFleet();
        return;
      }
      const msg = isPaneBlockedDialogError(e)
        ? 'Live pane is currently showing a blocked dialog — nothing was sent. Open the session to inspect.'
        : e instanceof Error
          ? e.message
          : 'Action failed';
      confirmDraft = {
        ...draft,
        submitting: false,
        executed: true,
        error: msg,
      };
      await load(true);
      void syncGlobalOpenLoopsAndFleet();
    } finally {
      setBusy(draft.loop.id, false);
    }
  }

  function openTarget(loop: OpenLoop) {
    if (onOpenLoopTarget) onOpenLoopTarget(loop);
    else app.openLoopTarget(loop);
  }

  function selectStatus(next: string) {
    const casted = next as InboxStatusFilter;
    if (casted === statusFilter) return;
    statusFilter = casted;
    nextCursor = null;
    void load();
  }

  function selectProject(nextProjectId: number | null) {
    if (nextProjectId === projectFilter) return;
    projectFilter = nextProjectId;
    app.inboxProjectFilter = nextProjectId;
    nextCursor = null;
    void load();
  }

  const verbatimAction = $derived(confirmDraft?.confirmation.action ?? confirmDraft?.action ?? null);
  const verbatimPromptText = $derived(
    verbatimAction?.type === 'prompt' ? (verbatimAction.payload?.text ?? '') : null
  );
  const verbatimKeys = $derived(
    verbatimAction?.type === 'keys' ? (verbatimAction.payload?.keys ?? []) : null
  );

  // Sync incoming project filter jumps from Fleet project pills.
  $effect(() => {
    const externalProject = app.inboxProjectFilter;
    if (externalProject !== projectFilter) {
      projectFilter = externalProject;
      nextCursor = null;
      void load();
    }
  });

  onMount(() => {
    void load();
    const timer = setInterval(() => {
      if (app.visible && !app.loopsUnsupported) void load(true);
    }, app.intervals.projects);
    return () => clearInterval(timer);
  });

  let wasVisible = true;
  $effect(() => {
    const now = app.visible;
    if (now && !wasVisible && !app.loopsUnsupported) void load(true);
    wasVisible = now;
  });
</script>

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
            busy={!!busyLoopIds[loop.id]}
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

      {#if verbatimPromptText !== null}
        <div class="payload-box">
          <div class="payload-head">
            <span class="t-label">Verbatim Prompt Payload</span>
            <span class="t-meta mono">{verbatimPromptText.length} chars</span>
          </div>
          <pre
            class="verbatim-payload mono selectable"
            data-testid="confirm-verbatim-payload"
          >{verbatimPromptText}</pre>
        </div>
      {:else if verbatimKeys !== null}
        <div class="payload-box">
          <div class="payload-head">
            <span class="t-label">Verbatim Keys Payload</span>
            <span class="t-meta mono">{verbatimKeys.length} {verbatimKeys.length === 1 ? 'key' : 'keys'}</span>
          </div>
          <pre
            class="verbatim-payload mono selectable"
            data-testid="confirm-verbatim-payload"
          >{verbatimKeys.join('  ')}</pre>
        </div>
      {/if}

      {#if confirmDraft.error}
        <div class="sheet-error" role="alert" data-testid="confirm-error">
          {confirmDraft.error}
        </div>
      {/if}

      <p class="t-meta guard-note">
        Protected by 4-field pane occupant guard and live blocked-dialog verification.
        Cancelling revokes this single-use confirmation token immediately.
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
          disabled={confirmDraft.submitting || confirmDraft.executed}
          data-testid="confirm-execute-btn"
          onclick={() => void executeConfirmedAction()}
        >
          {confirmDraft.submitting ? 'Sending…' : 'Confirm & Send'}
        </button>
      </div>
    </div>
  {/if}
</Sheet>

<style>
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

<script lang="ts">
  /**
   * Individual Open Loop triage card (Phase 3 / OPEN-LOOPS-SPEC v8).
   *
   * Renders priority (P0-P3), kind, project & guarded pane context, verbatim
   * headline/question, uncertain-delivery reconciliation banner when
   * `active_run.status === 'unknown'`, suggested actions (routing pane actions
   * through 2-step confirmation), 1-tap safe lifecycle controls (Snooze
   * 1h/4h/24h, Unsnooze, Resolve, Dismiss, Reopen), and 1-tap jump to the
   * guarded TaskDetail/session view.
   */
  import Icon from './Icon.svelte';
  import RunSpinner from './RunSpinner.svelte';
  import { relativeTime } from '../lib/format';
  import {
    fleetMachineLabel,
    isLoopPromptSupported,
    loopEffectiveState,
    loopKindLabel,
    loopPriorityLabel,
    loopRequiresConfirmation,
  } from '../lib/fleet';
  import { app } from '../lib/store.svelte';
  import type { LoopAction, LoopReconcileOutcome, OpenLoop } from '../lib/types';

  let {
    loop,
    busy = false,
    capabilityLoading = false,
    onSnooze,
    onUnsnooze,
    onResolve,
    onDismiss,
    onReopen,
    onTriggerAction,
    onReconcile,
    onOpenTarget,
    onFilterProject,
  }: {
    loop: OpenLoop;
    busy?: boolean;
    capabilityLoading?: boolean;
    onSnooze: (loop: OpenLoop, minutes: number) => void;
    onUnsnooze: (loop: OpenLoop) => void;
    onResolve: (loop: OpenLoop) => void;
    onDismiss?: (loop: OpenLoop) => void;
    onReopen: (loop: OpenLoop) => void;
    onTriggerAction: (loop: OpenLoop, action: LoopAction) => void;
    onReconcile: (loop: OpenLoop, outcome: LoopReconcileOutcome) => void;
    onOpenTarget: (loop: OpenLoop) => void;
    onFilterProject?: (projectId: number) => void;
  } = $props();

  const SNOOZE_PRESETS = [
    { minutes: 60, label: '1h' },
    { minutes: 240, label: '4h' },
    { minutes: 1440, label: '24h' },
  ] as const;

  const effectiveState = $derived(loopEffectiveState(loop));
  const priorityLabel = $derived(loopPriorityLabel(loop.priority));
  const kindLabel = $derived(loopKindLabel(loop.kind));
  const runStatus = $derived(loop.active_run?.status ?? null);
  const isUncertain = $derived(runStatus === 'unknown');
  const isInFlight = $derived(runStatus === 'claimed' || runStatus === 'dispatching');
  const isBlockedByRun = $derived(isUncertain || isInFlight);
  const controlsDisabled = $derived(busy || isBlockedByRun);

  const projectLabel = $derived(
    loop.project_name?.trim() ||
      app.fleetProjectFor(loop.project_id)?.name ||
      `Project #${loop.project_id}`
  );

  const machineLabelText = $derived(
    loop.machine ? fleetMachineLabel(loop.machine, app.fleet?.machines ?? [], app.machines) : ''
  );

  const providerLabelText = $derived.by(() => {
    if (!loop.provider) return '';
    if (loop.provider === 'agy') return 'AGY';
    if (loop.provider === 'claude') return 'Claude';
    if (loop.provider === 'codex') return 'Codex';
    return loop.provider;
  });

  const targetJumpLabel = $derived.by(() => {
    if (loop.task_id != null) return `Open Task #${loop.task_id}`;
    if (loop.bridge_pane_id) return 'Open Session';
    return 'Open Project';
  });

  const snoozeUntilLabel = $derived.by(() => {
    if (!loop.snooze_until) return '';
    const ts = Date.parse(loop.snooze_until);
    if (Number.isNaN(ts)) return loop.snooze_until;
    const diffMin = Math.round((ts - Date.now()) / 60_000);
    if (diffMin <= 0) return 'due now';
    if (diffMin < 60) return `in ${diffMin}m`;
    const hours = Math.round(diffMin / 60);
    if (hours < 48) return `in ${hours}h`;
    return `in ${Math.round(hours / 24)}d`;
  });

  const promptSupport = $derived(
    isLoopPromptSupported(loop, {
      fleet: app.fleet,
      machines: app.machines,
      socketOnlyMachines: app.socketOnlyMachines,
      capabilityLoading,
    })
  );
  const visibleSuggestedActions = $derived(
    loop.suggested_actions.filter((a) => !(a.type === 'prompt' && !promptSupport.supported))
  );
  const hiddenSocketPrompt = $derived(
    !promptSupport.supported && loop.suggested_actions.some((a) => a.type === 'prompt')
  );

  function isPaneMutatingAction(action: LoopAction): boolean {
    return action.type === 'prompt' || action.type === 'keys';
  }

  function actionDisabled(action: LoopAction): boolean {
    if (controlsDisabled) return true;
    if (isPaneMutatingAction(action) && !loop.guard_complete) return true;
    if (action.type === 'prompt' && (promptSupport.pending || !promptSupport.supported)) return true;
    return false;
  }
</script>

<article
  class="loop-card"
  class:p0={loop.priority === 0}
  class:p1={loop.priority === 1}
  class:uncertain={isUncertain}
  class:closed={effectiveState === 'resolved' || effectiveState === 'dismissed'}
  data-testid="loop-card"
  data-loop-id={loop.id}
  data-priority={loop.priority}
  data-state={effectiveState}
>
  <div class="card-top">
    <span
      class="prio-badge"
      class:p0={loop.priority === 0}
      class:p1={loop.priority === 1}
      class:p2={loop.priority === 2}
      class:p3={loop.priority === 3}
      data-testid="loop-priority"
    >
      {priorityLabel}
    </span>
    <span class="kind-badge">{kindLabel}</span>
    {#if onFilterProject}
      <button
        type="button"
        class="proj-chip"
        onclick={() => onFilterProject?.(loop.project_id)}
      >
        {projectLabel}
      </button>
    {:else}
      <span class="proj-chip static">{projectLabel}</span>
    {/if}
    {#if loop.stale}
      <span class="stale-badge" title="Open for 48h+">Stale</span>
    {/if}
    {#if effectiveState === 'snoozed'}
      <span class="state-badge snoozed">
        Snoozed{snoozeUntilLabel ? ` · ${snoozeUntilLabel}` : ''}
      </span>
    {:else if effectiveState === 'resolved'}
      <span class="state-badge resolved">Resolved</span>
    {:else if effectiveState === 'dismissed'}
      <span class="state-badge dismissed">Dismissed</span>
    {/if}
    <span class="age t-meta">{relativeTime(loop.created_at)}</span>
  </div>

  <div class="card-body">
    <h3 class="t-heading headline">{loop.headline}</h3>
    <p class="t-body question selectable">{loop.question}</p>

    <div class="meta-row">
      {#if machineLabelText}
        <span class="meta-chip">{machineLabelText}</span>
      {/if}
      {#if providerLabelText}
        <span class="meta-chip" class:agy={loop.provider === 'agy'}>{providerLabelText}</span>
      {/if}
      {#if loop.pane_id || loop.pane_ref}
        <span class="meta-chip mono">{loop.pane_id || loop.pane_ref}</span>
      {/if}
      {#if loop.task_id != null}
        <span class="meta-chip mono">#{loop.task_id}</span>
      {/if}
      {#if loop.guard_complete}
        <span class="meta-chip guarded" title="Guarded pane identity verified">Guarded</span>
      {/if}
      <span class="meta-chip version mono">v{loop.version}</span>
    </div>

    {#if (effectiveState === 'resolved' || effectiveState === 'dismissed') && loop.resolution_note}
      <p class="t-meta resolution-note">Note: {loop.resolution_note}</p>
    {/if}
  </div>

  {#if isUncertain && loop.active_run}
    <div class="uncertain-banner" role="alert" data-testid="loop-uncertain-banner">
      <div class="banner-head">
        <span class="banner-icon"><Icon name="alert" size={16} /></span>
        <div class="banner-text">
          <strong>Delivery uncertain — reconcile required</strong>
          <p class="t-meta banner-detail">
            Action <span class="mono">{loop.active_run.action_id}</span>
            ({loop.active_run.action_type}) entered dispatch with an ambiguous outcome.
            Automatic retry is blocked and pane reaper protection stays active until you verify the pane.
            {#if loop.active_run.detail}
              <span class="detail-reason"> ({loop.active_run.detail})</span>
            {/if}
          </p>
        </div>
      </div>
      <div class="reconcile-actions">
        <button
          type="button"
          class="btn primary"
          disabled={busy}
          data-testid="reconcile-delivered-btn"
          onclick={() => onReconcile(loop, 'delivered')}
        >
          Mark Delivered
        </button>
        <button
          type="button"
          class="btn warn"
          disabled={busy}
          data-testid="reconcile-retry-btn"
          onclick={() => onReconcile(loop, 'retry_ready')}
        >
          Allow Retry
        </button>
      </div>
    </div>
  {:else if isInFlight && loop.active_run}
    <div class="inflight-banner" role="status" data-testid="loop-inflight-banner">
      <RunSpinner size={12} title="Action in flight" />
      <span class="t-meta">
        Action <span class="mono">{loop.active_run.action_id}</span> is
        {loop.active_run.status}…
      </span>
    </div>
  {/if}

  {#if (effectiveState === 'open' || effectiveState === 'snoozed') && (visibleSuggestedActions.length > 0 || hiddenSocketPrompt)}
    {#if visibleSuggestedActions.length > 0}
      <div class="suggested-row" role="group" aria-label="Suggested actions">
        {#each visibleSuggestedActions as action (action.id)}
          {@const needsConfirm = loopRequiresConfirmation(action)}
          {@const paneAction = isPaneMutatingAction(action)}
          {@const promptPending = action.type === 'prompt' && Boolean(promptSupport.pending)}
          <button
            type="button"
            class="btn suggested"
            class:pane-action={paneAction}
            disabled={actionDisabled(action)}
            title={paneAction && !loop.guard_complete
              ? 'Pane guard identity is incomplete — open the session to inspect'
              : promptPending
                ? promptSupport.reason || 'Checking remote machine transport capability…'
                : needsConfirm
                  ? 'Opens full payload review before sending'
                  : action.label}
            data-testid="loop-suggested-action"
            data-action-id={action.id}
            data-capability-pending={promptPending ? 'true' : undefined}
            onclick={() => onTriggerAction(loop, action)}
          >
            <span>{action.label}</span>
            {#if promptPending}
              <span class="confirm-tag">Checking…</span>
            {:else if needsConfirm}
              <span class="confirm-tag">Review</span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
    {#if hiddenSocketPrompt && promptSupport.reason}
      <p class="t-meta guard-warning" data-testid="socket-remote-prompt-note">
        {promptSupport.reason}
      </p>
    {/if}
    {#if !loop.guard_complete && visibleSuggestedActions.some(isPaneMutatingAction)}
      <p class="t-meta guard-warning">
        Pane guard metadata is incomplete; guarded pane actions are disabled. Open the session directly to inspect.
      </p>
    {/if}
  {/if}

  <div class="controls-bar">
    <div class="safe-actions">
      {#if effectiveState === 'open'}
        <span class="snooze-group" role="group" aria-label="Snooze">
          <span class="snooze-icon" aria-hidden="true"><Icon name="clock" size={13} /></span>
          {#each SNOOZE_PRESETS as preset (preset.minutes)}
            <button
              type="button"
              class="btn mini"
              disabled={controlsDisabled}
              data-testid="loop-snooze-{preset.label}"
              onclick={() => onSnooze(loop, preset.minutes)}
            >
              {preset.label}
            </button>
          {/each}
        </span>
        <button
          type="button"
          class="btn resolve"
          disabled={controlsDisabled}
          data-testid="loop-resolve-btn"
          onclick={() => onResolve(loop)}
        >
          Resolve
        </button>
        {#if onDismiss}
          <button
            type="button"
            class="btn muted"
            disabled={controlsDisabled}
            data-testid="loop-dismiss-btn"
            onclick={() => onDismiss?.(loop)}
          >
            Dismiss
          </button>
        {/if}
      {:else if effectiveState === 'snoozed'}
        <button
          type="button"
          class="btn primary"
          disabled={controlsDisabled}
          data-testid="loop-unsnooze-btn"
          onclick={() => onUnsnooze(loop)}
        >
          Unsnooze
        </button>
        <button
          type="button"
          class="btn resolve"
          disabled={controlsDisabled}
          data-testid="loop-resolve-btn"
          onclick={() => onResolve(loop)}
        >
          Resolve
        </button>
      {:else}
        <button
          type="button"
          class="btn primary"
          disabled={controlsDisabled}
          data-testid="loop-reopen-btn"
          onclick={() => onReopen(loop)}
        >
          Reopen
        </button>
      {/if}
    </div>

    <button
      type="button"
      class="jump-btn"
      data-testid="loop-open-target-btn"
      onclick={() => onOpenTarget(loop)}
    >
      <span>{targetJumpLabel}</span>
      <Icon name="forward" size={14} />
    </button>
  </div>
</article>

<style>
  .loop-card {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
    margin-bottom: 12px;
    overflow: hidden;
    transition: border-color var(--d-fast) var(--ease-out);
  }
  .loop-card.p0 {
    border-color: color-mix(in srgb, var(--c-alert) 50%, var(--hairline));
  }
  .loop-card.p1 {
    border-color: color-mix(in srgb, var(--c-wait) 35%, var(--hairline));
  }
  .loop-card.uncertain {
    border-color: color-mix(in srgb, var(--c-wait) 65%, var(--hairline));
  }
  .loop-card.closed {
    opacity: 0.78;
  }

  .card-top {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 11px 14px 0;
  }
  .prio-badge {
    font-size: 11px;
    line-height: 16px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 6px;
    background: var(--surface-2);
    color: var(--t-secondary);
  }
  .prio-badge.p0 {
    background: var(--c-alert);
    color: #fff;
  }
  .prio-badge.p1 {
    background: color-mix(in srgb, var(--c-wait) 22%, var(--surface-2));
    color: var(--c-wait);
    border: 1px solid color-mix(in srgb, var(--c-wait) 45%, transparent);
  }
  .prio-badge.p2 {
    background: color-mix(in srgb, var(--accent) 18%, var(--surface-2));
    color: var(--accent);
    border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
  }
  .prio-badge.p3 {
    color: var(--t-tertiary);
    border: 1px solid var(--hairline);
  }

  .kind-badge {
    font-size: 11px;
    line-height: 16px;
    font-weight: 600;
    padding: 1px 7px;
    border-radius: var(--r-chip);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
  }
  .proj-chip {
    font-size: 11px;
    line-height: 16px;
    font-weight: 600;
    padding: 1px 7px;
    border-radius: var(--r-chip);
    background: color-mix(in srgb, var(--accent) 10%, var(--surface-2));
    border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
    color: var(--t-primary);
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .proj-chip.static {
    cursor: default;
  }
  .stale-badge {
    font-size: 10.5px;
    line-height: 15px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 6px;
    color: var(--c-wait);
    background: color-mix(in srgb, var(--c-wait) 14%, transparent);
    border: 1px solid color-mix(in srgb, var(--c-wait) 35%, transparent);
  }
  .state-badge {
    font-size: 10.5px;
    line-height: 15px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 6px;
    border: 1px solid var(--hairline);
  }
  .state-badge.snoozed {
    color: var(--c-wait);
    background: color-mix(in srgb, var(--c-wait) 12%, transparent);
    border-color: color-mix(in srgb, var(--c-wait) 35%, transparent);
  }
  .state-badge.resolved {
    color: var(--c-live);
    background: color-mix(in srgb, var(--c-live) 12%, transparent);
    border-color: color-mix(in srgb, var(--c-live) 35%, transparent);
  }
  .state-badge.dismissed {
    color: var(--t-tertiary);
    background: var(--surface-2);
  }
  .age {
    margin-left: auto;
    font-size: 12px;
    flex: none;
  }

  .card-body {
    padding: 8px 14px 10px;
  }
  .headline {
    margin: 0;
    color: var(--t-primary);
  }
  .question {
    margin: 6px 0 0;
    color: var(--t-secondary);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .meta-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 8px;
  }
  .meta-chip {
    font-size: 11px;
    line-height: 15px;
    padding: 1px 6px;
    border-radius: 6px;
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
  }
  .meta-chip.agy {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 40%, transparent);
  }
  .meta-chip.guarded {
    color: var(--c-live);
    border-color: color-mix(in srgb, var(--c-live) 35%, transparent);
  }
  .meta-chip.version {
    color: var(--t-tertiary);
  }
  .resolution-note {
    margin: 8px 0 0;
    padding: 6px 8px;
    border-radius: 8px;
    background: var(--surface-2);
  }

  .uncertain-banner {
    margin: 0 14px 10px;
    padding: 10px 12px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--c-wait) 12%, var(--surface-2));
    border: 1px solid color-mix(in srgb, var(--c-wait) 45%, transparent);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .banner-head {
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }
  .banner-icon {
    color: var(--c-wait);
    margin-top: 1px;
    flex: none;
  }
  .banner-text {
    min-width: 0;
    font-size: 13px;
  }
  .banner-detail {
    margin: 3px 0 0;
  }
  .detail-reason {
    color: var(--t-primary);
  }
  .reconcile-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .inflight-banner {
    margin: 0 14px 10px;
    padding: 8px 10px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--accent) 10%, var(--surface-2));
    border: 1px solid color-mix(in srgb, var(--accent) 32%, transparent);
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .suggested-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 0 14px 10px;
  }
  .guard-warning {
    margin: -4px 14px 10px;
    font-size: 12px;
    color: var(--c-wait);
  }

  .controls-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 14px;
    border-top: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--surface-2) 45%, var(--surface));
  }
  .safe-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .snooze-group {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 4px 2px 7px;
    border-radius: var(--r-button);
    background: var(--surface);
    border: 1px solid var(--hairline);
  }
  .snooze-icon {
    color: var(--t-tertiary);
    display: flex;
  }

  .btn {
    min-height: 32px;
    padding: 0 10px;
    border-radius: var(--r-button);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-primary);
    font-size: 12.5px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .btn.mini {
    min-height: 26px;
    padding: 0 7px;
    font-size: 12px;
    border-radius: 8px;
    background: var(--surface-2);
  }
  .btn.primary {
    background: color-mix(in srgb, var(--accent) 22%, var(--surface-2));
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }
  .btn.pane-action {
    background: color-mix(in srgb, var(--accent) 18%, var(--surface-2));
    border-color: color-mix(in srgb, var(--accent) 48%, transparent);
  }
  .btn.resolve {
    background: color-mix(in srgb, var(--c-live) 14%, var(--surface-2));
    border-color: color-mix(in srgb, var(--c-live) 40%, transparent);
    color: var(--c-live);
  }
  .btn.warn {
    background: color-mix(in srgb, var(--c-wait) 18%, var(--surface-2));
    border-color: color-mix(in srgb, var(--c-wait) 48%, transparent);
    color: var(--c-wait);
  }
  .btn.muted {
    color: var(--t-secondary);
  }
  .confirm-tag {
    font-size: 10px;
    line-height: 14px;
    padding: 0 5px;
    border-radius: 5px;
    background: color-mix(in srgb, var(--accent) 28%, transparent);
    color: var(--t-primary);
  }

  .jump-btn {
    margin-left: auto;
    min-height: 32px;
    padding: 0 10px;
    border-radius: var(--r-button);
    color: var(--accent);
    font-size: 12.5px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .jump-btn:active {
    background: var(--surface-2);
  }
</style>

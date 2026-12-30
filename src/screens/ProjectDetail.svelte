<script lang="ts">
  // Unified Project Detail (Phase 2B) with full backward compatibility for Phase 0 legacy hubs:
  //  1. Live Tabs (grouped by computer, split tabs grouped, plain shells collapsible, offline dimmed)
  //  2. Needs Review / Unlinked running tasks + stale queued jobs
  //  3. Queued jobs & queued tasks
  //  4. Archived History (collapsible; auto-expanded when 0 live tabs)
  import Header from '../components/Header.svelte';
  import StatusDot from '../components/StatusDot.svelte';
  import RunSpinner from '../components/RunSpinner.svelte';
  import Icon from '../components/Icon.svelte';
  import SectionLabel from '../components/SectionLabel.svelte';
  import TaskRow from '../components/TaskRow.svelte';
  import Skeleton from '../components/Skeleton.svelte';
  import ErrorBanner from '../components/ErrorBanner.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import ActionSheet from '../components/ActionSheet.svelte';
  import NewTabSheet from '../components/NewTabSheet.svelte';
  import { app } from '../lib/store.svelte';
  import { ApiError, apiFailureText, isFleetUnsupportedError, projtrack } from '../lib/api';
  import { isSettled, liveTaskStatus } from '../lib/live';
  import { relativeTime, statusSpec } from '../lib/format';
  import { dormancy } from '../lib/dormancy';
  import {
    activeQueuedJobs,
    fleetMachineLabel,
    groupProjectPanesByHost,
    isPaneOffline,
    paneDisplayTitle,
    paneProviderKey,
    paneProviderLabel,
    projectRoutingBadge,
  } from '../lib/fleet';
  import type {
    FleetPane,
    HistorySession,
    ProjectDetail,
    ProjectStatus,
    Task,
    TaskStatus,
  } from '../lib/types';
  import { onMount } from 'svelte';

  let {
    projectId,
    onBack,
    onOpenTask,
    onOpenPane,
    onOpenSession,
  }: {
    projectId: number;
    onBack: () => void;
    onOpenTask: (task: Task, opts?: { unlinked?: boolean }) => void;
    onOpenPane?: (pane: FleetPane) => void;
    onOpenSession?: (paneId: string) => void;
  } = $props();

  let project = $state<ProjectDetail | null>(null);
  let historySessions = $state<HistorySession[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let gone = $state(false);
  let menuOpen = $state(false);
  let descExpanded = $state(false);
  let createTabOpen = $state(false);

  /** Plain shells collapsible state per machine (`machine` -> expanded). */
  let shellsOpenByHost = $state<Record<string, boolean>>({});
  /** Archived history collapsible override (`null` = auto: expanded iff 0 live tabs). */
  let historyExpandedOverride = $state<boolean | null>(null);
  let busyTaskId = $state<number | null>(null);

  const fleetProject = $derived(app.fleetProjectFor(projectId));
  const fleetMachines = $derived(app.fleet?.machines ?? []);
  const routingBadge = $derived(
    fleetProject ? projectRoutingBadge(fleetProject, fleetMachines, app.machines) : ''
  );

  // Unified Live Tabs grouped by computer.
  const hostGroups = $derived(
    fleetProject
      ? groupProjectPanesByHost(fleetProject.panes ?? [], fleetMachines, app.machines)
      : []
  );
  const totalLiveTabs = $derived(
    hostGroups.reduce((sum, g) => sum + g.totalPanes, 0)
  );
  const hasUnifiedTabs = $derived(totalLiveTabs > 0);

  // Legacy running & needs-review tasks (when no unified fleet panes exist).
  const ledgerRunning = $derived(project?.tasks.filter((t) => t.status === 'running') ?? []);
  const running = $derived(
    hasUnifiedTabs
      ? []
      : ledgerRunning.filter(
          (t) => !isSettled(liveTaskStatus(t, app.paneIndex, app.panesKnown, app.machineNames))
        )
  );
  const unlinkedRunning = $derived.by(() => {
    if (fleetProject?.unlinked_running_tasks?.length) {
      return fleetProject.unlinked_running_tasks;
    }
    if (hasUnifiedTabs) return [];
    return ledgerRunning.filter((t) =>
      isSettled(liveTaskStatus(t, app.paneIndex, app.panesKnown, app.machineNames))
    );
  });

  const queuedJobs = $derived(fleetProject ? activeQueuedJobs(fleetProject) : []);
  const staleQueuedJobs = $derived(fleetProject?.stale_queued_jobs ?? []);
  const queuedTasks = $derived.by(() => {
    const fromProject = project?.tasks.filter((t) => t.status === 'queued') ?? [];
    const fromFleet = fleetProject?.queued_tasks ?? [];
    const byId = new Map<number, Task>();
    for (const t of [...fromFleet, ...fromProject]) byId.set(t.id, t);
    return [...byId.values()];
  });

  const finished = $derived.by(() => {
    const byId = new Map<number, Task>();
    for (const t of fleetProject?.history?.tasks ?? []) {
      if (['done', 'failed', 'abandoned'].includes(t.status)) byId.set(t.id, t);
    }
    for (const t of project?.tasks ?? []) {
      if (['done', 'failed', 'abandoned'].includes(t.status)) byId.set(t.id, t);
    }
    return [...byId.values()].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  });

  // Archived sessions without a matching finished task already listed.
  const archivedSessionsOnly = $derived.by(() => {
    const taskIds = new Set(finished.map((t) => t.id));
    const merged = new Map<number, HistorySession>();
    for (const s of fleetProject?.history?.sessions ?? []) merged.set(s.id, s);
    for (const s of historySessions) merged.set(s.id, s);
    return [...merged.values()].filter((s) => !s.task_id || !taskIds.has(s.task_id));
  });

  const historyCount = $derived(finished.length + archivedSessionsOnly.length);
  const historyExpanded = $derived(
    historyExpandedOverride !== null ? historyExpandedOverride : !hasUnifiedTabs
  );

  const activityAt = $derived(
    project
      ? project.last_activity || project.updated_at
      : fleetProject
        ? fleetProject.last_activity || fleetProject.updated_at
        : ''
  );
  const quiet = $derived(project ? dormancy(project) : { note: '', soon: false, hoursLeft: 0 });

  const hasAnyContent = $derived(
    hasUnifiedTabs ||
      running.length > 0 ||
      unlinkedRunning.length > 0 ||
      staleQueuedJobs.length > 0 ||
      queuedJobs.length > 0 ||
      queuedTasks.length > 0 ||
      historyCount > 0
  );

  function openLivePane(pane: FleetPane) {
    if (onOpenPane) {
      onOpenPane(pane);
    } else if (onOpenSession) {
      onOpenSession(pane.bridge_pane_id || pane.pane_id);
    }
  }

  function isHostShellsOpen(hostMachine: string, agentCount: number, shellCount: number): boolean {
    if (hostMachine in shellsOpenByHost) return shellsOpenByHost[hostMachine];
    // Plain shells are collapsed by default whenever agent tabs exist or >2 shells.
    return agentCount === 0 && shellCount <= 2;
  }

  async function load() {
    try {
      project = await projtrack.project(app.settings, projectId);
      error = null;
      gone = false;
      app.noteSuccess();
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        gone = true;
        error = null;
      } else {
        error = apiFailureText('projtrack', e, !!app.settings.token);
        app.noteFailure();
      }
    } finally {
      loading = false;
    }

    // Refresh unified fleet slice quietly when not in legacy fallback mode.
    if (!app.fleetLegacyFallback && typeof projtrack.fleet === 'function') {
      const reqConnGen = app.connectionGeneration;
      const reqSettings = { ...app.settings };
      try {
        const f = await projtrack.fleet(reqSettings);
        app.setFleet(f, reqConnGen);
      } catch (e) {
        if (isFleetUnsupportedError(e) && reqConnGen === app.connectionGeneration) {
          app.fleetLegacyFallback = true;
        }
      }
    }

    // Best-effort archived sessions (ignore 404/501 on older hubs).
    if (typeof projtrack.historySessions === 'function') {
      try {
        const res = await projtrack.historySessions(app.settings, projectId);
        historySessions = res?.sessions ?? [];
      } catch {
        /* optional history endpoint */
      }
    }
  }

  async function setStatus(status: ProjectStatus) {
    try {
      await projtrack.setProjectStatus(app.settings, projectId, status);
      if (project) project = { ...project, status };
      app.showToast(`Marked ${status}`);
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not update', 'alert');
    }
  }

  async function resolveTask(task: Task, status: TaskStatus) {
    busyTaskId = task.id;
    try {
      await projtrack.setTaskStatus(app.settings, task.id, status);
      app.showToast(`Marked ${status}`);
      await load();
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not update task', 'alert');
    } finally {
      busyTaskId = null;
    }
  }

  onMount(() => {
    void load();
    const timer = setInterval(() => {
      if (app.visible) void load();
    }, 10_000);
    return () => clearInterval(timer);
  });

  let wasVisible = true;
  $effect(() => {
    const now = app.visible;
    if (now && !wasVisible) void load();
    wasVisible = now;
  });
</script>

{#if gone}
  <Header title="" onBack={onBack} compact />
  <EmptyState text="This project was deleted" actionLabel="Back" onAction={onBack} />
{:else}
  <Header
    title={project?.name ?? fleetProject?.name ?? ''}
    onBack={onBack}
    onAdd={onOpenSession || onOpenPane ? () => (createTabOpen = true) : undefined}
    onMore={project ? () => (menuOpen = true) : undefined}
    compact={false}
  >
    {#snippet subtitle()}
      {#if project || fleetProject}
        {@const st = project?.status ?? fleetProject?.status ?? 'active'}
        <div class="meta">
          <StatusDot domain="project" value={st} size={9} pulse={false} />
          <span class="t-meta">
            {statusSpec('project', st).label}
            {#if activityAt} · active {relativeTime(activityAt)}{/if}
            {#if quiet.note}
              <span class="quiet" data-testid="dormancy-note">· {quiet.note}</span>
            {/if}
          </span>
          {#if routingBadge}
            <span class="routing-pill" data-testid="project-routing-badge">{routingBadge}</span>
          {/if}
        </div>
      {/if}
    {/snippet}
  </Header>

  <div class="scroll">
    {#if error}
      <ErrorBanner text={error} onRetry={load} />
    {/if}

    {#if loading && !project && !fleetProject}
      <Skeleton shape="line" />
      <div class="gap"></div>
      <Skeleton shape="row" />
      <Skeleton shape="row" />
    {:else if project || fleetProject}
      <div class="body" class:dim={!!error}>
        {#if project?.description}
          <button
            class="t-body desc"
            class:clamp={!descExpanded}
            onclick={() => (descExpanded = !descExpanded)}
          >
            {project.description}
          </button>
        {/if}

        <!-- 1. Unified Live Tabs (grouped by computer, plain shells collapsible) -->
        {#if hasUnifiedTabs}
          <SectionLabel text="Live tabs ({totalLiveTabs})" />
          {#each hostGroups as hg (hg.machine)}
            {@const shellsOpen = isHostShellsOpen(
              hg.machine,
              hg.agentPanes.length,
              hg.shellPanes.length
            )}
            <section
              class="host-group"
              class:offline-group={hg.offline}
              data-testid="project-host-group"
              data-host={hg.machine}
              data-offline={hg.offline ? 'true' : 'false'}
            >
              <div class="host-head">
                <span class="host-dot" class:on={!hg.offline} aria-hidden="true"></span>
                <span class="t-label host-title">{hg.label}</span>
                {#if hg.offline}
                  <span class="t-meta offline-label">{hg.offlineNote || 'offline'}</span>
                {/if}
              </div>

              {#each hg.agentTabs as tab (tab.tabKey)}
                {#if tab.panes.length > 1}
                  <div class="split-tab">
                    <div class="t-meta split-head">
                      {tab.tabLabel} · {tab.panes.length} split panes
                    </div>
                    {#each tab.panes as pane (pane.bridge_pane_id || pane.terminal_id || pane.pane_id)}
                      {@render livePaneRow(pane, hg.offline)}
                    {/each}
                  </div>
                {:else}
                  {@render livePaneRow(tab.panes[0], hg.offline)}
                {/if}
              {/each}

              {#if hg.shellPanes.length > 0}
                <button
                  type="button"
                  class="shells-collapse"
                  aria-expanded={shellsOpen}
                  onclick={() =>
                    (shellsOpenByHost = {
                      ...shellsOpenByHost,
                      [hg.machine]: !shellsOpen,
                    })}
                >
                  <span class="caret" class:open={shellsOpen}>
                    <Icon name="forward" size={14} />
                  </span>
                  <span class="t-meta">Shells ({hg.shellPanes.length})</span>
                </button>
                {#if shellsOpen}
                  <div class="shells-list">
                    {#each hg.shellPanes as pane (pane.bridge_pane_id || pane.terminal_id || pane.pane_id)}
                      {@render livePaneRow(pane, hg.offline)}
                    {/each}
                  </div>
                {/if}
              {/if}
            </section>
          {/each}
        {/if}

        <!-- Legacy Running section when talking to an older hub without unified fleet panes -->
        {#if running.length}
          <SectionLabel text="Running" />
          {#each running as t (t.id)}<TaskRow task={t} onOpen={() => onOpenTask(t)} />{/each}
        {/if}

        <!-- 2. Needs Review / Unlinked running tasks + stale queued jobs -->
        {#if unlinkedRunning.length || staleQueuedJobs.length}
          <SectionLabel text={hasUnifiedTabs ? 'Needs review / Unlinked' : 'Needs review'} />
          {#each unlinkedRunning as t (t.id)}
            {@const isFleetUnlinked =
              Boolean(fleetProject?.unlinked_running_tasks?.some((u) => u.id === t.id)) ||
              app.isTaskUnlinkedInFleet(t.id, t.status)}
            <div class="unlinked-wrap">
              <TaskRow
                task={t}
                onOpen={() =>
                  onOpenTask(t, isFleetUnlinked ? { unlinked: true } : undefined)}
              />
              {#if hasUnifiedTabs || isFleetUnlinked}
                <div class="unlinked-actions">
                  <button
                    type="button"
                    class="mini-btn"
                    disabled={busyTaskId === t.id}
                    onclick={() => void resolveTask(t, 'done')}
                  >
                    Mark done
                  </button>
                  <button
                    type="button"
                    class="mini-btn danger"
                    disabled={busyTaskId === t.id}
                    onclick={() => void resolveTask(t, 'abandoned')}
                  >
                    Abandon
                  </button>
                </div>
              {/if}
            </div>
          {/each}
          {#each staleQueuedJobs as job (job.id)}
            <div class="job-card stale-job" data-testid="stale-queued-job">
              <div class="job-top">
                <StatusDot domain="task" value="failed" size={9} pulse={false} />
                <span class="t-body job-title">{job.title}</span>
                <span class="badge stale-badge">Stale</span>
              </div>
              <div class="job-meta t-meta">
                {#if job.target_machine}
                  <span class="badge">
                    {fleetMachineLabel(job.target_machine, fleetMachines, app.machines)}
                  </span>
                {/if}
                {#if job.needs?.tools?.length}
                  {#each job.needs.tools as tool (tool)}
                    <span class="badge mono">{tool}</span>
                  {/each}
                {/if}
              </div>
            </div>
          {/each}
        {/if}

        <!-- 3. Queued jobs & queued tasks -->
        {#if queuedJobs.length || queuedTasks.length}
          <SectionLabel text="Queued ({queuedJobs.length + queuedTasks.length})" />
          {#each queuedJobs as job (job.id)}
            <div class="job-card" data-testid="queued-job-card">
              <div class="job-top">
                <StatusDot domain="task" value="queued" size={9} pulse={false} />
                <span class="t-body job-title">{job.title}</span>
                <span class="badge">{job.status}</span>
              </div>
              <div class="job-meta t-meta">
                {#if job.target_machine || job.claimed_by}
                  <span class="badge">
                    {fleetMachineLabel(
                      job.claimed_by || job.target_machine || '',
                      fleetMachines,
                      app.machines
                    )}
                  </span>
                {/if}
                {#if job.needs?.tools?.length}
                  {#each job.needs.tools as tool (tool)}
                    <span class="badge mono">{tool}</span>
                  {/each}
                {/if}
              </div>
            </div>
          {/each}
          {#each queuedTasks as t (t.id)}<TaskRow task={t} onOpen={() => onOpenTask(t)} />{/each}
        {/if}

        <!-- 4. Archived History (collapsible; auto-expanded when 0 live tabs) -->
        {#if historyCount > 0}
          {#if hasUnifiedTabs}
            <button
              type="button"
              class="history-toggle"
              aria-expanded={historyExpanded}
              onclick={() => (historyExpandedOverride = !historyExpanded)}
            >
              <span class="caret" class:open={historyExpanded}>
                <Icon name="forward" size={14} />
              </span>
              <span class="t-label">Archived history ({historyCount})</span>
            </button>
          {:else}
            <SectionLabel text="Finished" />
          {/if}

          {#if historyExpanded}
            {#each finished as t (t.id)}
              <TaskRow task={t} onOpen={() => onOpenTask(t)} />
            {/each}
            {#each archivedSessionsOnly as sess (sess.id)}
              <div class="hist-session" data-testid="archived-session-row">
                <div class="job-top">
                  <StatusDot domain="task" value="done" size={9} pulse={false} />
                  <span class="t-body job-title">
                    {sess.title || sess.session_key || `Session #${sess.id}`}
                  </span>
                  {#if sess.provider}
                    <span class="badge">{sess.provider}</span>
                  {/if}
                </div>
                {#if sess.summary}
                  <p class="t-meta hist-summary">{sess.summary}</p>
                {/if}
                <p class="t-meta hist-sub">
                  {#if sess.machine}
                    {fleetMachineLabel(sess.machine, fleetMachines, app.machines)} ·
                  {/if}
                  {relativeTime(sess.ended_at || sess.updated_at || sess.recorded_at || '')}
                </p>
              </div>
            {/each}
          {/if}
        {/if}

        {#if !hasAnyContent}
          <EmptyState text="No tasks or live tabs yet" />
        {/if}
      </div>
    {/if}
  </div>

  <ActionSheet
    open={menuOpen}
    title={project?.name ?? ''}
    onClose={() => (menuOpen = false)}
    actions={(['active', 'dormant', 'dead'] as ProjectStatus[]).map((s) => ({
      label: `Mark ${s}`,
      disabled: project?.status === s,
      destructive: s === 'dead',
      onSelect: () => setStatus(s),
    }))}
  />

  <NewTabSheet
    open={createTabOpen}
    onClose={() => (createTabOpen = false)}
    onCreated={(paneId) => onOpenSession?.(paneId)}
  />
{/if}

{#snippet livePaneRow(pane: FleetPane, hostOffline: boolean)}
  {@const off = hostOffline || isPaneOffline(pane, fleetMachines, app.machines)}
  {@const prov = paneProviderLabel(pane)}
  {@const provKey = paneProviderKey(pane)}
  <button
    type="button"
    class="live-row"
    class:offline-row={off}
    data-testid="project-live-tab"
    data-offline={off ? 'true' : 'false'}
    onclick={() => openLivePane(pane)}
  >
    <span class="glyph">
      {#if off}
        <StatusDot domain="pane" value="unknown" size={9} pulse={false} />
      {:else if pane.agent_status === 'working' && provKey !== 'shell'}
        <RunSpinner size={11} title="Working" />
      {:else}
        <StatusDot
          domain="pane"
          value={provKey === 'shell' ? 'idle' : pane.agent_status}
          size={9}
        />
      {/if}
    </span>
    <span class="row-mid">
      <span class="t-body row-title">{paneDisplayTitle(pane)}</span>
      <span class="row-badges">
        {#if prov}
          <span class="badge" class:agy={provKey === 'agy'} class:shell={provKey === 'shell'}>
            {prov}
          </span>
        {/if}
        {#if pane.git_branch}
          <span class="badge mono">{pane.git_branch}</span>
        {/if}
        {#if pane.workspace_label}
          <span class="t-meta ws-lbl">{pane.workspace_label}</span>
        {/if}
        {#if off}
          <span class="badge offline-badge">Offline</span>
        {:else if pane.agent_status === 'blocked'}
          <span class="badge alert-badge">Needs you</span>
        {/if}
        {#if pane.task?.placement_mismatch}
          <span class="badge warn-badge">Moved pane</span>
        {/if}
      </span>
    </span>
    <span class="chev"><Icon name="forward" size={16} /></span>
  </button>
{/snippet}

<style>
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 0 var(--pad-screen) 24px;
  }
  .meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .routing-pill {
    font-size: 11px;
    line-height: 15px;
    padding: 1px 8px;
    border-radius: var(--r-chip);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
  }
  .quiet {
    color: var(--t-tertiary);
    margin-left: 4px;
  }
  .desc {
    display: block;
    width: 100%;
    text-align: left;
    margin: 8px 0 0;
    color: var(--t-secondary);
  }
  .clamp {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .body {
    transition: opacity var(--d-base) var(--ease-out);
  }
  .body.dim {
    opacity: 0.6;
  }
  .gap {
    height: 16px;
  }

  /* Host groups & live tabs */
  .host-group {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
    margin-bottom: 10px;
    overflow: hidden;
  }
  .host-group.offline-group {
    opacity: 0.68;
  }
  .host-head {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 9px 14px;
    border-bottom: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--surface-2) 45%, transparent);
  }
  .host-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--c-dead);
    flex: none;
  }
  .host-dot.on {
    background: var(--c-live);
  }
  .host-title {
    color: var(--t-primary);
  }
  .offline-label {
    margin-left: auto;
    color: var(--t-tertiary);
  }
  .split-tab {
    border-bottom: 1px solid var(--hairline);
  }
  .split-head {
    padding: 6px 14px 2px;
    color: var(--t-tertiary);
  }
  .live-row {
    width: 100%;
    text-align: left;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 52px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--hairline);
  }
  .live-row:last-child {
    border-bottom: none;
  }
  .live-row:active {
    background: var(--surface-2);
  }
  .live-row.offline-row {
    opacity: 0.75;
  }
  .glyph {
    flex: none;
    display: grid;
    place-items: center;
    width: 12px;
  }
  .row-mid {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .row-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row-badges {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
  }
  .ws-lbl {
    color: var(--t-tertiary);
  }
  .shells-collapse {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-top: 1px solid var(--hairline);
    text-align: left;
    color: var(--t-secondary);
  }
  .shells-list {
    border-top: 1px solid var(--hairline);
  }
  .caret {
    display: flex;
    color: var(--t-tertiary);
    transition: transform var(--d-fast) var(--ease-out);
  }
  .caret.open {
    transform: rotate(90deg);
  }
  .chev {
    flex: none;
    color: var(--t-tertiary);
  }
  .badge {
    flex: none;
    font-size: 10.5px;
    line-height: 14px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 6px;
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
  }
  .badge.agy {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 40%, transparent);
  }
  .badge.shell {
    color: var(--t-tertiary);
  }
  .badge.offline-badge {
    color: var(--t-tertiary);
    border-style: dashed;
  }
  .badge.alert-badge {
    color: var(--c-alert);
    background: color-mix(in srgb, var(--c-alert) 12%, transparent);
    border-color: color-mix(in srgb, var(--c-alert) 35%, transparent);
  }
  .badge.warn-badge,
  .badge.stale-badge {
    color: var(--c-wait);
    border-color: color-mix(in srgb, var(--c-wait) 40%, transparent);
  }

  /* Unlinked & Queued */
  .unlinked-wrap {
    margin-bottom: 8px;
  }
  .unlinked-actions {
    display: flex;
    gap: 8px;
    margin: -2px 0 8px 2px;
  }
  .mini-btn {
    min-height: 30px;
    padding: 0 10px;
    border-radius: var(--r-button);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    font-size: 12px;
    font-weight: 600;
    color: var(--t-primary);
  }
  .mini-btn.danger {
    color: var(--c-alert);
  }
  .job-card,
  .hist-session {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
    padding: 11px 14px;
    margin-bottom: 8px;
  }
  .stale-job {
    border-color: color-mix(in srgb, var(--c-wait) 40%, var(--hairline));
  }
  .job-top {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .job-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .job-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  .history-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-height: 38px;
    padding: 12px 0 6px;
    text-align: left;
  }
  .hist-summary {
    margin: 5px 0 0;
  }
  .hist-sub {
    margin: 4px 0 0;
    color: var(--t-tertiary);
  }
</style>

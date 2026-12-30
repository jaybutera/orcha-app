<script lang="ts">
  /**
   * Unified Fleet screen (Phase 2B default landing view).
   *
   * Backed by `GET /projtrack/fleet`:
   *  - Live filter (default): linked projects with live/offline workspaces/tabs/shells
   *    across MacBook, Mac mini, and Windows, needs-attention pinned on top,
   *    1-tap to open any tab, inline host/provider/branch badges, offline hosts dimmed.
   *  - Active / All / Unsorted segmented filters + host & provider pills + search.
   *  - Collapsible Unsorted Workspaces section with 1-tap Link / New Project / Ignore.
   *  - Graceful legacy fallback on HTTP 404/501 (never on 5xx/network outages).
   */
  import Header from '../components/Header.svelte';
  import StatusDot from '../components/StatusDot.svelte';
  import RunSpinner from '../components/RunSpinner.svelte';
  import Icon from '../components/Icon.svelte';
  import SegmentedFilter from '../components/SegmentedFilter.svelte';
  import SectionLabel from '../components/SectionLabel.svelte';
  import Skeleton from '../components/Skeleton.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import ErrorBanner from '../components/ErrorBanner.svelte';
  import Sheet from '../components/Sheet.svelte';
  import NewTabSheet from '../components/NewTabSheet.svelte';
  import { app } from '../lib/store.svelte';
  import { apiFailureText, isFleetUnsupportedError, projtrack } from '../lib/api';
  import { statusSpec } from '../lib/format';
  import {
    filterAndSortFleetProjects,
    filteredProjectPanes,
    fleetMachineLabel,
    isMachineOffline,
    isPaneOffline,
    isShellPane,
    offlineSinceLabel,
    orderedFleetMachines,
    paneDisplayTitle,
    paneProviderKey,
    paneProviderLabel,
    projectHosts,
    projectLiveStats,
    projectOpenLoopStats,
    projectRoutingBadge,
    workspaceMatchesFilters,
    workspaceSuggestion,
    type FleetFilter,
    type ProviderFilter,
  } from '../lib/fleet';
  import type {
    FleetPane,
    FleetProject,
    FleetWorkspace,
    ProjectKind,
  } from '../lib/types';
  import { onMount } from 'svelte';

  let {
    onOpenProject,
    onOpenPane,
    onOpenSession,
    onOpenInbox,
    selectedProjectId,
    selectedPaneId,
  }: {
    onOpenProject: (id: number) => void;
    onOpenPane: (pane: FleetPane) => void;
    onOpenSession: (paneId: string) => void;
    onOpenInbox?: (projectId?: number) => void;
    selectedProjectId?: number;
    selectedPaneId?: string;
  } = $props();

  let loading = $state(!app.fleet);
  let refreshing = $state(false);
  let error = $state<string | null>(null);

  let filter = $state<FleetFilter>('live');
  let hostFilter = $state<string>('all');
  let providerFilter = $state<ProviderFilter>('all');
  let query = $state('');

  let unsortedOpen = $state(true);
  let showIgnored = $state(false);
  let shellsExpandedByProject = $state<Record<number, boolean>>({});
  let busyWorkspaceKey = $state<string | null>(null);

  // 1-tap Link to Project sheet state.
  let linkTarget = $state<FleetWorkspace | null>(null);
  let linkSearch = $state('');

  // 1-tap New Project sheet state.
  let newProjTarget = $state<FleetWorkspace | null>(null);
  let newProjName = $state('');
  let newProjKind = $state<ProjectKind>('personal');
  let newProjSaving = $state(false);

  // Shared Phase 0 `+ New Herdr Tab` sheet.
  let createTabOpen = $state(false);

  const fleet = $derived(app.fleet);
  const fleetMachines = $derived(
    orderedFleetMachines(
      fleet?.machines ?? [],
      fleet?.projects ?? [],
      fleet?.unsorted_workspaces ?? []
    )
  );
  const normalizedQuery = $derived(query.trim().toLowerCase());

  const projects = $derived(
    filterAndSortFleetProjects(fleet?.projects ?? [], {
      filter,
      hostFilter,
      providerFilter,
      query,
      fleetMachines,
    })
  );

  const attentionProjects = $derived(
    filter === 'live'
      ? projects.filter((p) => projectLiveStats(p, fleetMachines).blocked > 0)
      : []
  );
  const otherProjects = $derived(
    filter === 'live'
      ? projects.filter((p) => projectLiveStats(p, fleetMachines).blocked === 0)
      : projects
  );

  const unsortedList = $derived(
    (fleet?.unsorted_workspaces ?? []).filter((w) =>
      workspaceMatchesFilters(w, hostFilter, providerFilter, normalizedQuery)
    )
  );
  const ignoredList = $derived(fleet?.ignored_workspaces ?? []);

  const linkableProjects = $derived.by(() => {
    const q = linkSearch.trim().toLowerCase();
    return (fleet?.projects ?? [])
      .filter((p) => p.status !== 'dead')
      .filter((p) => !q || p.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name));
  });

  const totals = $derived.by(() => {
    if (fleet?.totals) return fleet.totals;
    return {
      working: 0,
      blocked: 0,
      cached_offline_blocked: 0,
      queued: 0,
      unlinked_running: 0,
      live_panes: 0,
      offline_panes: 0,
      unsorted_workspaces: 0,
      open_loops: 0,
      snoozed_loops: 0,
      uncertain_loops: 0,
    };
  });

  function jumpToProjectInbox(projectId?: number) {
    if (onOpenInbox) onOpenInbox(projectId);
    else app.openInbox(projectId ?? null);
  }

  const PROVIDER_PILLS: { key: ProviderFilter; label: string }[] = [
    { key: 'agents', label: 'Agents' },
    { key: 'agy', label: 'AGY' },
    { key: 'claude', label: 'Claude' },
    { key: 'codex', label: 'Codex' },
    { key: 'shell', label: 'Shells' },
    { key: 'queued', label: 'Queued' },
  ];

  function wsKey(ws: FleetWorkspace): string {
    return `${ws.machine}::${ws.workspace_id}::${ws.generation}`;
  }

  function hostName(machine: string): string {
    return fleetMachineLabel(machine, fleetMachines, app.machines);
  }

  function suggestedInfo(ws: FleetWorkspace) {
    const sug = workspaceSuggestion(ws);
    const projectName =
      sug.projectName ||
      (sug.projectId != null
        ? (fleet?.projects.find((p) => p.id === sug.projectId)?.name ?? `Project #${sug.projectId}`)
        : '');
    return { projectId: sug.projectId, projectName, reason: sug.reason };
  }

  function workspaceTarget(ws: FleetWorkspace) {
    const binding_id = ws.binding_id ?? ws.id;
    return binding_id !== undefined
      ? { binding_id }
      : { machine: ws.machine, workspace_id: ws.workspace_id };
  }

  function hostCountsText(p: FleetProject): string {
    const s = projectLiveStats(p, fleetMachines);
    const bits: string[] = [];
    if (s.blocked > 0) bits.push(`${s.blocked} needs you`);
    if (s.working > 0) bits.push(`${s.working} working`);
    if (s.livePanes > 0 && s.working === 0 && s.blocked === 0) {
      bits.push(`${s.livePanes} live ${s.livePanes === 1 ? 'tab' : 'tabs'}`);
    }
    if (s.queued > 0) bits.push(`${s.queued} queued`);
    if (s.unlinkedRunning > 0) bits.push(`${s.unlinkedRunning} unlinked`);
    if (s.offlinePanes > 0) {
      bits.push(
        s.allOffline
          ? `cached offline (${s.offlinePanes})`
          : `${s.offlinePanes} offline`
      );
    }
    if (bits.length === 0) {
      bits.push(statusSpec('project', p.status).label);
    }
    return bits.join(' · ');
  }

  let fleetLoadSeq = 0;
  let fleetDestroyed = false;

  async function load(quiet = false) {
    const reqSeq = ++fleetLoadSeq;
    const reqConnGen = app.connectionGeneration;
    const reqSettings = { ...app.settings };
    if (quiet) refreshing = true;
    try {
      const next = await projtrack.fleet(reqSettings, { includeIgnored: showIgnored });
      if (fleetDestroyed || reqConnGen !== app.connectionGeneration || reqSeq !== fleetLoadSeq) {
        return;
      }
      if (!app.setFleet(next, reqConnGen)) return;
      error = null;
      app.noteSuccess();
    } catch (e) {
      if (fleetDestroyed || reqConnGen !== app.connectionGeneration || reqSeq !== fleetLoadSeq) {
        return;
      }
      if (isFleetUnsupportedError(e)) {
        // Older hub without Phase 2A GET /projtrack/fleet -> graceful fallback to Phase 0.
        app.enableLegacyFleetFallback(reqConnGen);
        return;
      }
      error = apiFailureText(`projtrack at ${reqSettings.bridgeUrl}`, e, !!reqSettings.token);
      app.noteFailure();
    } finally {
      if (!fleetDestroyed && reqConnGen === app.connectionGeneration && reqSeq === fleetLoadSeq) {
        loading = false;
        refreshing = false;
      }
    }
  }

  async function linkWorkspaceToProject(ws: FleetWorkspace, projectId: number, projectName: string) {
    const key = wsKey(ws);
    busyWorkspaceKey = key;
    try {
      await projtrack.linkWorkspace(app.settings, {
        ...workspaceTarget(ws),
        project_id: projectId,
      });
      linkTarget = null;
      app.showToast(`Linked ${ws.label || ws.workspace_id} to ${projectName}`);
      await load(true);
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not link workspace', 'alert');
    } finally {
      busyWorkspaceKey = null;
    }
  }

  async function ignoreWorkspace(ws: FleetWorkspace) {
    const key = wsKey(ws);
    busyWorkspaceKey = key;
    try {
      await projtrack.ignoreWorkspace(app.settings, {
        ...workspaceTarget(ws),
        ignored: true,
      });
      app.showToast(`Ignored ${ws.label || ws.workspace_id}`);
      await load(true);
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not ignore workspace', 'alert');
    } finally {
      busyWorkspaceKey = null;
    }
  }

  async function restoreWorkspace(ws: FleetWorkspace) {
    const key = wsKey(ws);
    busyWorkspaceKey = key;
    try {
      await projtrack.ignoreWorkspace(app.settings, {
        ...workspaceTarget(ws),
        ignored: false,
      });
      app.showToast(`Restored ${ws.label || ws.workspace_id}`);
      await load(true);
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not restore workspace', 'alert');
    } finally {
      busyWorkspaceKey = null;
    }
  }

  function openNewProjectSheet(ws: FleetWorkspace) {
    newProjTarget = ws;
    newProjName = ws.label || ws.workspace_id;
    const hasRepo = (ws.panes ?? []).some((p) => p.git_probe_state === 'ok' || !!p.git_remote_norm);
    newProjKind = hasRepo ? 'repo' : 'personal';
  }

  async function submitNewProject() {
    const ws = newProjTarget;
    const name = newProjName.trim();
    if (!ws || !name || newProjSaving) return;
    newProjSaving = true;
    try {
      const res = await projtrack.createProjectFromWorkspace(app.settings, {
        ...workspaceTarget(ws),
        name,
        project_kind: newProjKind,
        preferred_machine: newProjKind === 'personal' ? 'mini' : ws.machine,
        add_alias: true,
      });
      newProjTarget = null;
      app.showToast(`Created ${res?.project?.name || name} & linked workspace`);
      await load(true);
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not create project', 'alert');
    } finally {
      newProjSaving = false;
    }
  }

  async function toggleShowIgnored() {
    showIgnored = !showIgnored;
    await load(true);
  }

  onMount(() => {
    void load();
    const timer = setInterval(() => {
      if (app.visible) void load(true);
    }, app.intervals.projects);
    return () => {
      fleetDestroyed = true;
      clearInterval(timer);
    };
  });

  let wasVisible = true;
  $effect(() => {
    const now = app.visible;
    if (now && !wasVisible) void load(true);
    wasVisible = now;
  });

  let lastLoopSyncRev = app.loopsSyncRevision;
  $effect(() => {
    const rev = app.loopsSyncRevision;
    if (rev !== lastLoopSyncRev) {
      lastLoopSyncRev = rev;
      if (app.visible && !app.fleetLegacyFallback) void load(true);
    }
  });

  // Reload cleanly when hub URL/token switches on standalone Fleet mounts (Audit P1.1).
  let mountedConnGen = app.connectionGeneration;
  $effect(() => {
    const nextGen = app.connectionGeneration;
    if (nextGen !== mountedConnGen) {
      mountedConnGen = nextGen;
      fleetLoadSeq += 1;
      error = null;
      loading = true;
      void load();
    }
  });
</script>

<Header
  title="Fleet"
  onAdd={() => (createTabOpen = true)}
  onGear={() => (app.settingsOpen = true)}
>
  {#snippet subtitle()}
    <p class="t-meta summary-line" class:refreshing>
      {#if loading && !fleet}
        Loading fleet
      {:else}
        {#if totals.blocked > 0}
          <span class="alert-txt">{totals.blocked} needs you</span>
          <span class="sep"> · </span>
        {/if}
        <span>{totals.working > 0 ? `${totals.working} working` : 'Nothing working'}</span>
        {#if totals.queued > 0}
          <span class="sep"> · </span>
          <span>{totals.queued} queued</span>
        {/if}
        {#if (totals.open_loops ?? 0) > 0}
          <span class="sep"> · </span>
          <span class="loops-txt">
            {totals.open_loops} open {totals.open_loops === 1 ? 'loop' : 'loops'}
          </span>
        {/if}
        {#if (totals.cached_offline_blocked ?? 0) > 0}
          <span class="sep"> · </span>
          <span class="muted-txt">{totals.cached_offline_blocked} offline alert</span>
        {/if}
      {/if}
    </p>
  {/snippet}
</Header>

<div class="scroll">
  {#if error}
    <ErrorBanner text={error} onRetry={() => void load()} />
  {/if}

  <div class="search-wrap">
    <span class="search-icon"><Icon name="search" size={16} /></span>
    <input
      class="search-input"
      type="search"
      placeholder="Search projects, tabs, branches, hosts…"
      bind:value={query}
      autocapitalize="off"
      autocomplete="off"
      spellcheck="false"
    />
    {#if query}
      <button
        class="clear-btn"
        type="button"
        aria-label="Clear search"
        onclick={() => (query = '')}
      >
        <Icon name="close" size={16} />
      </button>
    {/if}
  </div>

  <div class="filter">
    <SegmentedFilter
      options={[
        { value: 'live', label: 'Live' },
        { value: 'active', label: 'Active' },
        { value: 'all', label: 'All' },
        {
          value: 'unsorted',
          label:
            (fleet?.unsorted_workspaces?.length ?? 0) > 0
              ? `Unsorted (${fleet?.unsorted_workspaces?.length})`
              : 'Unsorted',
        },
      ]}
      value={filter}
      onChange={(v) => (filter = v as FleetFilter)}
    />
  </div>

  {#if fleetMachines.length > 0}
    <div class="chips" role="group" aria-label="Filter by host">
      <button
        type="button"
        class="pill"
        class:active={hostFilter === 'all'}
        onclick={() => (hostFilter = 'all')}
      >
        All hosts
      </button>
      {#each fleetMachines as m (m.machine)}
        <button
          type="button"
          class="pill"
          class:active={hostFilter === m.machine}
          class:offline-pill={!m.reachable}
          onclick={() => (hostFilter = hostFilter === m.machine ? 'all' : m.machine)}
        >
          <span class="host-dot" class:on={m.reachable} aria-hidden="true"></span>
          <span>{hostName(m.machine)}</span>
          {#if !m.reachable}
            <span class="offline-meta">{offlineSinceLabel(m)}</span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}

  <div class="chips" role="group" aria-label="Filter by provider">
    {#each PROVIDER_PILLS as pill (pill.key)}
      <button
        type="button"
        class="pill prov"
        class:active={providerFilter === pill.key}
        onclick={() => (providerFilter = providerFilter === pill.key ? 'all' : pill.key)}
      >
        {pill.label}
      </button>
    {/each}
  </div>

  <div class="body" class:dim={!!error && !!fleet}>
    {#if loading && !fleet}
      <Skeleton shape="card" />
      <Skeleton shape="card" />
      <Skeleton shape="card" />
    {:else if filter === 'unsorted'}
      {#if unsortedList.length === 0}
        <EmptyState
          text={normalizedQuery
            ? `No unsorted workspaces match "${query.trim()}".`
            : 'All workspaces are sorted into projects.'}
        />
      {:else}
        <div class="unsorted-list">
          {#each unsortedList as ws (wsKey(ws))}
            {@render unsortedCard(ws, false)}
          {/each}
        </div>
      {/if}

      <div class="ignored-bar">
        <button type="button" class="text-btn" onclick={() => void toggleShowIgnored()}>
          {showIgnored ? 'Hide ignored workspaces' : 'Show ignored workspaces'}
        </button>
      </div>

      {#if showIgnored && ignoredList.length > 0}
        <SectionLabel text="Ignored workspaces ({ignoredList.length})" />
        <div class="unsorted-list">
          {#each ignoredList as ws (wsKey(ws))}
            {@render unsortedCard(ws, true)}
          {/each}
        </div>
      {:else if showIgnored}
        <p class="t-meta center-note">No ignored workspaces.</p>
      {/if}
    {:else}
      {#if attentionProjects.length > 0}
        <SectionLabel text="Needs attention ({attentionProjects.length})" />
        {#each attentionProjects as p (p.id)}
          {@render projectCard(p)}
        {/each}
      {/if}

      {#if otherProjects.length > 0}
        {#if attentionProjects.length > 0}
          <SectionLabel text="Projects" />
        {/if}
        {#each otherProjects as p (p.id)}
          {@render projectCard(p)}
        {/each}
      {/if}

      {#if projects.length === 0 && (filter !== 'live' || unsortedList.length === 0)}
        <EmptyState
          text={normalizedQuery
            ? `No projects match "${query.trim()}".`
            : filter === 'live'
              ? 'No live workspaces or queued jobs right now. Switch to Active or All to browse projects.'
              : `No ${filter} projects found.`}
        />
      {/if}

      {#if filter === 'live' && unsortedList.length > 0}
        <section class="unsorted-section" aria-label="Unsorted Workspaces">
          <button
            type="button"
            class="unsorted-toggle"
            aria-expanded={unsortedOpen}
            onclick={() => (unsortedOpen = !unsortedOpen)}
          >
            <span class="caret" class:open={unsortedOpen}><Icon name="forward" size={16} /></span>
            <span class="t-label">Unsorted Workspaces ({unsortedList.length})</span>
          </button>

          {#if unsortedOpen}
            <div class="unsorted-list">
              {#each unsortedList as ws (wsKey(ws))}
                {@render unsortedCard(ws, false)}
              {/each}
            </div>
          {/if}
        </section>
      {/if}
    {/if}
  </div>
</div>

{#snippet projectCard(p: FleetProject)}
  {@const stats = projectLiveStats(p, fleetMachines)}
  {@const loopStats = projectOpenLoopStats(p, app.loopsKnown ? app.openLoops : undefined)}
  {@const hosts = projectHosts(p)}
  {@const routing = projectRoutingBadge(p, fleetMachines, app.machines)}
  {@const matchedPanes = filteredProjectPanes(p, hostFilter, providerFilter, fleetMachines)}
  {@const agentPanes = matchedPanes.filter((x) => !isShellPane(x))}
  {@const shellPanes = matchedPanes.filter((x) => isShellPane(x))}
  {@const showShellsInline =
    providerFilter === 'shell' ||
    agentPanes.length === 0 ||
    !!shellsExpandedByProject[p.id]}

  <article
    class="card"
    class:selected={selectedProjectId === p.id}
    class:attention={stats.blocked > 0 || loopStats.p0Count > 0}
    class:offline-card={stats.allOffline}
    class:dead={p.status === 'dead'}
    data-testid="fleet-project-card"
    data-project-id={p.id}
    data-offline={stats.allOffline ? 'true' : 'false'}
  >
    <button type="button" class="card-head" onclick={() => onOpenProject(p.id)}>
      <div class="head-top">
        <StatusDot domain="project" value={p.status} size={9} pulse={false} />
        <span class="t-heading p-name">{p.name}</span>
        {#if stats.working > 0}
          <RunSpinner size={12} title="{stats.working} working" />
        {/if}
        {#if stats.blocked > 0}
          <StatusDot domain="live" value="blocked" size={11} />
        {/if}
        <span class="chev"><Icon name="forward" size={16} /></span>
      </div>

      <div class="head-meta">
        <span class="t-meta counts-txt">{hostCountsText(p)}</span>
        {#if routing}
          <span class="routing-chip">{routing}</span>
        {/if}
      </div>

      {#if hosts.length > 0}
        <div class="host-row">
          {#each hosts as h (h)}
            {@const off = isMachineOffline(h, fleetMachines, app.machines)}
            <span class="host-chip" class:off>
              <span class="host-dot" class:on={!off} aria-hidden="true"></span>
              {hostName(h)}
              {#if off}· offline{/if}
            </span>
          {/each}
        </div>
      {/if}
    </button>

    {#if loopStats.openCount > 0 || loopStats.uncertainCount > 0}
      <div class="loop-pill-row">
        <button
          type="button"
          class="loop-pill"
          class:urgent={loopStats.p0Count > 0 || loopStats.uncertainCount > 0}
          data-testid="fleet-project-loops-pill"
          data-project-id={p.id}
          onclick={() => jumpToProjectInbox(p.id)}
        >
          <span class="loop-pill-icon"><Icon name="inbox" size={13} /></span>
          <span class="loop-pill-count">
            {#if loopStats.openCount > 0}
              {loopStats.openCount} open {loopStats.openCount === 1 ? 'loop' : 'loops'}
            {:else}
              Uncertain loop
            {/if}
          </span>
          {#if loopStats.p0Count > 0}
            <span class="loop-pill-p0">{loopStats.p0Count} P0</span>
          {/if}
          {#if loopStats.uncertainCount > 0}
            <span class="loop-pill-uncertain">Reconcile</span>
          {/if}
          {#if loopStats.topLoops[0]?.headline}
            <span class="loop-pill-top">{loopStats.topLoops[0].headline}</span>
          {/if}
          <span class="loop-pill-chev"><Icon name="forward" size={13} /></span>
        </button>
      </div>
    {/if}

    {#if agentPanes.length > 0 || (shellPanes.length > 0 && showShellsInline)}
      <div class="pane-list">
        {#each agentPanes as pane (pane.bridge_pane_id || pane.terminal_id || pane.pane_id)}
          {@render paneRow(pane)}
        {/each}
        {#if showShellsInline}
          {#each shellPanes as pane (pane.bridge_pane_id || pane.terminal_id || pane.pane_id)}
            {@render paneRow(pane)}
          {/each}
        {/if}
      </div>
    {/if}

    {#if shellPanes.length > 0 && agentPanes.length > 0 && providerFilter !== 'shell'}
      <button
        type="button"
        class="shells-toggle"
        aria-expanded={!!shellsExpandedByProject[p.id]}
        onclick={() =>
          (shellsExpandedByProject = {
            ...shellsExpandedByProject,
            [p.id]: !shellsExpandedByProject[p.id],
          })}
      >
        <span class="t-meta">
          {shellsExpandedByProject[p.id]
            ? 'Hide shells'
            : `Shells (${shellPanes.length})`}
        </span>
      </button>
    {/if}
  </article>
{/snippet}

{#snippet paneRow(pane: FleetPane)}
  {@const off = isPaneOffline(pane, fleetMachines, app.machines)}
  {@const prov = paneProviderLabel(pane)}
  {@const provKey = paneProviderKey(pane)}
  <button
    type="button"
    class="pane-row"
    class:selected={selectedPaneId === pane.bridge_pane_id}
    class:offline-pane={off}
    data-testid="fleet-pane-row"
    data-offline={off ? 'true' : 'false'}
    onclick={() => onOpenPane(pane)}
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
    <span class="pane-mid">
      <span class="pane-title-line">
        <span class="t-body pane-title">{paneDisplayTitle(pane)}</span>
      </span>
      <span class="pane-badges">
        <span class="badge host" class:off>{hostName(pane.machine)}</span>
        {#if prov}
          <span class="badge" class:agy={provKey === 'agy'} class:shell={provKey === 'shell'}>
            {prov}
          </span>
        {/if}
        {#if pane.git_branch}
          <span class="badge branch mono">{pane.git_branch}</span>
        {/if}
        {#if off}
          <span class="badge offline-badge">Offline</span>
        {:else if pane.agent_status === 'blocked'}
          <span class="badge alert-badge">Needs you</span>
        {/if}
      </span>
    </span>
    <span class="chev"><Icon name="forward" size={16} /></span>
  </button>
{/snippet}

{#snippet unsortedCard(ws: FleetWorkspace, isIgnored: boolean)}
  {@const off =
    ws.state === 'offline' || isMachineOffline(ws.machine, fleetMachines, app.machines)}
  {@const busy = busyWorkspaceKey === wsKey(ws)}
  {@const sug = suggestedInfo(ws)}

  <article
    class="unsorted-card"
    class:offline-card={off}
    data-testid="unsorted-workspace-card"
    data-workspace-id={ws.workspace_id}
  >
    <div class="u-head">
      <div class="u-title-row">
        <span class="t-heading u-name">{ws.label || ws.workspace_id}</span>
        <span class="badge host" class:off>{hostName(ws.machine)}</span>
        {#if off}
          <span class="badge offline-badge">Offline</span>
        {/if}
      </div>
      <p class="t-meta u-meta">
        {ws.pane_count} {ws.pane_count === 1 ? 'pane' : 'panes'} ·
        <span class="mono">{ws.workspace_id}</span>
      </p>
      {#if !isIgnored && sug.projectId != null && sug.projectName}
        <p class="t-meta suggestion">
          Suggested: <strong>{sug.projectName}</strong>
          {#if sug.reason} · {sug.reason}{/if}
        </p>
      {/if}
    </div>

    {#if ws.panes?.length > 0}
      <div class="pane-list">
        {#each ws.panes as pane (pane.bridge_pane_id || pane.terminal_id || pane.pane_id)}
          {@render paneRow(pane)}
        {/each}
      </div>
    {/if}

    <div class="u-actions">
      {#if isIgnored}
        <button
          type="button"
          class="act-btn primary"
          disabled={busy}
          onclick={() => void restoreWorkspace(ws)}
        >
          Restore
        </button>
      {:else}
        {#if sug.projectId != null && sug.projectName}
          <button
            type="button"
            class="act-btn primary"
            disabled={busy}
            onclick={() => void linkWorkspaceToProject(ws, sug.projectId!, sug.projectName)}
          >
            Link to {sug.projectName}
          </button>
          <button
            type="button"
            class="act-btn"
            disabled={busy}
            onclick={() => {
              linkSearch = '';
              linkTarget = ws;
            }}
          >
            Choose…
          </button>
        {:else}
          <button
            type="button"
            class="act-btn primary"
            disabled={busy}
            onclick={() => {
              linkSearch = '';
              linkTarget = ws;
            }}
          >
            Link to Project
          </button>
        {/if}
        <button
          type="button"
          class="act-btn"
          disabled={busy}
          onclick={() => openNewProjectSheet(ws)}
        >
          New Project
        </button>
        <button
          type="button"
          class="act-btn muted"
          disabled={busy}
          onclick={() => void ignoreWorkspace(ws)}
        >
          Ignore
        </button>
      {/if}
    </div>
  </article>
{/snippet}

<!-- Link to Project Picker Sheet -->
<Sheet open={linkTarget !== null} onClose={() => (linkTarget = null)}>
  <div class="sheet-body">
    <div class="sheet-head">
      <h2 class="t-heading">Link "{linkTarget?.label || linkTarget?.workspace_id}"</h2>
      <button type="button" class="cancel" onclick={() => (linkTarget = null)}>Cancel</button>
    </div>
    <p class="t-meta sheet-note">
      Moves this workspace and its {linkTarget?.pane_count ?? 0}
      {(linkTarget?.pane_count ?? 0) === 1 ? 'pane' : 'panes'} into the selected project.
    </p>
    <input
      class="text-in"
      type="search"
      placeholder="Filter projects…"
      bind:value={linkSearch}
    />
    <div class="pick-list">
      {#each linkableProjects as proj (proj.id)}
        <button
          type="button"
          class="pick-opt"
          onclick={() => linkTarget && void linkWorkspaceToProject(linkTarget, proj.id, proj.name)}
        >
          <StatusDot domain="project" value={proj.status} size={8} pulse={false} />
          <span class="t-body pick-name">{proj.name}</span>
          <span class="t-meta">{statusSpec('project', proj.status).label}</span>
        </button>
      {:else}
        <p class="t-meta center-note">No matching projects.</p>
      {/each}
    </div>
  </div>
</Sheet>

<!-- New Project from Unsorted Workspace Sheet -->
<Sheet open={newProjTarget !== null} onClose={() => (newProjTarget = null)}>
  <div class="sheet-body">
    <div class="sheet-head">
      <h2 class="t-heading">New Project</h2>
      <button type="button" class="cancel" onclick={() => (newProjTarget = null)}>Cancel</button>
    </div>
    <div class="field">
      <label class="t-label" for="new-project-name">Project name</label>
      <input
        id="new-project-name"
        class="text-in"
        type="text"
        bind:value={newProjName}
        placeholder="e.g. Home Lab Sensors"
      />
    </div>
    <div class="field">
      <span class="t-label">Kind</span>
      <SegmentedFilter
        options={[
          { value: 'personal', label: 'Personal (Mac mini)' },
          { value: 'repo', label: 'Repo' },
        ]}
        value={newProjKind}
        onChange={(v) => (newProjKind = v as ProjectKind)}
      />
    </div>
    <button
      type="button"
      class="create-btn"
      disabled={!newProjName.trim() || newProjSaving}
      onclick={() => void submitNewProject()}
    >
      {newProjSaving ? 'Creating…' : 'Create & Link Workspace'}
    </button>
  </div>
</Sheet>

<NewTabSheet
  open={createTabOpen}
  onClose={() => (createTabOpen = false)}
  onCreated={(paneId) => onOpenSession(paneId)}
/>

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
  .loops-txt {
    color: var(--accent);
    font-weight: 600;
  }
  .muted-txt {
    color: var(--t-tertiary);
  }
  .search-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-chip);
    padding: 0 12px;
    min-height: 40px;
    margin: 4px 0 8px;
  }
  .search-wrap:focus-within {
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }
  .search-icon {
    color: var(--t-tertiary);
    display: flex;
  }
  .search-input {
    flex: 1;
    min-width: 0;
    font-size: 14px;
    color: var(--t-primary);
    padding: 6px 0;
  }
  .search-input::placeholder {
    color: var(--t-tertiary);
  }
  .clear-btn {
    color: var(--t-tertiary);
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    margin-right: -4px;
  }
  .filter {
    padding: 2px 0 8px;
  }
  .chips {
    display: flex;
    align-items: center;
    gap: 6px;
    overflow-x: auto;
    padding: 2px 0 6px;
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
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .pill.active {
    background: color-mix(in srgb, var(--accent) 18%, var(--surface));
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--t-primary);
  }
  .pill.offline-pill {
    opacity: 0.72;
  }
  .offline-meta {
    font-weight: 400;
    color: var(--t-tertiary);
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
  .body {
    padding-top: 6px;
    transition: opacity var(--d-base) var(--ease-out);
  }
  .body.dim {
    opacity: 0.6;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
    margin-bottom: 12px;
    overflow: hidden;
    transition:
      border-color var(--d-base) var(--ease-out),
      opacity var(--d-base) var(--ease-out);
  }
  .card.selected {
    border-color: color-mix(in srgb, var(--accent) 60%, transparent);
  }
  .card.attention {
    border-color: color-mix(in srgb, var(--c-alert) 45%, var(--hairline));
  }
  .card.offline-card,
  .unsorted-card.offline-card {
    opacity: 0.68;
  }
  .card.dead {
    opacity: 0.52;
  }
  .card-head {
    width: 100%;
    text-align: left;
    padding: 12px 14px 10px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .card-head:active {
    background: var(--surface-2);
  }
  .head-top {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .p-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .head-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .routing-chip {
    font-size: 11px;
    line-height: 15px;
    padding: 1px 7px;
    border-radius: var(--r-chip);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
  }
  .host-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 2px;
  }
  .host-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    line-height: 15px;
    color: var(--t-secondary);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    border-radius: var(--r-chip);
    padding: 1px 7px;
  }
  .host-chip.off {
    color: var(--t-tertiary);
    opacity: 0.8;
  }
  .loop-pill-row {
    padding: 0 14px 10px;
  }
  .loop-pill {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 32px;
    padding: 4px 10px;
    border-radius: var(--r-chip);
    background: color-mix(in srgb, var(--accent) 12%, var(--surface-2));
    border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
    color: var(--t-primary);
    font-size: 12px;
    font-weight: 600;
    text-align: left;
  }
  .loop-pill.urgent {
    background: color-mix(in srgb, var(--c-alert) 12%, var(--surface-2));
    border-color: color-mix(in srgb, var(--c-alert) 42%, transparent);
  }
  .loop-pill:active {
    opacity: 0.85;
  }
  .loop-pill-icon {
    display: flex;
    color: var(--accent);
    flex: none;
  }
  .loop-pill.urgent .loop-pill-icon {
    color: var(--c-alert);
  }
  .loop-pill-count {
    flex: none;
  }
  .loop-pill-p0 {
    flex: none;
    font-size: 10.5px;
    line-height: 15px;
    padding: 0 5px;
    border-radius: 5px;
    background: var(--c-alert);
    color: #fff;
    font-weight: 700;
  }
  .loop-pill-uncertain {
    flex: none;
    font-size: 10.5px;
    line-height: 15px;
    padding: 0 5px;
    border-radius: 5px;
    background: color-mix(in srgb, var(--c-wait) 22%, transparent);
    border: 1px solid color-mix(in srgb, var(--c-wait) 45%, transparent);
    color: var(--c-wait);
    font-weight: 700;
  }
  .loop-pill-top {
    flex: 1;
    min-width: 0;
    font-weight: 400;
    color: var(--t-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .loop-pill-chev {
    flex: none;
    display: flex;
    color: var(--t-tertiary);
    margin-left: auto;
  }
  .pane-list {
    border-top: 1px solid var(--hairline);
  }
  .pane-row {
    width: 100%;
    text-align: left;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 52px;
    padding: 9px 14px;
    border-bottom: 1px solid var(--hairline);
  }
  .pane-row:last-child {
    border-bottom: none;
  }
  .pane-row:active {
    background: var(--surface-2);
  }
  .pane-row.selected {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }
  .pane-row.offline-pane {
    opacity: 0.72;
  }
  .glyph {
    flex: none;
    display: grid;
    place-items: center;
    width: 12px;
  }
  .pane-mid {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .pane-title-line {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .pane-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pane-badges {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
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
  .badge.host.off {
    color: var(--t-tertiary);
  }
  .badge.agy {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 40%, transparent);
  }
  .badge.shell {
    color: var(--t-tertiary);
  }
  .badge.branch {
    font-size: 10.5px;
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
  .shells-toggle {
    width: 100%;
    text-align: left;
    padding: 8px 14px;
    border-top: 1px solid var(--hairline);
    color: var(--t-secondary);
  }
  .chev {
    flex: none;
    color: var(--t-tertiary);
  }

  /* Unsorted Workspaces */
  .unsorted-section {
    margin-top: 16px;
  }
  .unsorted-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-height: 36px;
    padding: 4px 0 8px;
    text-align: left;
  }
  .caret {
    display: flex;
    color: var(--t-tertiary);
    transition: transform var(--d-fast) var(--ease-out);
  }
  .caret.open {
    transform: rotate(90deg);
  }
  .unsorted-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .unsorted-card {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
    overflow: hidden;
  }
  .u-head {
    padding: 12px 14px 10px;
  }
  .u-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .u-name {
    min-width: 0;
  }
  .u-meta {
    margin: 3px 0 0;
  }
  .suggestion {
    margin: 5px 0 0;
    color: var(--accent);
  }
  .u-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 14px 12px;
    border-top: 1px solid var(--hairline);
  }
  .act-btn {
    min-height: 34px;
    padding: 0 11px;
    border-radius: var(--r-button);
    background: var(--surface-2);
    border: 1px solid var(--hairline);
    color: var(--t-primary);
    font-size: 13px;
    font-weight: 600;
  }
  .act-btn.primary {
    background: color-mix(in srgb, var(--accent) 20%, var(--surface-2));
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--t-primary);
  }
  .act-btn.muted {
    color: var(--t-secondary);
  }
  .act-btn:disabled {
    opacity: 0.45;
  }
  .ignored-bar {
    display: flex;
    justify-content: center;
    padding: 12px 0;
  }
  .text-btn {
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
    min-height: 36px;
    padding: 0 10px;
  }
  .center-note {
    text-align: center;
    padding: 8px 0;
  }

  /* Sheets */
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
  }
  .sheet-head h2 {
    margin: 0;
  }
  .sheet-note {
    margin: 0;
  }
  .cancel {
    color: var(--t-secondary);
    font-size: 14px;
    min-height: 36px;
    padding: 0 4px;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .text-in {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-button);
    padding: 10px 12px;
    font-size: 15px;
    color: var(--t-primary);
  }
  .pick-list {
    max-height: 280px;
    overflow-y: auto;
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
  }
  .pick-opt {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 46px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--hairline);
    text-align: left;
  }
  .pick-opt:last-child {
    border-bottom: none;
  }
  .pick-opt:active {
    background: var(--surface-2);
  }
  .pick-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .create-btn {
    min-height: 46px;
    border-radius: var(--r-button);
    background: var(--accent);
    color: #fff;
    font-weight: 600;
    font-size: 15px;
  }
  .create-btn:disabled {
    opacity: 0.45;
  }
</style>

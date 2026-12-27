<script lang="ts">
  /**
   * Every Herdr pane the bridge is serving — agents (AGY, Claude, Codex) and
   * plain shells across all reachable machines — searchable, filterable,
   * groupable by workspace, and openable directly without a projtrack task.
   */
  import Header from '../components/Header.svelte';
  import FleetRootSwitch from '../components/FleetRootSwitch.svelte';
  import StatusDot from '../components/StatusDot.svelte';
  import Icon from '../components/Icon.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import ErrorBanner from '../components/ErrorBanner.svelte';
  import SectionLabel from '../components/SectionLabel.svelte';
  import SegmentedFilter from '../components/SegmentedFilter.svelte';
  import Sheet from '../components/Sheet.svelte';
  import { app, type FleetRoot } from '../lib/store.svelte';
  import { ApiError, bridge } from '../lib/api';
  import { statusSpec } from '../lib/format';
  import { LOCAL, isRemote, machineLabel as labelFor } from '../lib/pane-id';
  import {
    advertisesMultiMachineTabs,
    defaultCreateMachine,
    isInboxWorkspace,
    isMultiMachineExplicitlyDisabled,
    orderedMachinesForPicker,
    validateCreatedPane,
    validateWorkspacesResponse,
  } from '../lib/workspace-picker';
  import type { CreatePaneKind, Pane, Workspace } from '../lib/types';

  let {
    onOpenSession,
    onBack,
    onSelectRoot,
    selectedPaneId,
  }: {
    onOpenSession: (paneId: string) => void;
    onBack?: () => void;
    onSelectRoot?: (root: FleetRoot) => void;
    selectedPaneId?: string;
  } = $props();

  type Mode = 'workspaces' | 'active' | 'all';
  let mode = $state<Mode>('workspaces');
  let query = $state('');
  let machineFilter = $state<string>('all');
  let providerFilter = $state<string>('all');
  /** Workspace group keys (`machine::workspace_id`) the user explicitly toggled. */
  let toggledGroups = $state<Record<string, boolean>>({});

  // New-session sheet state.
  let createOpen = $state(false);
  let workspaces = $state<Workspace[]>([]);
  let loadingWorkspaces = $state(false);
  let workspaceError = $state<string | null>(null);
  let selectedMachine = $state<string>(LOCAL);
  let selectedWorkspace = $state('');
  let workspacesConfirmedMultiMachine = $state(false);
  let newKind = $state<CreatePaneKind>('agy');
  let newLabel = $state('');
  let creating = $state(false);
  /** Monotonic token so slow out-of-order workspace replies are always discarded. */
  let workspaceLoadSeq = 0;
  /** Capability snapshots tracked while the sheet is open to detect live downgrades. */
  let prevMultiMachineEnabled = false;
  let prevMachinesAdvertised = false;
  let prevMultiMachineDisabled = false;

  const RANK: Record<string, number> = { blocked: 0, working: 1, done: 2, idle: 3, unknown: 4 };

  function machineLabel(m: string): string {
    return labelFor(m, app.machines);
  }

  function providerKey(p: Pane): string {
    if (p.provider) return p.provider.toLowerCase();
    if (p.has_agent === false) return 'shell';
    return 'unknown';
  }

  function providerLabel(p: Pane): string {
    const k = providerKey(p);
    if (k === 'agy') return 'AGY';
    if (k === 'claude') return 'Claude';
    if (k === 'codex') return 'Codex';
    if (k === 'shell') return 'Shell';
    return '';
  }

  function workspaceName(p: Pane): string {
    if (p.workspace_label) return p.workspace_label;
    if (p.label?.includes(' · ')) return p.label.split(' · ')[0];
    return p.label || p.workspace_id;
  }

  function paneTitle(p: Pane, grouped = false): string {
    if (grouped) {
      if (p.tab_label) return p.tab_label;
      if (p.label?.includes(' · ')) return p.label.split(' · ').slice(1).join(' · ');
    }
    return p.label || p.pane_id;
  }

  function project(p: Pane): string {
    const parts = (p.cwd ?? '').split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  const machines = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const p of app.panes) {
      counts.set(p.machine, (counts.get(p.machine) ?? 0) + 1);
    }
    const ordered = [...counts.entries()].sort((a, b) =>
      a[0] === 'local' ? -1 : b[0] === 'local' ? 1 : a[0].localeCompare(b[0])
    );
    return ordered.map(([name, count]) => ({ name, count }));
  });

  const providers = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const p of app.panes) {
      if (machineFilter !== 'all' && p.machine !== machineFilter) continue;
      const k = providerKey(p);
      if (k !== 'unknown') counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const order = ['agy', 'claude', 'codex', 'shell'];
    return order
      .filter((k) => (counts.get(k) ?? 0) > 0)
      .map((k) => ({
        key: k,
        label: k === 'agy' ? 'AGY' : k === 'claude' ? 'Claude' : k === 'codex' ? 'Codex' : 'Shell',
        count: counts.get(k) ?? 0,
      }));
  });

  const activeCount = $derived(
    app.panes.filter((p) => p.agent_status === 'working' || p.agent_status === 'blocked').length
  );
  const needsYou = $derived(app.panes.filter((p) => p.agent_status === 'blocked').length);

  const normalizedQuery = $derived(query.trim().toLowerCase());

  const filtered = $derived.by(() => {
    const q = normalizedQuery;
    return [...app.panes]
      .filter((p) => {
        if (machineFilter !== 'all' && p.machine !== machineFilter) return false;
        if (providerFilter !== 'all' && providerKey(p) !== providerFilter) return false;
        // Searching searches across every pane so you never miss an idle pane while on Active.
        if (!q && mode === 'active') {
          if (p.agent_status !== 'working' && p.agent_status !== 'blocked') return false;
        }
        if (q) {
          const hay = [
            p.label,
            p.workspace_label,
            p.tab_label,
            p.pane_id,
            p.machine,
            p.cwd,
            providerLabel(p),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          (RANK[a.agent_status] ?? 9) - (RANK[b.agent_status] ?? 9) ||
          a.pane_id.localeCompare(b.pane_id)
      );
  });

  interface WorkspaceGroup {
    key: string;
    machine: string;
    workspaceId: string;
    name: string;
    panes: Pane[];
    bestRank: number;
    blocked: number;
    working: number;
  }

  const groups = $derived.by<WorkspaceGroup[]>(() => {
    const map = new Map<string, WorkspaceGroup>();
    for (const p of filtered) {
      const key = `${p.machine}::${p.workspace_id}`;
      let g = map.get(key);
      if (!g) {
        g = {
          key,
          machine: p.machine,
          workspaceId: p.workspace_id,
          name: workspaceName(p),
          panes: [],
          bestRank: 9,
          blocked: 0,
          working: 0,
        };
        map.set(key, g);
      }
      g.panes.push(p);
      g.bestRank = Math.min(g.bestRank, RANK[p.agent_status] ?? 9);
      if (p.agent_status === 'blocked') g.blocked += 1;
      else if (p.agent_status === 'working') g.working += 1;
    }
    return [...map.values()].sort(
      (a, b) =>
        a.bestRank - b.bestRank ||
        (a.machine === 'local' ? -1 : b.machine === 'local' ? 1 : a.machine.localeCompare(b.machine)) ||
        a.name.localeCompare(b.name)
    );
  });

  function isGroupOpen(g: WorkspaceGroup, idx: number): boolean {
    if (normalizedQuery) return true;
    if (g.key in toggledGroups) return toggledGroups[g.key];
    return g.blocked > 0 || g.working > 0 || idx < 2;
  }

  function toggleGroup(g: WorkspaceGroup, currentlyOpen: boolean) {
    toggledGroups = { ...toggledGroups, [g.key]: !currentlyOpen };
  }

  const pickerMachines = $derived(orderedMachinesForPicker(app.machines));
  const machinesAdvertised = $derived(advertisesMultiMachineTabs(app.machines, app.machinesMeta));
  const multiMachineDisabled = $derived(isMultiMachineExplicitlyDisabled(app.machinesMeta));
  const multiMachineEnabled = $derived(
    pickerMachines.length > 1 &&
      !multiMachineDisabled &&
      (machinesAdvertised || workspacesConfirmedMultiMachine)
  );
  const selectedMachineInfo = $derived(
    pickerMachines.find((m) => m.name === selectedMachine)
  );
  const selectedMachineMissing = $derived(
    pickerMachines.length > 0 ? !selectedMachineInfo : selectedMachine !== LOCAL
  );
  const selectedMachineOffline = $derived(selectedMachineInfo?.reachable === false);
  const remoteTargetDisallowed = $derived(selectedMachine !== LOCAL && !multiMachineEnabled);
  const canRetrySelectedMachine = $derived(
    !selectedMachineOffline && !selectedMachineMissing && !remoteTargetDisallowed
  );
  const selectedWorkspaceEntry = $derived(
    workspaces.find(
      (w) => w.workspace_id === selectedWorkspace && w.machine === selectedMachine
    )
  );
  const canCreate = $derived(
    Boolean(selectedWorkspaceEntry) &&
      !loadingWorkspaces &&
      !workspaceError &&
      !selectedMachineOffline &&
      !selectedMachineMissing &&
      !remoteTargetDisallowed &&
      !creating
  );

  function invalidateSelection(reason: string, resetConfirmed = false) {
    workspaceLoadSeq += 1;
    loadingWorkspaces = false;
    workspaces = [];
    selectedWorkspace = '';
    if (resetConfirmed) workspacesConfirmedMultiMachine = false;
    workspaceError = reason;
  }

  // While the creation sheet is open, live `/machines` polls can shrink the
  // machine list, take a host offline, or revoke multi-machine capability.
  // Invalidate any cached workspace selection immediately so a Create tap can
  // never omit `machine` or target a vanished host.
  $effect(() => {
    if (!createOpen) return;

    const advertisedNow = machinesAdvertised;
    const disabledNow = multiMachineDisabled;
    const missingNow = selectedMachineMissing;
    const offlineNow = selectedMachineOffline;
    const enabledNow = multiMachineEnabled;

    const capabilityDropped =
      (!prevMultiMachineDisabled && disabledNow) ||
      (prevMachinesAdvertised && !advertisedNow) ||
      (prevMultiMachineEnabled && !enabledNow) ||
      (selectedMachine !== LOCAL && disabledNow);

    if (capabilityDropped) {
      const reason = missingNow
        ? `${machineLabel(selectedMachine)} is no longer available on this bridge.`
        : selectedMachine !== LOCAL
          ? `Multi-machine tab creation is no longer available on this bridge.`
          : 'Computer availability changed — reload workspaces before creating a tab.';
      invalidateSelection(reason, true);
    } else if (missingNow) {
      invalidateSelection(`${machineLabel(selectedMachine)} is no longer available on this bridge.`);
    } else if (offlineNow) {
      invalidateSelection(
        `${machineLabel(selectedMachine)} is offline — pick another computer or wait for it to reconnect.`
      );
    }

    prevMultiMachineDisabled = disabledNow;
    prevMachinesAdvertised = advertisedNow;
    prevMultiMachineEnabled =
      pickerMachines.length > 1 &&
      !disabledNow &&
      (advertisedNow || (!capabilityDropped && workspacesConfirmedMultiMachine));
  });

  function closeCreateSheet() {
    workspaceLoadSeq += 1;
    createOpen = false;
    loadingWorkspaces = false;
  }

  async function loadWorkspacesFor(machine: string, useMachineParam: boolean) {
    const seq = ++workspaceLoadSeq;
    workspaces = [];
    selectedWorkspace = '';
    workspaceError = null;

    const info = app.machines.find((m) => m.name === machine);
    if (app.machines.length > 0 && !info) {
      loadingWorkspaces = false;
      workspaceError = `${machineLabel(machine)} is no longer available on this bridge.`;
      return;
    }
    if (info && info.reachable === false) {
      loadingWorkspaces = false;
      workspaceError = `${machineLabel(machine)} is offline — pick another computer or wait for it to reconnect.`;
      return;
    }

    loadingWorkspaces = true;
    try {
      const r = await bridge.workspaces(app.settings, useMachineParam ? machine : undefined);
      if (seq !== workspaceLoadSeq || !createOpen) return;

      const checked = validateWorkspacesResponse(
        r,
        useMachineParam ? machine : undefined,
        app.machines
      );
      if (!checked.ok) {
        workspaces = [];
        selectedWorkspace = '';
        workspaceError = checked.error;
        return;
      }

      const disabledNow = isMultiMachineExplicitlyDisabled(app.machinesMeta);
      const currentInfo = app.machines.find((m) => m.name === checked.machine);
      const hostGone =
        app.machines.length > 0 ? !currentInfo : checked.machine !== LOCAL;
      if (hostGone) {
        workspaces = [];
        selectedWorkspace = '';
        workspaceError = `${machineLabel(checked.machine)} is no longer available on this bridge.`;
        return;
      }
      if (currentInfo?.reachable === false) {
        workspaces = [];
        selectedWorkspace = '';
        workspaceError = `${machineLabel(checked.machine)} is offline — pick another computer or wait for it to reconnect.`;
        return;
      }
      if (checked.machine !== LOCAL && (disabledNow || app.machines.length <= 1)) {
        workspaces = [];
        selectedWorkspace = '';
        workspacesConfirmedMultiMachine = false;
        workspaceError = 'Multi-machine tab creation is no longer available on this bridge.';
        return;
      }

      if (checked.confirmedMultiMachine && !disabledNow) {
        workspacesConfirmedMultiMachine = true;
      }
      selectedMachine = checked.machine;
      workspaces = checked.workspaces;
      selectedWorkspace = checked.workspaces[0]?.workspace_id ?? '';
    } catch (err) {
      if (seq !== workspaceLoadSeq || !createOpen) return;

      // Only legacy single-host hubs lacking `/workspaces` (404/501) fall back
      // to inferring local workspaces from live panes. Remote hosts and outages
      // always fail closed so we never silently misroute to another computer.
      const legacyMissingRoute =
        !useMachineParam &&
        machine === LOCAL &&
        err instanceof ApiError &&
        (err.status === 404 || err.status === 501);

      if (legacyMissingRoute) {
        const seen = new Map<string, Workspace>();
        for (const p of app.panes) {
          if (p.machine !== LOCAL || seen.has(p.workspace_id)) continue;
          const ws: Workspace = {
            workspace_id: p.workspace_id,
            label: workspaceName(p),
            tab_count: 1,
            pane_count: 1,
            machine: LOCAL,
          };
          if (!isInboxWorkspace(ws)) seen.set(p.workspace_id, ws);
        }
        workspaces = [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
        selectedWorkspace = workspaces[0]?.workspace_id ?? '';
      } else {
        workspaces = [];
        selectedWorkspace = '';
        workspaceError =
          err instanceof Error && err.message
            ? err.message
            : `Could not load workspaces on ${machineLabel(machine)}.`;
      }
    } finally {
      if (seq === workspaceLoadSeq) loadingWorkspaces = false;
    }
  }

  async function openCreateSheet() {
    createOpen = true;
    newLabel = '';
    workspacesConfirmedMultiMachine = false;
    const advertised = advertisesMultiMachineTabs(app.machines, app.machinesMeta);
    const disabled = isMultiMachineExplicitlyDisabled(app.machinesMeta);
    const initialMachine = defaultCreateMachine(app.machines, advertised);
    selectedMachine = initialMachine;
    prevMultiMachineDisabled = disabled;
    prevMachinesAdvertised = advertised;
    prevMultiMachineEnabled =
      orderedMachinesForPicker(app.machines).length > 1 && !disabled && advertised;
    await loadWorkspacesFor(initialMachine, advertised);
  }

  function selectMachine(machine: string) {
    if (!multiMachineEnabled || machine === selectedMachine) return;
    selectedMachine = machine;
    void loadWorkspacesFor(machine, true);
  }

  function switchToLocalFallback() {
    selectedMachine = LOCAL;
    void loadWorkspacesFor(LOCAL, multiMachineEnabled);
  }

  async function createNewSession() {
    const chosen = selectedWorkspaceEntry;
    if (!chosen || !canCreate) return;
    const targetMachine = chosen.machine;
    const sendMachine =
      !isMultiMachineExplicitlyDisabled(app.machinesMeta) &&
      (multiMachineEnabled || workspacesConfirmedMultiMachine);
    if (targetMachine !== LOCAL && !sendMachine) {
      invalidateSelection(
        `Cannot open a tab on ${machineLabel(targetMachine)} without multi-machine bridge support.`,
        true
      );
      return;
    }
    creating = true;
    try {
      const payload: {
        workspace_id: string;
        machine?: string;
        label?: string;
        kind?: CreatePaneKind;
      } = {
        workspace_id: chosen.workspace_id,
        label: newLabel.trim() || undefined,
        kind: newKind,
      };
      if (sendMachine) {
        payload.machine = targetMachine;
      }
      const created = await bridge.createPane(app.settings, payload);
      const checked = validateCreatedPane(created, targetMachine, app.machines);
      if (!checked.ok) {
        app.showToast(checked.error, 'alert');
        return;
      }
      closeCreateSheet();
      app.showToast(`Opened ${checked.paneId}`);
      // Refresh pane list in background so header/status resolves quickly.
      bridge
        .panes(app.settings)
        .then((r) => app.setPanes(r.panes ?? []))
        .catch(() => {});
      onOpenSession(checked.paneId);
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not create tab', 'alert');
    } finally {
      creating = false;
    }
  }
</script>

<Header
  title="Sessions"
  {onBack}
  onAdd={openCreateSheet}
  onGear={onBack ? undefined : () => (app.settingsOpen = true)}
/>

{#if onSelectRoot}
  <FleetRootSwitch value="sessions" onChange={onSelectRoot} />
{/if}

<div class="scroll">
  {#if app.bridgeError}
    <ErrorBanner text={app.bridgeError} />
  {/if}

  <div class="search-wrap">
    <span class="search-icon"><Icon name="search" size={16} /></span>
    <input
      class="search-input"
      type="search"
      placeholder="Search panes, workspaces, IDs…"
      bind:value={query}
      autocapitalize="off"
      autocomplete="off"
      spellcheck="false"
    />
    {#if query}
      <button class="clear-btn" type="button" aria-label="Clear search" onclick={() => (query = '')}>
        <Icon name="close" size={16} />
      </button>
    {/if}
  </div>

  <div class="filter">
    <SegmentedFilter
      options={[
        { value: 'workspaces', label: 'Workspaces' },
        { value: 'active', label: activeCount ? `Active (${activeCount})` : 'Active' },
        { value: 'all', label: `All (${app.panes.length})` },
      ]}
      value={mode}
      onChange={(v) => (mode = v as Mode)}
    />
  </div>

  {#if machines.length > 1 || providers.length > 1}
    <div class="chips" role="group" aria-label="Filter by machine and provider">
      {#if machines.length > 1}
        <button
          type="button"
          class="pill"
          class:active={machineFilter === 'all'}
          onclick={() => (machineFilter = 'all')}
        >
          All hosts
        </button>
        {#each machines as m (m.name)}
          <button
            type="button"
            class="pill"
            class:active={machineFilter === m.name}
            onclick={() => (machineFilter = machineFilter === m.name ? 'all' : m.name)}
          >
            {machineLabel(m.name)} <span class="cnt">{m.count}</span>
          </button>
        {/each}
      {/if}
      {#if machines.length > 1 && providers.length > 1}
        <span class="sep" aria-hidden="true"></span>
      {/if}
      {#each providers as pr (pr.key)}
        <button
          type="button"
          class="pill prov"
          class:active={providerFilter === pr.key}
          onclick={() => (providerFilter = providerFilter === pr.key ? 'all' : pr.key)}
        >
          {pr.label} <span class="cnt">{pr.count}</span>
        </button>
      {/each}
    </div>
  {/if}

  {#if needsYou}
    <SectionLabel text="{needsYou} waiting on you" />
  {/if}

  {#if !app.panesKnown}
    <p class="t-meta center">Asking the pane bridge…</p>
  {:else if !filtered.length}
    <EmptyState
      text={normalizedQuery
        ? `No sessions match "${query.trim()}".`
        : mode === 'active' && app.panes.length
          ? 'Nothing is working right now. Tap Workspaces or All to browse idle panes.'
          : 'No sessions match the current filters.'}
    />
  {:else if mode === 'workspaces' && !normalizedQuery}
    <div class="groups">
      {#each groups as g, idx (g.key)}
        {@const open = isGroupOpen(g, idx)}
        <section class="group">
          <button
            type="button"
            class="group-head"
            aria-expanded={open}
            onclick={() => toggleGroup(g, open)}
          >
            <span class="caret" class:open><Icon name="forward" size={16} /></span>
            <span class="g-mid">
              <span class="t-body g-name">{g.name}</span>
              <span class="t-meta g-sub">
                {#if isRemote(g.machine)}<span class="mono">{g.machine}</span> · {/if}
                {g.panes.length} {g.panes.length === 1 ? 'pane' : 'panes'}
                {#if g.blocked} · <span class="alert-txt">{g.blocked} needs you</span>{/if}
                {#if g.working} · <span class="live-txt">{g.working} working</span>{/if}
              </span>
            </span>
            {#if g.blocked}
              <StatusDot domain="pane" value="blocked" size={9} />
            {:else if g.working}
              <StatusDot domain="pane" value="working" size={9} />
            {/if}
          </button>

          {#if open}
            <div class="group-body">
              {#each g.panes as p (p.pane_id)}
                <button
                  type="button"
                  class="row nested"
                  class:selected={selectedPaneId === p.pane_id}
                  onclick={() => onOpenSession(p.pane_id)}
                >
                  <span class="glyph">
                    <StatusDot
                      domain="pane"
                      value={providerKey(p) === 'shell' ? 'idle' : p.agent_status}
                      size={9}
                    />
                  </span>
                  <span class="mid">
                    <span class="title-line">
                      <span class="t-body title">{paneTitle(p, true)}</span>
                      {#if providerLabel(p)}
                        <span class="badge" class:shell={providerKey(p) === 'shell'} class:agy={providerKey(p) === 'agy'}>
                          {providerLabel(p)}
                        </span>
                      {/if}
                    </span>
                    <span class="t-meta sub">
                      <span class="flag">
                        {providerKey(p) === 'shell' ? 'Shell' : statusSpec('pane', p.agent_status).label}
                      </span>
                      {#if project(p)} · {project(p)}{/if}
                      · <span class="mono pane">{p.pane_id}</span>
                    </span>
                  </span>
                  <span class="chev"><Icon name="forward" size={18} /></span>
                </button>
              {/each}
            </div>
          {/if}
        </section>
      {/each}
    </div>
  {:else}
    {#each filtered as p (p.pane_id)}
      <button
        type="button"
        class="row"
        class:selected={selectedPaneId === p.pane_id}
        onclick={() => onOpenSession(p.pane_id)}
      >
        <span class="glyph">
          <StatusDot
            domain="pane"
            value={providerKey(p) === 'shell' ? 'idle' : p.agent_status}
            size={10}
          />
        </span>
        <span class="mid">
          <span class="title-line">
            <span class="t-body title">{paneTitle(p, false)}</span>
            {#if providerLabel(p)}
              <span class="badge" class:shell={providerKey(p) === 'shell'} class:agy={providerKey(p) === 'agy'}>
                {providerLabel(p)}
              </span>
            {/if}
          </span>
          <span class="t-meta sub">
            <span class="flag">
              {providerKey(p) === 'shell' ? 'Shell' : statusSpec('pane', p.agent_status).label}
            </span>
            {#if isRemote(p.machine)} · <span class="machine mono">{p.machine}</span>{/if}
            {#if project(p)} · {project(p)}{/if}
            · <span class="mono pane">{p.pane_id}</span>
          </span>
        </span>
        <span class="chev"><Icon name="forward" size={18} /></span>
      </button>
    {/each}
  {/if}
</div>

<Sheet open={createOpen} onClose={closeCreateSheet}>
  <div class="sheet-body">
    <div class="sheet-head">
      <h2 class="t-heading">New Herdr Tab</h2>
      <button type="button" class="cancel" onclick={closeCreateSheet}>Cancel</button>
    </div>

    <div class="field">
      <span class="t-label">Computer</span>
      {#if multiMachineEnabled}
        <div class="host-chips" role="radiogroup" aria-label="Target computer">
          {#each pickerMachines as m (m.name)}
            <button
              type="button"
              role="radio"
              aria-checked={selectedMachine === m.name}
              class="host-pill"
              class:active={selectedMachine === m.name}
              class:offline={!m.reachable}
              onclick={() => selectMachine(m.name)}
            >
              <span class="host-dot" class:on={m.reachable} aria-hidden="true"></span>
              <span>{machineLabel(m.name)}</span>
              {#if !m.reachable}
                <span class="offline-tag">Offline</span>
              {/if}
            </button>
          {/each}
        </div>
      {:else}
        <div class="host-locked">
          <span class="t-body host-locked-name">{machineLabel(selectedMachine)}</span>
          {#if selectedMachine !== LOCAL}
            <button type="button" class="retry-link" onclick={switchToLocalFallback}>
              Switch to {machineLabel(LOCAL)}
            </button>
          {:else if pickerMachines.length > 1}
            <span class="t-meta">Hub only opens new tabs on {machineLabel(LOCAL)}</span>
          {/if}
        </div>
      {/if}
    </div>

    <div class="field">
      <span class="t-label">Start</span>
      <div class="kind-seg">
        <SegmentedFilter
          options={[
            { value: 'agy', label: 'AGY' },
            { value: 'claude', label: 'Claude' },
            { value: 'codex', label: 'Codex' },
            { value: 'shell', label: 'Shell' },
          ]}
          value={newKind}
          onChange={(v) => (newKind = v as CreatePaneKind)}
        />
      </div>
    </div>

    <div class="field">
      <label class="t-label" for="new-tab-label">Tab label (optional)</label>
      <input
        id="new-tab-label"
        class="text-in"
        type="text"
        placeholder="e.g. Quick fix"
        bind:value={newLabel}
      />
    </div>

    <div class="field">
      <span class="t-label">Workspace ({machineLabel(selectedMachine)})</span>
      {#if loadingWorkspaces}
        <p class="t-meta">Loading workspaces on {machineLabel(selectedMachine)}…</p>
      {:else if workspaceError}
        <div class="ws-err" role="alert">
          <p class="t-meta err-text">{workspaceError}</p>
          {#if canRetrySelectedMachine}
            <button
              type="button"
              class="retry-link"
              onclick={() => void loadWorkspacesFor(selectedMachine, multiMachineEnabled)}
            >
              Retry
            </button>
          {/if}
        </div>
      {:else if !workspaces.length}
        <p class="t-meta">No eligible workspaces found on {machineLabel(selectedMachine)}.</p>
      {:else}
        <div class="ws-list">
          {#each workspaces as ws (`${ws.machine}::${ws.workspace_id}`)}
            <button
              type="button"
              class="ws-opt"
              class:selected={selectedWorkspace === ws.workspace_id && ws.machine === selectedMachine}
              onclick={() => (selectedWorkspace = ws.workspace_id)}
            >
              <span class="t-body ws-name">{ws.label}</span>
              <span class="t-meta mono">{ws.workspace_id}</span>
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <button
      type="button"
      class="create-btn"
      disabled={!canCreate}
      onclick={() => void createNewSession()}
    >
      {creating ? 'Opening…' : `Create & Open on ${machineLabel(selectedMachine)}`}
    </button>
  </div>
</Sheet>

<style>
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 4px var(--pad-screen) 20px;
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
    padding: 2px 0 6px;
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
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .pill.active {
    background: color-mix(in srgb, var(--accent) 18%, var(--surface));
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--t-primary);
  }
  .pill .cnt {
    color: var(--t-tertiary);
    font-weight: 500;
  }
  .pill.active .cnt {
    color: var(--accent);
  }
  .sep {
    flex: none;
    width: 1px;
    height: 16px;
    background: var(--hairline);
    margin: 0 2px;
  }
  .center {
    text-align: center;
    padding: 32px 0;
  }
  .groups {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 4px;
  }
  .group {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
    overflow: hidden;
  }
  .group-head {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 52px;
    padding: 10px 12px;
    text-align: left;
  }
  .group-head:active {
    background: var(--surface-2);
  }
  .caret {
    flex: none;
    color: var(--t-tertiary);
    display: flex;
    transition: transform var(--d-fast) var(--ease-out);
  }
  .caret.open {
    transform: rotate(90deg);
  }
  .g-mid {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .g-name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .g-sub {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .alert-txt {
    color: var(--c-alert);
    font-weight: 600;
  }
  .live-txt {
    color: var(--c-live);
    font-weight: 600;
  }
  .group-body {
    border-top: 1px solid var(--hairline);
    padding: 0 12px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 56px;
    padding: 10px 0;
    text-align: left;
    border-bottom: 1px solid var(--hairline);
  }
  .row.nested:last-child {
    border-bottom: none;
  }
  .row.selected {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    border-radius: 10px;
    padding-left: 8px;
    padding-right: 8px;
    margin-left: -8px;
    margin-right: -8px;
    width: calc(100% + 16px);
  }
  .glyph {
    flex: none;
    display: flex;
    align-items: center;
  }
  .mid {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .title-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .badge {
    flex: none;
    font-size: 10.5px;
    line-height: 14px;
    font-weight: 700;
    letter-spacing: 0.03em;
    padding: 2px 6px;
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
  .sub {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .flag {
    color: var(--t-secondary);
  }
  .machine,
  .pane {
    color: var(--t-tertiary);
  }
  .chev {
    flex: none;
    color: var(--t-tertiary);
  }

  /* Create Sheet */
  .sheet-body {
    padding: 4px var(--pad-screen) 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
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
  .host-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .host-pill {
    min-height: 38px;
    padding: 0 12px;
    border-radius: var(--r-chip);
    background: var(--surface);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
    font-size: 13px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .host-pill.active {
    background: color-mix(in srgb, var(--accent) 18%, var(--surface));
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--t-primary);
  }
  .host-pill.offline {
    opacity: 0.72;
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
  .offline-tag {
    font-size: 11px;
    font-weight: 500;
    color: var(--t-tertiary);
  }
  .host-locked {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 9px 12px;
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-button);
  }
  .host-locked-name {
    font-weight: 600;
  }
  .ws-err {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 12px;
    background: color-mix(in srgb, var(--c-alert) 10%, var(--surface));
    border: 1px solid color-mix(in srgb, var(--c-alert) 35%, transparent);
    border-radius: var(--r-button);
  }
  .err-text {
    margin: 0;
    color: var(--c-alert);
  }
  .retry-link {
    flex: none;
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
    min-height: 32px;
    padding: 0 6px;
  }
  .kind-seg {
    margin-top: 2px;
  }
  .text-in {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-button);
    padding: 10px 12px;
    font-size: 15px;
    color: var(--t-primary);
  }
  .text-in:focus {
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }
  .ws-list {
    max-height: 220px;
    overflow-y: auto;
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: var(--r-card);
  }
  .ws-opt {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 11px 12px;
    border-bottom: 1px solid var(--hairline);
    text-align: left;
  }
  .ws-opt:last-child {
    border-bottom: none;
  }
  .ws-opt.selected {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
  }
  .ws-opt.selected .ws-name {
    color: var(--accent);
    font-weight: 600;
  }
  .ws-name {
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

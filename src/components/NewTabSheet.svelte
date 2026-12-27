<script lang="ts">
  /**
   * Reusable Phase 0 `+ New Herdr Tab` sheet with gated multi-machine picker
   * and all safeguards (stale out-of-order response discarding, `#0 Inbox`
   * exclusion, fail-closed remote/offline handling, and live capability
   * downgrade invalidation).
   */
  import SegmentedFilter from './SegmentedFilter.svelte';
  import Sheet from './Sheet.svelte';
  import { app } from '../lib/store.svelte';
  import { ApiError, bridge } from '../lib/api';
  import { LOCAL, machineLabel as labelFor } from '../lib/pane-id';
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
    open,
    onClose,
    onCreated,
  }: {
    open: boolean;
    onClose: () => void;
    onCreated: (paneId: string) => void;
  } = $props();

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
  let wasOpen = false;

  function machineLabel(m: string): string {
    return labelFor(m, app.machines);
  }

  function workspaceNameFromPane(p: Pane): string {
    if (p.workspace_label) return p.workspace_label;
    if (p.label?.includes(' · ')) return p.label.split(' · ')[0];
    return p.label || p.workspace_id;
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

  // Trigger initial load when `open` transitions false -> true.
  $effect(() => {
    if (open && !wasOpen) {
      wasOpen = true;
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
      void loadWorkspacesFor(initialMachine, advertised);
    } else if (!open && wasOpen) {
      wasOpen = false;
      workspaceLoadSeq += 1;
      loadingWorkspaces = false;
    }
  });

  // Live capability / reachability invalidation while open.
  $effect(() => {
    if (!open) return;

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

  function closeSheet() {
    workspaceLoadSeq += 1;
    loadingWorkspaces = false;
    onClose();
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
      if (seq !== workspaceLoadSeq || !open) return;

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
      const hostGone = app.machines.length > 0 ? !currentInfo : checked.machine !== LOCAL;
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
      if (seq !== workspaceLoadSeq || !open) return;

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
            label: workspaceNameFromPane(p),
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
      closeSheet();
      app.showToast(`Opened ${checked.paneId}`);
      bridge
        .panes(app.settings)
        .then((r) => app.setPanes(r.panes ?? []))
        .catch(() => {});
      onCreated(checked.paneId);
    } catch (e) {
      app.showToast(e instanceof Error ? e.message : 'Could not create tab', 'alert');
    } finally {
      creating = false;
    }
  }
</script>

<Sheet {open} onClose={closeSheet}>
  <div class="sheet-body">
    <div class="sheet-head">
      <h2 class="t-heading">New Herdr Tab</h2>
      <button type="button" class="cancel" onclick={closeSheet}>Cancel</button>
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

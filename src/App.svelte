<script lang="ts">
  import AppShell from './components/AppShell.svelte';
  import Toast from './components/Toast.svelte';
  import OfflineStrip from './components/OfflineStrip.svelte';
  import EmptyState from './components/EmptyState.svelte';
  import Fleet from './screens/Fleet.svelte';
  import Inbox from './screens/Inbox.svelte';
  import Projects from './screens/Projects.svelte';
  import ProjectDetail from './screens/ProjectDetail.svelte';
  import TaskDetail from './screens/TaskDetail.svelte';
  import Sessions from './screens/Sessions.svelte';
  import Chat from './screens/Chat.svelte';
  import Usage from './screens/Usage.svelte';
  import SettingsSheet from './screens/SettingsSheet.svelte';
  import { app, type FleetRoot } from './lib/store.svelte';
  import { apiFailureText, bridge, isLoopsUnsupportedError, projtrack } from './lib/api';
  import { paneIdForRef } from './lib/pane-id';
  import { startChatWatch } from './lib/chat-watch';
  import type { FleetPane, OpenLoop, Task } from './lib/types';
  import { onMount } from 'svelte';

  let wide = $state(false);
  let composerFocused = $state(false);

  const route = $derived(app.route);
  const fleetRoot = $derived(app.fleetRoot);
  // The bottom bar hides on Task detail and whenever a composer has focus (3.1).
  const hideBar = $derived(
    route.screen === 'task' || route.screen === 'session' || composerFocused
  );

  function selectFleetRoot(root: FleetRoot) {
    app.setFleetRoot(root);
  }

  function openProject(id: number) {
    if (wide) {
      const rootScreen = fleetRoot === 'fleet' ? 'fleet' : 'projects';
      app.transition(() => {
        app.stack = [{ screen: rootScreen }, { screen: 'project', projectId: id }];
      });
      return;
    }
    app.push({ screen: 'project', projectId: id });
  }

  function openTask(task: Task, opts?: { unlinked?: boolean }) {
    app.push({
      screen: 'task',
      taskId: task.id,
      projectId: task.project_id,
      ...(opts?.unlinked ? { unlinked: true } : {}),
    });
  }

  function openFleetPane(pane: FleetPane) {
    const paneId = pane.bridge_pane_id || pane.pane_id;
    if (wide && fleetRoot === 'fleet') {
      app.transition(() => {
        app.stack = [{ screen: 'fleet' }, { screen: 'session', paneId, paneMeta: pane }];
      });
      return;
    }
    app.push({ screen: 'session', paneId, paneMeta: pane });
  }

  function openSession(paneId: string) {
    if (wide && (fleetRoot === 'sessions' || fleetRoot === 'fleet')) {
      const rootScreen = fleetRoot === 'fleet' ? 'fleet' : 'sessions';
      app.transition(() => {
        app.stack = [{ screen: rootScreen }, { screen: 'session', paneId }];
      });
      return;
    }
    app.push({ screen: 'session', paneId });
  }

  /**
   * A chat event's pane id opens that session.
   *
   * It prefers the projtrack task where one matches, because the task screen
   * carries the ledger's history alongside the transcript. But a pane with no
   * task is the common case rather than the exception, and this used to answer
   * it with a toast reading "No task for this pane" and go nowhere. The pane
   * itself is always openable, so that is the fallback rather than a dead end.
   *
   * The lookup compares both spellings: projtrack stores `box:w6:p1` and the
   * bridge issues `box/w6:p1`, so matching the raw ref alone missed every
   * remote session.
   */
  async function openPane(paneId: string) {
    try {
      const summary = await projtrack.summary(app.settings);
      const wanted = paneIdForRef(paneId, app.machineNames);
      for (const p of summary.projects) {
        const hit = [...(p.running_tasks ?? []), ...(p.open_tasks ?? [])].find(
          (t) =>
            t.session_ref === paneId ||
            paneIdForRef(t.session_ref, app.machineNames) === wanted
        );
        if (hit) {
          app.openTask(hit.id, p.id);
          return;
        }
      }
      app.openSession(wanted);
    } catch {
      // projtrack is not answering; the bridge is a different backend and may
      // well be. Opening the pane is still the thing that was asked for.
      app.openSession(paneIdForRef(paneId, app.machineNames));
    }
  }

  function openInbox(projectId?: number) {
    app.openInbox(projectId ?? null);
  }

  function openLoopTarget(loop: OpenLoop) {
    app.openLoopTarget(loop);
  }

  onMount(() => {
    if (location.hash === '#inbox') app.tab = 'inbox';
    else if (location.hash === '#usage') app.tab = 'usage';
    else if (location.hash === '#chat') app.tab = 'chat';
    const mq = window.matchMedia('(min-width: 900px)');
    const apply = () => (wide = mq.matches);
    apply();
    mq.addEventListener('change', apply);

    // All polling stops when the page is hidden and resumes on return (§9).
    const onVis = () => {
      app.visible = document.visibilityState === 'visible';
      document.body.classList.toggle('hidden', !app.visible);
    };
    document.addEventListener('visibilitychange', onVis);
    onVis();

    // Android hardware/gesture back pops the Fleet stack (section 3.1). The
    // history entry is the hook Tauri's WebView gives us for that.
    history.replaceState({ herdr: true }, '');
    const onPop = () => {
      const handled = app.handleBack();
      if (handled) history.pushState({ herdr: true }, '');
      // Not handled means the Fleet root: let the app exit.
    };
    window.addEventListener('popstate', onPop);
    history.pushState({ herdr: true }, '');

    // The pane list is the live half of every task status (section 3.2), so it
    // polls on the same cadence as the projects list rather than at a third of
    // it: a task that finishes should stop reading "Working" within one tick,
    // not up to 20s later.
    const pollPanes = async () => {
      if (!app.visible) return;
      const reqConnGen = app.connectionGeneration;
      const reqSettings = { ...app.settings };
      try {
        const r = await bridge.panes(reqSettings);
        if (reqConnGen !== app.connectionGeneration) return;
        app.setPanes(r.panes ?? []);
        app.bridgeError = null;
      } catch (e) {
        if (reqConnGen !== app.connectionGeneration) return;
        app.bridgeError = apiFailureText(
          `the pane bridge at ${reqSettings.bridgeUrl}`,
          e,
          !!reqSettings.token
        );
      }
      try {
        const m = await bridge.machines(reqSettings);
        if (reqConnGen !== app.connectionGeneration) return;
        app.setMachines(
          m.machines ?? [],
          {
            capabilities: m.capabilities,
            features: m.features,
            multi_machine_tabs: m.multi_machine_tabs,
          },
          reqConnGen
        );
      } catch {
        // Older bridges without /machines still resolve machines named by panes.
      }
    };
    void pollPanes();
    const paneTimer = setInterval(pollPanes, app.intervals.projects);

    // Live cross-sync for Open Loops badge & needsAttention while on other tabs.
    // Guarded by snapshot epoch & connectionGeneration so stale background polls can
    // never overwrite newer mutations or leak across hub switches (Audit P1.1 & P2.1).
    const pollLoops = async () => {
      if (!app.visible || app.loopsUnsupported) return;
      if (typeof projtrack.loops?.list !== 'function') return;
      const snap = app.beginLoopsSnapshot();
      const reqSettings = { ...app.settings };
      try {
        const res = await projtrack.loops.list(reqSettings, { state: 'open', limit: 50 });
        app.setOpenLoopsSnapshot(res, {
          expectedEpoch: snap.epoch,
          expectedConnGen: snap.connGen,
        });
      } catch (e) {
        if (isLoopsUnsupportedError(e)) {
          app.enableLoopsUnsupported(snap.connGen);
        }
        // Background badge sync swallows transient outages (the active screen owns error banners).
      }
    };
    void pollLoops();
    const loopsTimer = setInterval(pollLoops, app.intervals.projects);

    // Re-poll panes & loops immediately after a hub URL/token switch (Audit P1.1).
    let lastConnGen = app.connectionGeneration;
    const stopConnWatch = $effect.root(() => {
      $effect(() => {
        const gen = app.connectionGeneration;
        if (gen !== lastConnGen) {
          lastConnGen = gen;
          void pollPanes();
          void pollLoops();
        }
      });
    });

    // The orchestrator's news while the chat is not on screen: the tab dot, a
    // toast, and a system notification. Lives here rather than in Chat because
    // Chat is not mounted when it is needed.
    const stopChatWatch = startChatWatch();

    return () => {
      mq.removeEventListener('change', apply);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('popstate', onPop);
      clearInterval(paneTimer);
      clearInterval(loopsTimer);
      stopConnWatch();
      stopChatWatch();
    };
  });

  const selectedProjectId = $derived(
    route.screen === 'project' || route.screen === 'task' ? route.projectId : undefined
  );
  const selectedPaneId = $derived(route.screen === 'session' ? route.paneId : undefined);
</script>

<AppShell {hideBar}>
  <OfflineStrip show={app.offline} />

  {#if app.tab === 'inbox'}
    <div class="pane full">
      {#key app.connectionGeneration}
        <Inbox onOpenLoopTarget={openLoopTarget} />
      {/key}
    </div>
  {:else if app.tab === 'chat'}
    <div class="pane full">
      <Chat onOpenPane={openPane} />
    </div>
  {:else if app.tab === 'usage'}
    <div class="pane full"><Usage /></div>
  {:else if wide}
    <!-- 3.3 master-detail: Unified Fleet by default (or Phase 0 Sessions/Projects on legacy hubs) at 320px, detail in the second column. -->
    <div class="split">
      <div class="master">
        {#if fleetRoot === 'fleet'}
          {#key app.connectionGeneration}
            <Fleet
              onOpenProject={openProject}
              onOpenPane={openFleetPane}
              onOpenSession={openSession}
              onOpenInbox={openInbox}
              selectedProjectId={selectedProjectId}
              selectedPaneId={selectedPaneId}
            />
          {/key}
        {:else if fleetRoot === 'projects'}
          <Projects
            onOpenProject={openProject}
            onSelectRoot={selectFleetRoot}
            selectedId={selectedProjectId}
          />
        {:else}
          <Sessions
            onOpenSession={openSession}
            onSelectRoot={selectFleetRoot}
            selectedPaneId={selectedPaneId}
          />
        {/if}
      </div>
      <div class="detail">
        {#if route.screen === 'task'}
          {#key `${app.connectionGeneration}:${route.taskId}:${route.expectedPaneId ?? ''}`}
            <TaskDetail
              taskId={route.taskId}
              expectedPaneId={route.expectedPaneId}
              expectedOccupant={route.expectedOccupant}
              paneMeta={route.paneMeta}
              unlinked={route.unlinked}
              onBack={() => app.pop()}
              onComposerFocus={(f) => (composerFocused = f)}
            />
          {/key}
        {:else if route.screen === 'session'}
          {#key `${app.connectionGeneration}:${route.paneId}:${route.expectedOccupant?.terminal_id ?? ''}`}
            <TaskDetail
              paneId={route.paneId}
              expectedOccupant={route.expectedOccupant}
              paneMeta={route.paneMeta}
              onBack={() => app.pop()}
              onComposerFocus={(f) => (composerFocused = f)}
            />
          {/key}
        {:else if route.screen === 'project'}
          {#key `${app.connectionGeneration}:${route.projectId}`}
            <ProjectDetail
              projectId={route.projectId}
              onBack={() => app.pop()}
              onOpenTask={openTask}
              onOpenPane={openFleetPane}
              onOpenSession={openSession}
            />
          {/key}
        {:else}
          <EmptyState
            text={fleetRoot === 'fleet'
              ? 'Select a project or tab'
              : fleetRoot === 'projects'
                ? 'Select a project'
                : 'Select a session'}
          />
        {/if}
      </div>
    </div>
  {:else}
    <div class="pane full">
      {#if route.screen === 'fleet'}
        {#key app.connectionGeneration}
          <Fleet
            onOpenProject={openProject}
            onOpenPane={openFleetPane}
            onOpenSession={openSession}
            onOpenInbox={openInbox}
          />
        {/key}
      {:else if route.screen === 'sessions'}
        <Sessions onOpenSession={openSession} onSelectRoot={selectFleetRoot} />
      {:else if route.screen === 'projects'}
        <Projects onOpenProject={openProject} onSelectRoot={selectFleetRoot} />
      {:else if route.screen === 'project'}
        {#key `${app.connectionGeneration}:${route.projectId}`}
          <div class="pushed">
            <ProjectDetail
              projectId={route.projectId}
              onBack={() => app.pop()}
              onOpenTask={openTask}
              onOpenPane={openFleetPane}
              onOpenSession={openSession}
            />
          </div>
        {/key}
      {:else if route.screen === 'task'}
        {#key `${app.connectionGeneration}:${route.taskId}:${route.expectedPaneId ?? ''}`}
          <div class="pushed">
            <TaskDetail
              taskId={route.taskId}
              expectedPaneId={route.expectedPaneId}
              expectedOccupant={route.expectedOccupant}
              paneMeta={route.paneMeta}
              unlinked={route.unlinked}
              onBack={() => app.pop()}
              onComposerFocus={(f) => (composerFocused = f)}
            />
          </div>
        {/key}
      {:else if route.screen === 'session'}
        {#key `${app.connectionGeneration}:${route.paneId}:${route.expectedOccupant?.terminal_id ?? ''}`}
          <div class="pushed">
            <TaskDetail
              paneId={route.paneId}
              expectedOccupant={route.expectedOccupant}
              paneMeta={route.paneMeta}
              onBack={() => app.pop()}
              onComposerFocus={(f) => (composerFocused = f)}
            />
          </div>
        {/key}
      {/if}
    </div>
  {/if}
</AppShell>

<SettingsSheet open={app.settingsOpen} onClose={() => (app.settingsOpen = false)} />
<Toast />

<style>
  .pane {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    position: relative;
  }
  .full {
    width: 100%;
  }
  /* Push: slide in from the right while fading (section 7). */
  .pushed {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    animation: screen-in var(--d-base) var(--ease-out);
  }
  .split {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 320px 1fr;
  }
  .master,
  .detail {
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .master {
    border-right: 1px solid var(--hairline);
  }
</style>

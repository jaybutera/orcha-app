// Component tests for Phase 0 Fleet navigation:
//   - Sessions is the default landing view on mobile and desktop
//   - Projects stays cleanly accessible via the Fleet view toggle
//   - Deep links from Chat (`openSession`, `openTask`) preserve expected Back stacks

import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const panesMock = vi.fn();
const machinesMock = vi.fn();
const summaryMock = vi.fn();
const projectMock = vi.fn();
const taskMock = vi.fn();
const readMock = vi.fn();
const paneMock = vi.fn();

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    bridge: {
      ...actual.bridge,
      panes: (...a: unknown[]) => panesMock(...a),
      machines: (...a: unknown[]) => machinesMock(...a),
      pane: (...a: unknown[]) => paneMock(...a),
      read: (...a: unknown[]) => readMock(...a),
    },
    projtrack: {
      ...actual.projtrack,
      summary: (...a: unknown[]) => summaryMock(...a),
      project: (...a: unknown[]) => projectMock(...a),
      task: (...a: unknown[]) => taskMock(...a),
    },
    chat: {
      messages: vi.fn().mockResolvedValue({ messages: [] }),
      state: vi.fn().mockResolvedValue({ busy: false, muted: false, agents: [] }),
      post: vi.fn(),
    },
  };
});

const { default: App } = await import('../src/App.svelte');
const { app } = await import('../src/lib/store.svelte');

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

function setWideViewport(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('900px') ? matches : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  vi.clearAllMocks();
  setWideViewport(false);
  panesMock.mockResolvedValue({
    panes: [
      {
        pane_id: 'w2:p1',
        machine: 'local',
        workspace_id: 'w2',
        workspace_label: 'Orcha',
        tab_label: 'Phase 0',
        label: 'Orcha · Phase 0',
        cwd: '/Users/devesh/Desktop/development/orcha-app',
        agent_status: 'working',
        provider: 'agy',
        has_agent: true,
      },
    ],
  });
  machinesMock.mockResolvedValue({
    machines: [
      { name: 'local', reachable: true, label: 'macbook' },
      { name: 'desktop', reachable: true, label: 'desktop' },
    ],
  });
  summaryMock.mockResolvedValue({
    generated_at: '2026-12-26T22:00:00Z',
    status: 'all',
    projects_shown: 1,
    running_tasks: 0,
    queued_tasks: 0,
    projects: [
      {
        id: 7,
        name: 'Herdr reliability',
        status: 'active',
        created_at: '2026-12-20T00:00:00Z',
        updated_at: '2026-12-26T21:00:00Z',
        running_tasks: [],
        open_tasks: [],
        task_counts: { queued: 0, running: 0, done: 1, failed: 0, abandoned: 0 },
      },
    ],
  });
  projectMock.mockResolvedValue({
    id: 7,
    name: 'Herdr reliability',
    description: '',
    status: 'active',
    created_at: '2026-12-20T00:00:00Z',
    updated_at: '2026-12-26T21:00:00Z',
    tasks: [],
  });
  taskMock.mockResolvedValue({
    id: 42,
    project_id: 7,
    title: 'Check bridge',
    status: 'done',
    session_ref: 'w2:p1',
    result_summary: 'ok',
    created_at: '2026-12-26T20:00:00Z',
    updated_at: '2026-12-26T21:00:00Z',
    events: [],
  });
  readMock.mockResolvedValue({
    pane_id: 'desktop/w2:p5',
    machine: 'desktop',
    agent_status: 'idle',
    read_at: '2026-12-26T22:00:00Z',
    text: 'ready',
  });
  paneMock.mockResolvedValue({
    pane_id: 'desktop/w2:p5',
    machine: 'desktop',
    workspace_id: 'w2',
    label: 'orcha',
    cwd: 'C:/orcha',
    agent_status: 'idle',
  });

  app.tab = 'fleet';
  app.stack = [{ screen: 'sessions' }];
  app.setPanes([]);
  app.panesKnown = false;
  app.setMachines([], null);
  app.bridgeError = null;
});

afterEach(cleanup);

describe('Phase 0 Fleet default landing view & navigation', () => {
  it('lands on Sessions by default on mobile and switches cleanly to Projects', async () => {
    render(App);
    await flush();

    // Default landing view is Sessions (with Settings gear and + button reachable).
    expect(screen.getByRole('heading', { name: 'Sessions' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Sessions' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: 'New session' })).toBeTruthy();
    expect(screen.getByText('Phase 0')).toBeTruthy();

    // Switch to Projects in 1 tap.
    await fireEvent.click(screen.getByRole('tab', { name: 'Projects' }));
    await flush();

    expect(screen.getByRole('heading', { name: 'Projects' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Projects' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Herdr reliability')).toBeTruthy();

    // Switch back to Sessions in 1 tap.
    await fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }));
    await flush();

    expect(screen.getByRole('heading', { name: 'Sessions' })).toBeTruthy();
  });

  it('lands on Sessions master-detail on desktop (>=900px) and switches master to Projects', async () => {
    setWideViewport(true);
    render(App);
    await flush();

    expect(screen.getByRole('heading', { name: 'Sessions' })).toBeTruthy();
    expect(screen.getByText('Select a session')).toBeTruthy();

    await fireEvent.click(screen.getByRole('tab', { name: 'Projects' }));
    await flush();

    expect(screen.getByRole('heading', { name: 'Projects' })).toBeTruthy();
    expect(screen.getByText('Select a project')).toBeTruthy();
  });

  it('preserves deep links from Chat for both sessions and tasks', async () => {
    render(App);
    await flush();

    // Deep-link a remote session from Chat -> Back lands on Sessions root.
    app.tab = 'chat';
    app.openSession('desktop/w2:p5');
    await flush();

    expect(app.tab).toBe('fleet');
    expect(app.route).toEqual({ screen: 'session', paneId: 'desktop/w2:p5' });
    expect(app.pop()).toBe(true);
    expect(app.route).toEqual({ screen: 'sessions' });

    // Deep-link a task from Chat -> Back walks Task -> Project -> Projects root.
    app.tab = 'chat';
    app.openTask(42, 7);
    await flush();

    expect(app.tab).toBe('fleet');
    expect(app.route).toEqual({ screen: 'task', taskId: 42, projectId: 7 });
    expect(app.pop()).toBe(true);
    expect(app.route).toEqual({ screen: 'project', projectId: 7 });
    expect(app.pop()).toBe(true);
    expect(app.route).toEqual({ screen: 'projects' });
  });
});

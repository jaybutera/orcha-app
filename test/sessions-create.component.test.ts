// Component tests for Phase 0 `+ New Herdr Tab` gated machine picker & safeguards.
//
// Exercises the exact acceptance gates from unified-workspace-project-sync.md (§8)
// and Astra v2 audit:
//   - legacy hub fallback (no multi-machine advertisement -> locked to MacBook)
//   - two hosts both having workspace `w2`
//   - reversed out-of-order network responses (resolve & reject) discarded
//   - offline host selection failing closed
//   - remote errors & host mismatches failing closed (never falling back to local)
//   - `#0 Inbox` exclusion
//   - returned machine-qualified `pane_id` assertion (`machines.mjs:590,605`)

import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CreatedPane, Machine, Pane, Workspace, WorkspacesResponse } from '../src/lib/types';

const workspacesMock = vi.fn();
const createPaneMock = vi.fn();
const panesMock = vi.fn();

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    bridge: {
      ...actual.bridge,
      workspaces: (...a: unknown[]) => workspacesMock(...a),
      createPane: (...a: unknown[]) => createPaneMock(...a),
      panes: (...a: unknown[]) => panesMock(...a),
    },
  };
});

const { ApiError } = await import('../src/lib/api');
const { default: Sessions } = await import('../src/screens/Sessions.svelte');
const { app } = await import('../src/lib/store.svelte');

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function ws(workspace_id: string, label: string, machine: string): Workspace {
  return { workspace_id, label, tab_count: 1, pane_count: 1, machine };
}

function pane(pane_id: string, workspace_id: string, label: string, machine = 'local'): Pane {
  return {
    pane_id,
    machine,
    workspace_id,
    workspace_label: label,
    label,
    cwd: '/Users/devesh/Desktop/development/orcha',
    agent_status: 'idle',
  };
}

const MULTI_MACHINES: Machine[] = [
  { name: 'local', reachable: true, label: 'macbook' },
  { name: 'mini', reachable: true, label: 'mini' },
  { name: 'desktop', reachable: true, label: 'desktop' },
];

beforeEach(() => {
  vi.clearAllMocks();
  panesMock.mockResolvedValue({ panes: [] });
  app.setPanes([pane('w2:p1', 'w2', 'Kristen & Trading', 'local')]);
  app.setMachines([], null);
  app.bridgeError = null;
  app.toast = null;
});

afterEach(cleanup);

async function openNewTabSheet(onOpenSession = vi.fn()) {
  render(Sessions, { props: { onOpenSession } });
  await fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  await flush();
  const sheet = within(screen.getByRole('dialog'));
  return { onOpenSession, sheet };
}

describe('Phase 0 + New Tab gated machine picker', () => {
  it('gates off the host picker on a legacy hub and defaults safely to MacBook', async () => {
    app.setMachines([
      { name: 'local', reachable: true },
      { name: 'desktop', reachable: true },
    ]);
    workspacesMock.mockResolvedValue({
      workspaces: [ws('w0', '#0 Inbox', 'local'), ws('w2', 'Kristen & Trading', 'local')],
    } satisfies WorkspacesResponse);
    createPaneMock.mockResolvedValue({
      pane_id: 'w2:p9',
      machine: 'local',
      workspace_id: 'w2',
      tab_id: 't9',
      provider: 'agy',
    } satisfies CreatedPane);

    const { onOpenSession, sheet } = await openNewTabSheet();

    // No interactive multi-host radio picker; locked cleanly to MacBook.
    expect(sheet.queryByRole('radiogroup', { name: 'Target computer' })).toBeNull();
    expect(sheet.getByText(/Hub only opens new tabs on MacBook/)).toBeTruthy();
    // Unparameterized /workspaces call (no ?machine= sent to legacy hub).
    expect(workspacesMock).toHaveBeenCalledWith(app.settings, undefined);
    // #0 Inbox excluded; Kristen & Trading shown inside the sheet.
    expect(sheet.queryByText('#0 Inbox')).toBeNull();
    expect(sheet.getByRole('button', { name: /Kristen & Trading/ })).toBeTruthy();

    await fireEvent.click(sheet.getByRole('button', { name: 'Create & Open on MacBook' }));
    await flush();

    // Never passes a remote machine to a legacy hub.
    expect(createPaneMock).toHaveBeenCalledWith(app.settings, {
      workspace_id: 'w2',
      label: undefined,
      kind: 'agy',
    });
    expect(onOpenSession).toHaveBeenCalledWith('w2:p9');
  });

  it('defaults to MacBook even when the hub runs on Mac mini', async () => {
    app.setMachines([
      { name: 'local', reachable: true, label: 'mini' },
      { name: 'macbook', reachable: true, label: 'macbook' },
      { name: 'desktop', reachable: true, label: 'desktop' },
    ]);
    workspacesMock.mockResolvedValue({
      machine: 'macbook',
      workspaces: [ws('w2', 'Kristen & Trading', 'macbook')],
    });

    const { sheet } = await openNewTabSheet();

    expect(workspacesMock).toHaveBeenCalledWith(app.settings, 'macbook');
    const macbookRadio = sheet.getByRole('radio', { name: 'MacBook' });
    expect(macbookRadio.getAttribute('aria-checked')).toBe('true');
  });

  it('handles two hosts both having workspace w2 and asserts machine-qualified pane_id', async () => {
    app.setMachines(MULTI_MACHINES);
    workspacesMock.mockImplementation(async (_s: unknown, machine?: string) => {
      if (machine === 'desktop') {
        return {
          machine: 'desktop',
          workspaces: [ws('w0', '#0 Inbox', 'desktop'), ws('w2', 'orcha (Windows)', 'desktop')],
        };
      }
      return {
        machine: 'local',
        workspaces: [ws('w2', 'Kristen & Trading', 'local')],
      };
    });
    createPaneMock.mockResolvedValue({
      pane_id: 'desktop/w2:p7',
      machine: 'desktop',
      workspace_id: 'w2',
      tab_id: 't7',
      provider: 'agy',
    } satisfies CreatedPane);

    const { onOpenSession, sheet } = await openNewTabSheet();
    expect(sheet.getByRole('button', { name: /Kristen & Trading/ })).toBeTruthy();

    // Switch from MacBook (`local`, w2) to Windows (`desktop`, also w2).
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));
    await flush();

    expect(workspacesMock).toHaveBeenLastCalledWith(app.settings, 'desktop');
    expect(sheet.queryByText('#0 Inbox')).toBeNull();
    expect(sheet.queryByRole('button', { name: /Kristen & Trading/ })).toBeNull();
    expect(sheet.getByRole('button', { name: /orcha \(Windows\)/ })).toBeTruthy();

    await fireEvent.click(sheet.getByRole('button', { name: 'Create & Open on Windows' }));
    await flush();

    expect(createPaneMock).toHaveBeenCalledWith(app.settings, {
      workspace_id: 'w2',
      machine: 'desktop',
      label: undefined,
      kind: 'agy',
    });
    expect(onOpenSession).toHaveBeenCalledWith('desktop/w2:p7');
  });

  it('discards stale out-of-order workspace responses (resolve and reject) after host switch', async () => {
    app.setMachines(MULTI_MACHINES);
    const macbookReq = deferred<WorkspacesResponse>();
    const desktopReq = deferred<WorkspacesResponse>();
    const miniReq = deferred<WorkspacesResponse>();

    workspacesMock.mockImplementation((_s: unknown, machine?: string) => {
      if (machine === 'desktop') return desktopReq.promise;
      if (machine === 'mini') return miniReq.promise;
      return macbookReq.promise;
    });

    render(Sessions, { props: { onOpenSession: vi.fn() } });
    await fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    const sheet = within(screen.getByRole('dialog'));

    // Switch to Windows while MacBook is still in flight.
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));

    // Windows resolves FIRST.
    desktopReq.resolve({
      machine: 'desktop',
      workspaces: [ws('w2', 'Windows Orcha', 'desktop')],
    });
    await flush();
    expect(sheet.getByRole('button', { name: /Windows Orcha/ })).toBeTruthy();

    // Stale MacBook resolves LATE (also with w2).
    macbookReq.resolve({
      machine: 'local',
      workspaces: [ws('w2', 'Stale MacBook Trading', 'local')],
    });
    await flush();

    expect(sheet.getByRole('button', { name: /Windows Orcha/ })).toBeTruthy();
    expect(sheet.queryByText('Stale MacBook Trading')).toBeNull();

    // Switch to Mac mini, then quickly back to Windows; Mac mini rejects LATE.
    const desktopReq2 = deferred<WorkspacesResponse>();
    workspacesMock.mockImplementationOnce(() => miniReq.promise);
    workspacesMock.mockImplementationOnce(() => desktopReq2.promise);

    await fireEvent.click(sheet.getByRole('radio', { name: 'Mac mini' }));
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));
    desktopReq2.resolve({
      machine: 'desktop',
      workspaces: [ws('w2', 'Windows Fresh', 'desktop')],
    });
    await flush();

    miniReq.reject(new ApiError('HTTP 503: mini timed out', 503));
    await flush();

    expect(sheet.getByRole('button', { name: /Windows Fresh/ })).toBeTruthy();
    expect(sheet.queryByRole('alert')).toBeNull();
  });

  it('fails closed on offline host selection with zero fallback to local panes', async () => {
    app.setMachines([
      { name: 'local', reachable: true, label: 'macbook' },
      { name: 'desktop', reachable: false, label: 'desktop' },
    ]);
    workspacesMock.mockResolvedValue({
      machine: 'local',
      workspaces: [ws('w2', 'Kristen & Trading', 'local')],
    });

    const { sheet } = await openNewTabSheet();
    expect(sheet.getByRole('button', { name: /Kristen & Trading/ })).toBeTruthy();

    // Select offline Windows host.
    await fireEvent.click(sheet.getByRole('radio', { name: /Windows/ }));
    await flush();

    // Prior workspaces cleared, offline alert shown, Create disabled, no remote fetch attempted.
    expect(sheet.queryByRole('button', { name: /Kristen & Trading/ })).toBeNull();
    expect(sheet.getByRole('alert').textContent).toMatch(/Windows is offline/);
    const createBtn = sheet.getByRole('button', {
      name: 'Create & Open on Windows',
    }) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
    expect(workspacesMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed when a remote host errors (503) instead of falling back to local panes', async () => {
    app.setMachines(MULTI_MACHINES);
    workspacesMock.mockImplementation(async (_s: unknown, machine?: string) => {
      if (machine === 'desktop') {
        throw new ApiError('HTTP 503: desktop is not answering', 503);
      }
      return { machine: 'local', workspaces: [ws('w2', 'Kristen & Trading', 'local')] };
    });

    const { sheet } = await openNewTabSheet();
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));
    await flush();

    expect(sheet.getByRole('alert').textContent).toMatch(/desktop is not answering/);
    expect(sheet.queryByRole('button', { name: /Kristen & Trading/ })).toBeNull();
    const createBtn = sheet.getByRole('button', {
      name: 'Create & Open on Windows',
    }) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
  });

  it('fails closed when /workspaces?machine=desktop returns mismatched or unconfirmed machine', async () => {
    app.setMachines(MULTI_MACHINES);
    workspacesMock.mockImplementation(async (_s: unknown, machine?: string) => {
      if (machine === 'desktop') {
        // Hybrid/broken bridge ignores ?machine=desktop and answers for local.
        return {
          machine: 'local',
          workspaces: [ws('w2', 'Kristen & Trading', 'local')],
        };
      }
      return { machine: 'local', workspaces: [ws('w2', 'Kristen & Trading', 'local')] };
    });

    const { sheet } = await openNewTabSheet();
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));
    await flush();

    expect(sheet.getByRole('alert').textContent).toMatch(/answered for MacBook instead of Windows/);
    expect(sheet.queryByRole('button', { name: /Kristen & Trading/ })).toBeNull();
    const createBtn = sheet.getByRole('button', {
      name: 'Create & Open on Windows',
    }) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
  });

  it('excludes #0 Inbox and disables create if only protected workspaces exist', async () => {
    app.setMachines(MULTI_MACHINES);
    workspacesMock.mockResolvedValue({
      machine: 'local',
      workspaces: [ws('w0', '#0 Inbox', 'local'), ws('w1', 'Dispatcher', 'local')],
    });

    const { sheet } = await openNewTabSheet();

    expect(sheet.queryByText('#0 Inbox')).toBeNull();
    expect(sheet.queryByText('Dispatcher')).toBeNull();
    expect(sheet.getByText(/No eligible workspaces found/)).toBeTruthy();
    const createBtn = sheet.getByRole('button', {
      name: 'Create & Open on MacBook',
    }) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
  });

  it('refuses to open a silently misrouted bare pane_id when targeting a remote host', async () => {
    app.setMachines(MULTI_MACHINES);
    workspacesMock.mockImplementation(async (_s: unknown, machine?: string) => ({
      machine: machine ?? 'local',
      workspaces: [ws('w2', 'orcha', machine ?? 'local')],
    }));
    // Misbehaving backend ignores `machine: 'desktop'` and returns a bare local pane_id!
    createPaneMock.mockResolvedValue({
      pane_id: 'w2:p5',
      machine: 'local',
      workspace_id: 'w2',
      tab_id: 't5',
      provider: 'agy',
    });

    const { onOpenSession, sheet } = await openNewTabSheet();
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));
    await flush();
    await fireEvent.click(sheet.getByRole('button', { name: 'Create & Open on Windows' }));
    await flush();

    expect(onOpenSession).not.toHaveBeenCalled();
    expect(app.toast?.tone).toBe('alert');
    expect(app.toast?.text).toMatch(/Expected a tab on Windows/);
  });

  it('still falls back to local panes (minus #0 Inbox) on a pre-/workspaces 404 legacy bridge', async () => {
    app.setPanes([
      pane('w0:p1', 'w0', '#0 Inbox', 'local'),
      pane('w2:p1', 'w2', 'Orcha', 'local'),
    ]);
    workspacesMock.mockRejectedValue(new ApiError('HTTP 404', 404));

    const { sheet } = await openNewTabSheet();

    expect(sheet.queryByText('#0 Inbox')).toBeNull();
    expect(sheet.getByRole('button', { name: /Orcha/ })).toBeTruthy();
  });

  it('invalidates a selected remote workspace when the machine list shrinks while the sheet is open', async () => {
    // Regression for Astra blocker: desktop (`w2`) is selected, then a live
    // `/machines` poll shrinks the list to `[local]`. Must invalidate selection
    // and disable Create rather than omitting `machine` and opening on local `w2`.
    app.setMachines([
      { name: 'local', reachable: true, label: 'macbook' },
      { name: 'desktop', reachable: true, label: 'desktop' },
    ]);
    workspacesMock.mockImplementation(async (_s: unknown, machine?: string) => {
      if (machine === 'desktop') {
        return { machine: 'desktop', workspaces: [ws('w2', 'orcha (Windows)', 'desktop')] };
      }
      return { machine: 'local', workspaces: [ws('w2', 'Kristen & Trading', 'local')] };
    });

    const { sheet } = await openNewTabSheet();
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));
    await flush();
    expect(sheet.getByRole('button', { name: /orcha \(Windows\)/ })).toBeTruthy();

    // Live poll shrinks `/machines` to single host (`desktop` gone, picker disabled).
    app.setMachines([{ name: 'local', reachable: true, label: 'macbook' }]);
    await flush();

    expect(sheet.queryByRole('button', { name: /orcha \(Windows\)/ })).toBeNull();
    expect(sheet.getByRole('alert').textContent).toMatch(/Windows is no longer available/);
    const createBtn = sheet.getByRole('button', {
      name: 'Create & Open on Windows',
    }) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
    await fireEvent.click(createBtn);
    await flush();
    expect(createPaneMock).not.toHaveBeenCalled();

    // Explicit user recovery to MacBook reloads MacBook workspaces cleanly and
    // still sends `machine: 'local'` since the hub confirmed `machine`.
    createPaneMock.mockResolvedValue({
      pane_id: 'w2:p8',
      machine: 'local',
      workspace_id: 'w2',
      tab_id: 't8',
      provider: 'agy',
    } satisfies CreatedPane);
    await fireEvent.click(sheet.getByRole('button', { name: 'Switch to MacBook' }));
    await flush();
    expect(sheet.getByRole('button', { name: /Kristen & Trading/ })).toBeTruthy();
    await fireEvent.click(sheet.getByRole('button', { name: 'Create & Open on MacBook' }));
    await flush();
    expect(createPaneMock).toHaveBeenCalledWith(app.settings, {
      workspace_id: 'w2',
      machine: 'local',
      label: undefined,
      kind: 'agy',
    });
  });

  it('invalidates a selected remote workspace when multi-machine capability is disabled while open', async () => {
    app.setMachines(MULTI_MACHINES);
    workspacesMock.mockImplementation(async (_s: unknown, machine?: string) => ({
      machine: machine ?? 'local',
      workspaces: [ws('w2', machine === 'desktop' ? 'orcha (Windows)' : 'Trading', machine ?? 'local')],
    }));

    const { sheet } = await openNewTabSheet();
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));
    await flush();
    expect(sheet.getByRole('button', { name: /orcha \(Windows\)/ })).toBeTruthy();

    // Live `/machines` poll disables multi_machine_tabs while sheet is open.
    app.setMachines(MULTI_MACHINES, { capabilities: { multi_machine_tabs: false } });
    await flush();

    expect(sheet.queryByRole('button', { name: /orcha \(Windows\)/ })).toBeNull();
    expect(sheet.getByRole('alert').textContent).toMatch(/Multi-machine tab creation is no longer available/);
    const createBtn = sheet.getByRole('button', {
      name: 'Create & Open on Windows',
    }) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
    expect(createPaneMock).not.toHaveBeenCalled();
  });

  it('invalidates a selected remote workspace when its host vanishes even if other hosts remain', async () => {
    app.setMachines(MULTI_MACHINES);
    workspacesMock.mockImplementation(async (_s: unknown, machine?: string) => ({
      machine: machine ?? 'local',
      workspaces: [ws('w2', `ws on ${machine ?? 'local'}`, machine ?? 'local')],
    }));

    const { sheet } = await openNewTabSheet();
    await fireEvent.click(sheet.getByRole('radio', { name: 'Windows' }));
    await flush();
    expect(sheet.getByRole('button', { name: /ws on desktop/ })).toBeTruthy();

    // `desktop` vanishes from `/machines`, leaving `local` and `mini`.
    app.setMachines([
      { name: 'local', reachable: true, label: 'macbook' },
      { name: 'mini', reachable: true, label: 'mini' },
    ]);
    await flush();

    expect(sheet.queryByRole('button', { name: /ws on desktop/ })).toBeNull();
    expect(sheet.getByRole('alert').textContent).toMatch(/Windows is no longer available/);
    expect(
      (sheet.getByRole('button', { name: 'Create & Open on Windows' }) as HTMLButtonElement).disabled
    ).toBe(true);

    // User can still switch cleanly to Mac mini.
    await fireEvent.click(sheet.getByRole('radio', { name: 'Mac mini' }));
    await flush();
    expect(sheet.getByRole('button', { name: /ws on mini/ })).toBeTruthy();
  });

  it('still allows opening a MacBook tab when multi_machine_tabs=false was already set before open', async () => {
    app.setMachines(MULTI_MACHINES, { capabilities: { multi_machine_tabs: false } });
    workspacesMock.mockResolvedValue({
      machine: 'local',
      workspaces: [ws('w2', 'Kristen & Trading', 'local')],
    });
    createPaneMock.mockResolvedValue({
      pane_id: 'w2:p4',
      machine: 'local',
      workspace_id: 'w2',
      tab_id: 't4',
      provider: 'agy',
    });

    const { onOpenSession, sheet } = await openNewTabSheet();

    expect(sheet.queryByRole('radiogroup', { name: 'Target computer' })).toBeNull();
    expect(sheet.getByRole('button', { name: /Kristen & Trading/ })).toBeTruthy();
    await fireEvent.click(sheet.getByRole('button', { name: 'Create & Open on MacBook' }));
    await flush();
    expect(onOpenSession).toHaveBeenCalledWith('w2:p4');
  });
});

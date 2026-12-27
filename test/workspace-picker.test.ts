// Unit tests for Phase 0 `+ New Tab` gating and Astra v2 selector safeguards.

import { describe, expect, it } from 'vitest';

import {
  advertisesMultiMachineTabs,
  defaultCreateMachine,
  isInboxWorkspace,
  orderedMachinesForPicker,
  validateCreatedPane,
  validateWorkspacesResponse,
} from '../src/lib/workspace-picker';
import type { Machine, Workspace } from '../src/lib/types';

const LEGACY_MACHINES: Machine[] = [
  { name: 'local', reachable: true },
  { name: 'desktop', reachable: true },
];

const MACBOOK_HUB_MACHINES: Machine[] = [
  { name: 'local', reachable: true, label: 'macbook' },
  { name: 'mini', reachable: true, label: 'mini' },
  { name: 'desktop', reachable: true, label: 'desktop' },
];

const MINI_HUB_MACHINES: Machine[] = [
  { name: 'local', reachable: true, label: 'mini' },
  { name: 'desktop', reachable: true, label: 'desktop' },
  { name: 'macbook', reachable: false, label: 'macbook' },
];

describe('isInboxWorkspace', () => {
  it('detects pinned #0 Inbox and dispatcher variants', () => {
    for (const label of [
      '#0 Inbox',
      '#0 inbox',
      '#0 Dispatcher',
      'Inbox',
      'dispatcher',
      'router',
      '0 Inbox',
      '0 - Dispatch Router',
    ]) {
      expect(isInboxWorkspace({ label })).toBe(true);
    }
  });

  it('allows ordinary project and topic workspaces', () => {
    for (const label of ['Orcha & Railway', 'Kristen & Trading', '3D Printing', '007 Research', '#1 Main', '']) {
      expect(isInboxWorkspace({ label })).toBe(false);
    }
  });
});

describe('advertisesMultiMachineTabs', () => {
  it('stays false against a legacy hub that only returns { name, reachable }', () => {
    expect(advertisesMultiMachineTabs(LEGACY_MACHINES, null)).toBe(false);
    expect(advertisesMultiMachineTabs(LEGACY_MACHINES, {})).toBe(false);
  });

  it('stays false when only one machine exists', () => {
    expect(
      advertisesMultiMachineTabs([{ name: 'local', reachable: true, label: 'macbook' }], {
        capabilities: { multi_machine_tabs: true },
      })
    ).toBe(false);
  });

  it('turns on for hubs advertising machine labels (task288 / a4853ea)', () => {
    expect(advertisesMultiMachineTabs(MACBOOK_HUB_MACHINES, null)).toBe(true);
    expect(advertisesMultiMachineTabs(MINI_HUB_MACHINES, null)).toBe(true);
  });

  it('turns on for explicit capability advertisements even without labels', () => {
    expect(
      advertisesMultiMachineTabs(LEGACY_MACHINES, { capabilities: { multi_machine_tabs: true } })
    ).toBe(true);
    expect(
      advertisesMultiMachineTabs(LEGACY_MACHINES, { features: ['multi_machine_tabs'] })
    ).toBe(true);
    expect(
      advertisesMultiMachineTabs(
        [
          { name: 'local', reachable: true, can_create_tabs: true },
          { name: 'desktop', reachable: true, can_create_tabs: true },
        ],
        null
      )
    ).toBe(true);
  });

  it('respects an explicit multi_machine_tabs=false kill switch', () => {
    expect(
      advertisesMultiMachineTabs(MACBOOK_HUB_MACHINES, {
        capabilities: { multi_machine_tabs: false },
      })
    ).toBe(false);
    expect(
      advertisesMultiMachineTabs(MACBOOK_HUB_MACHINES, { multi_machine_tabs: false })
    ).toBe(false);
  });
});

describe('defaultCreateMachine and ordering', () => {
  it('always defaults to local when multi-machine selection is gated off', () => {
    expect(defaultCreateMachine(MINI_HUB_MACHINES, false)).toBe('local');
    expect(defaultCreateMachine(LEGACY_MACHINES, false)).toBe('local');
  });

  it('defaults to MacBook on both MacBook-hosted and Mac mini-hosted hubs', () => {
    expect(defaultCreateMachine(MACBOOK_HUB_MACHINES, true)).toBe('local');
    // Even when MacBook is offline on a mini hub, default stays MacBook so the
    // sheet fails closed instead of silently routing to another computer.
    expect(defaultCreateMachine(MINI_HUB_MACHINES, true)).toBe('macbook');
  });

  it('orders known computers cleanly as MacBook, Mac mini, Windows', () => {
    const ordered = orderedMachinesForPicker(MINI_HUB_MACHINES);
    expect(ordered.map((m) => m.name)).toEqual(['macbook', 'local', 'desktop']);
  });
});

describe('validateWorkspacesResponse', () => {
  const ws = (id: string, label: string, machine: string): Workspace => ({
    workspace_id: id,
    label,
    tab_count: 1,
    pane_count: 1,
    machine,
  });

  it('excludes #0 Inbox workspaces and normalizes machine on valid remote replies', () => {
    const res = validateWorkspacesResponse(
      {
        machine: 'desktop',
        workspaces: [ws('w0', '#0 Inbox', 'desktop'), ws('w2', 'orcha', 'desktop')],
      },
      'desktop',
      MACBOOK_HUB_MACHINES
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.machine).toBe('desktop');
      expect(res.confirmedMultiMachine).toBe(true);
      expect(res.workspaces.map((w) => w.workspace_id)).toEqual(['w2']);
    }
  });

  it('fails closed when a targeted query gets a reply with no machine field', () => {
    const res = validateWorkspacesResponse(
      { workspaces: [ws('w2', 'local-ws', 'local')] },
      'desktop',
      MACBOOK_HUB_MACHINES
    );
    expect(res.ok).toBe(false);
  });

  it('fails closed when a targeted query answers for a different host', () => {
    const res = validateWorkspacesResponse(
      { machine: 'local', workspaces: [ws('w2', 'local-ws', 'local')] },
      'desktop',
      MACBOOK_HUB_MACHINES
    );
    expect(res.ok).toBe(false);
  });

  it('fails closed if any workspace entry claims a foreign machine', () => {
    const res = validateWorkspacesResponse(
      {
        machine: 'desktop',
        workspaces: [ws('w2', 'orcha', 'desktop'), ws('w3', 'stray', 'local')],
      },
      'desktop',
      MACBOOK_HUB_MACHINES
    );
    expect(res.ok).toBe(false);
  });

  it('accepts legacy unparameterized responses without falsely marking multi-machine', () => {
    const res = validateWorkspacesResponse(
      { workspaces: [ws('w0', '#0 Inbox', 'local'), ws('w1', 'Orcha', 'local')] },
      undefined,
      LEGACY_MACHINES
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.confirmedMultiMachine).toBe(false);
      expect(res.machine).toBe('local');
      expect(res.workspaces.map((w) => w.workspace_id)).toEqual(['w1']);
    }
  });
});

describe('validateCreatedPane (machines.mjs:590,605 contract)', () => {
  it('accepts bare pane_id for local', () => {
    const res = validateCreatedPane(
      { pane_id: 'w2:p5', machine: 'local', workspace_id: 'w2', tab_id: 't1', provider: 'agy' },
      'local',
      MACBOOK_HUB_MACHINES
    );
    expect(res).toEqual({ ok: true, paneId: 'w2:p5' });
  });

  it('accepts machine-qualified pane_id for remote computers', () => {
    const res = validateCreatedPane(
      { pane_id: 'desktop/w2:p5', machine: 'desktop', workspace_id: 'w2', tab_id: 't1', provider: 'agy' },
      'desktop',
      MACBOOK_HUB_MACHINES
    );
    expect(res).toEqual({ ok: true, paneId: 'desktop/w2:p5' });
  });

  it('rejects a bare local pane_id when a remote host was requested (silent misroute guard)', () => {
    const res = validateCreatedPane(
      { pane_id: 'w2:p5', machine: 'local', workspace_id: 'w2', tab_id: 't1', provider: 'agy' },
      'desktop',
      MACBOOK_HUB_MACHINES
    );
    expect(res.ok).toBe(false);
  });

  it('rejects a wrong remote prefix or empty suffix', () => {
    expect(
      validateCreatedPane({ pane_id: 'mini/w2:p5', machine: 'mini' }, 'desktop', MACBOOK_HUB_MACHINES).ok
    ).toBe(false);
    expect(
      validateCreatedPane({ pane_id: 'desktop/', machine: 'desktop' }, 'desktop', MACBOOK_HUB_MACHINES).ok
    ).toBe(false);
    expect(
      validateCreatedPane({ pane_id: 'desktop/w2:p5', machine: 'desktop' }, 'local', MACBOOK_HUB_MACHINES).ok
    ).toBe(false);
  });
});

// Phase 0 `+ New Tab` machine picker & selector safeguards.
//
// Older hubs (`orcha@master`) ignore `?machine=` on `GET /workspaces` and
// `body.machine` on `POST /panes/create`, always acting on `local`. Multi-machine
// hubs (`a4853ea`+) advertise machine labels/capabilities on `/machines`, echo
// `machine` on `GET /workspaces?machine=<host>`, and return a machine-qualified
// `pane_id` (`w2:p5` for local, `<host>/w2:p5` for remote) from `/panes/create`.
//
// Every helper here is pure so every safeguard can be verified directly.

import { LOCAL, machineForPaneId, machineLabel } from './pane-id';
import type { CreatedPane, Machine, MachinesMeta, Workspace, WorkspacesResponse } from './types';

/**
 * Matches projtrack's `workspace_router.is_inbox_workspace`: pinned `#0 Inbox` /
 * Dispatcher workspaces must never be offered as targets for new worker tabs.
 */
export function isInboxWorkspace(ws: Pick<Workspace, 'label'> | { label?: string | null }): boolean {
  const label = String(ws.label ?? '').trim().toLowerCase();
  if (!label) return false;
  if (
    label.startsWith('#0') ||
    label === 'inbox' ||
    label === 'dispatcher' ||
    label === 'router' ||
    label === '#0 inbox'
  ) {
    return true;
  }
  return /^#?0\b.*\b(?:inbox|dispatch|router)\b/.test(label);
}

/** True when `/machines` explicitly disables multi-machine tab creation. */
export function isMultiMachineExplicitlyDisabled(meta: MachinesMeta | null | undefined): boolean {
  if (!meta) return false;
  return meta.multi_machine_tabs === false || meta.capabilities?.multi_machine_tabs === false;
}

/**
 * True when the hub advertises multi-machine workspace listing and tab creation.
 *
 * Legacy hubs (`orcha@master`) return `{ machines: [{ name, reachable }] }` with
 * neither capability flags nor machine labels, and omit `machine` on `/workspaces`.
 * Gating on advertisement keeps the picker safely locked to MacBook (`local`) on
 * older hubs so a tap can never silently misroute to the wrong computer.
 */
export function advertisesMultiMachineTabs(
  machines: readonly Machine[],
  meta: MachinesMeta | null | undefined
): boolean {
  if (isMultiMachineExplicitlyDisabled(meta)) return false;
  if (machines.length <= 1) return false;
  if (
    meta?.multi_machine_tabs === true ||
    meta?.capabilities?.multi_machine_tabs === true ||
    meta?.features?.includes('multi_machine_tabs')
  ) {
    return true;
  }
  if (machines.some((m) => m.can_create_tabs === true || m.features?.includes('tabs'))) {
    return true;
  }
  // Multi-machine `/workspaces?machine=` and `/panes/create` shipped alongside
  // `/machines` machine labels (`a4853ea`).
  return machines.some((m) => typeof m.label === 'string' && m.label.trim().length > 0);
}

const DISPLAY_RANK: Record<string, number> = {
  MacBook: 0,
  'Mac mini': 1,
  Windows: 2,
};

/** Stable, human-friendly host order (MacBook, Mac mini, Windows, then alphabetical). */
export function orderedMachinesForPicker(machines: readonly Machine[]): Machine[] {
  const seen = new Set<string>();
  const unique: Machine[] = [];
  for (const m of machines) {
    if (!m.name || seen.has(m.name)) continue;
    seen.add(m.name);
    unique.push(m);
  }
  return unique.sort((a, b) => {
    const la = machineLabel(a.name, unique);
    const lb = machineLabel(b.name, unique);
    const ra = DISPLAY_RANK[la] ?? 9;
    const rb = DISPLAY_RANK[lb] ?? 9;
    return ra - rb || la.localeCompare(lb) || a.name.localeCompare(b.name);
  });
}

/**
 * Default target machine when opening `+ New Tab`.
 *
 * Always defaults to MacBook:
 * - On legacy hubs (picker gated off): `local` (which is the MacBook).
 * - On multi-machine hubs: whichever entry represents MacBook (`macbook`, or
 *   `local` when the hub itself is on the MacBook), falling back to `local`
 *   and then the first known host.
 */
export function defaultCreateMachine(
  machines: readonly Machine[],
  multiMachineSupported: boolean
): string {
  if (!multiMachineSupported) return LOCAL;
  const ordered = orderedMachinesForPicker(machines);
  const macbook = ordered.find(
    (m) =>
      m.name === 'macbook' ||
      m.label === 'macbook' ||
      machineLabel(m.name, ordered) === 'MacBook'
  );
  if (macbook) return macbook.name;
  if (ordered.some((m) => m.name === LOCAL)) return LOCAL;
  return ordered.find((m) => m.reachable)?.name ?? ordered[0]?.name ?? LOCAL;
}

export type ValidatedWorkspacesResult =
  | {
      ok: true;
      machine: string;
      confirmedMultiMachine: boolean;
      workspaces: Workspace[];
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validates a `GET /workspaces` response against the host we asked for and strips
 * protected `#0 Inbox` workspaces. Fails closed on any missing or mismatched host
 * when an explicit `requestedMachine` was queried.
 */
export function validateWorkspacesResponse(
  res: WorkspacesResponse | null | undefined,
  requestedMachine: string | undefined,
  machines: readonly Machine[]
): ValidatedWorkspacesResult {
  const rawList = Array.isArray(res?.workspaces) ? res.workspaces : [];
  const echoed = typeof res?.machine === 'string' ? res.machine.trim() : '';

  if (requestedMachine) {
    if (!echoed) {
      return {
        ok: false,
        error: `This bridge did not confirm workspaces for ${machineLabel(requestedMachine, machines)}.`,
      };
    }
    if (echoed !== requestedMachine) {
      return {
        ok: false,
        error: `Bridge answered for ${machineLabel(echoed, machines)} instead of ${machineLabel(requestedMachine, machines)}.`,
      };
    }
    for (const ws of rawList) {
      const wsMachine = typeof ws.machine === 'string' ? ws.machine.trim() : '';
      if (wsMachine && wsMachine !== requestedMachine) {
        return {
          ok: false,
          error: `Workspace list for ${machineLabel(requestedMachine, machines)} contained an entry for ${machineLabel(wsMachine, machines)}.`,
        };
      }
    }
    const workspaces = rawList
      .filter((ws) => Boolean(ws.workspace_id) && !isInboxWorkspace(ws))
      .map((ws) => ({ ...ws, machine: requestedMachine }));
    return {
      ok: true,
      machine: requestedMachine,
      confirmedMultiMachine: true,
      workspaces,
    };
  }

  const confirmedMultiMachine = echoed.length > 0;
  const effectiveMachine = confirmedMultiMachine ? echoed : LOCAL;
  const workspaces = rawList
    .filter((ws) => Boolean(ws.workspace_id) && !isInboxWorkspace(ws))
    .map((ws) => ({ ...ws, machine: ws.machine?.trim() || effectiveMachine }));

  return {
    ok: true,
    machine: effectiveMachine,
    confirmedMultiMachine,
    workspaces,
  };
}

export type ValidatedCreatedPaneResult =
  | { ok: true; paneId: string }
  | { ok: false; error: string };

/**
 * Asserts that `POST /panes/create` returned the machine-qualified `pane_id`
 * contract (`machines.mjs:590,605`): bare `wX:pY` for `local`, and
 * `<machine>/<pane>` for any remote machine. Refuses silent misroutes.
 */
export function validateCreatedPane(
  created: Partial<CreatedPane> | null | undefined,
  expectedMachine: string,
  machines: readonly Machine[]
): ValidatedCreatedPaneResult {
  const paneId = typeof created?.pane_id === 'string' ? created.pane_id.trim() : '';
  if (!paneId) {
    return { ok: false, error: 'Bridge returned no pane_id for the new tab.' };
  }

  const reportedMachine = typeof created?.machine === 'string' ? created.machine.trim() : '';
  const idMachine = machineForPaneId(paneId);

  if (expectedMachine === LOCAL) {
    if (idMachine !== LOCAL || (reportedMachine && reportedMachine !== LOCAL)) {
      return {
        ok: false,
        error: `Expected a tab on ${machineLabel(LOCAL, machines)}, but bridge returned ${paneId}.`,
      };
    }
    return { ok: true, paneId };
  }

  const expectedPrefix = `${expectedMachine}/`;
  const bareSuffix = paneId.startsWith(expectedPrefix) ? paneId.slice(expectedPrefix.length) : '';
  if (
    idMachine !== expectedMachine ||
    !bareSuffix ||
    (reportedMachine && reportedMachine !== expectedMachine)
  ) {
    return {
      ok: false,
      error: `Expected a tab on ${machineLabel(expectedMachine, machines)}, but bridge returned ${paneId}.`,
    };
  }

  return { ok: true, paneId };
}

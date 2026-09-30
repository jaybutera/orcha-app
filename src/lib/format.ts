// Time strings and status vocabulary. Sections 4 and 9.

import type { TaskCounts } from './types';

/** "just now" / "N min ago" / "N h ago" / "6 Sep". Never a raw ISO string. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const secs = Math.max(0, Math.round((now - t) / 1000));
  if (secs < 60) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** "resets in 2h 5m", or "resets in 3d 4h" once 24 h or more remain. */
export function resetsIn(iso: string | null, now: number = Date.now()): string {
  if (!iso) return 'reset time unavailable';
  const ms = Date.parse(iso) - now;
  if (Number.isNaN(ms)) return 'reset time unavailable';
  if (ms <= 0) return 'reset due';
  const totalHours = Math.floor(ms / 3_600_000);
  if (totalHours >= 24) return `resets in ${Math.floor(totalHours / 24)}d ${totalHours % 24}h`;
  const minutes = Math.ceil((ms % 3_600_000) / 60_000);
  return `resets in ${totalHours ? `${totalHours}h ` : ''}${minutes}m`;
}

/** "started 43 min ago" style, with the leading verb supplied by the caller. */
export function since(iso: string, verb: string, now: number = Date.now()): string {
  const rel = relativeTime(iso, now);
  return rel === 'just now' ? `${verb} just now` : `${verb} ${rel}`;
}

/** Local HH:MM for event rows and time dividers. */
export function clockTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function dayKey(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t).toDateString();
}

export function dayLabel(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

// ---------- status vocabulary (section 4) ----------

export type Domain = 'project' | 'task' | 'pane' | 'live';
export type Glyph = 'filled' | 'hollow' | 'strike' | 'pulse' | 'check' | 'cross' | 'dash' | 'bang' | 'question' | 'slashed';

export interface StatusSpec {
  color: string;
  glyph: Glyph;
  label: string;
}

const PROJECT: Record<string, StatusSpec> = {
  active: { color: 'var(--c-live)', glyph: 'filled', label: 'Active' },
  dormant: { color: 'var(--c-muted)', glyph: 'hollow', label: 'Dormant' },
  dead: { color: 'var(--c-dead)', glyph: 'strike', label: 'Dead' },
};

const TASK: Record<string, StatusSpec> = {
  running: { color: 'var(--c-live)', glyph: 'pulse', label: 'Running' },
  queued: { color: 'var(--c-wait)', glyph: 'hollow', label: 'Queued' },
  done: { color: 'var(--c-done)', glyph: 'check', label: 'Done' },
  failed: { color: 'var(--c-alert)', glyph: 'cross', label: 'Failed' },
  abandoned: { color: 'var(--c-dead)', glyph: 'dash', label: 'Abandoned' },
};

const PANE: Record<string, StatusSpec> = {
  working: { color: 'var(--c-live)', glyph: 'pulse', label: 'Working' },
  idle: { color: 'var(--c-muted)', glyph: 'filled', label: 'Idle' },
  blocked: { color: 'var(--c-alert)', glyph: 'bang', label: 'Needs you' },
  done: { color: 'var(--c-done)', glyph: 'check', label: 'Finished' },
  unknown: { color: 'var(--c-dead)', glyph: 'question', label: 'No agent' },
  gone: { color: 'var(--c-dead)', glyph: 'slashed', label: 'Pane gone' },
  // Nothing has been read yet and the ref cannot be looked up in the pane list
  // either, so neither "Working" nor "No agent" is a claim the app can make.
  pending: { color: 'var(--c-muted)', glyph: 'hollow', label: 'Finding session' },
};

/**
 * The live vocabulary (section 4a): a task's ledger status crossed with what its
 * pane is actually doing. `running` here means the agent is genuinely working;
 * the three settled states are the cases the old UI reported as "Running".
 */
const LIVE: Record<string, StatusSpec> = {
  running: { color: 'var(--c-live)', glyph: 'pulse', label: 'Working' },
  blocked: { color: 'var(--c-alert)', glyph: 'bang', label: 'Needs you' },
  finished: { color: 'var(--c-done)', glyph: 'check', label: 'Agent finished' },
  stalled: { color: 'var(--c-wait)', glyph: 'dash', label: 'Stopped' },
  orphan: { color: 'var(--c-dead)', glyph: 'slashed', label: 'Session gone' },
  queued: { color: 'var(--c-wait)', glyph: 'hollow', label: 'Queued' },
  done: { color: 'var(--c-done)', glyph: 'check', label: 'Done' },
  failed: { color: 'var(--c-alert)', glyph: 'cross', label: 'Failed' },
  abandoned: { color: 'var(--c-dead)', glyph: 'dash', label: 'Abandoned' },
};

const FALLBACK: StatusSpec = { color: 'var(--c-dead)', glyph: 'question', label: 'Unknown' };

export function statusSpec(domain: Domain, value: string): StatusSpec {
  const table =
    domain === 'project' ? PROJECT : domain === 'task' ? TASK : domain === 'live' ? LIVE : PANE;
  return table[value] ?? FALLBACK;
}

/** The counts line: only non-zero counts, fixed order, joined with " · ". */
export function countsLine(counts: TaskCounts | undefined): string {
  const order: [keyof TaskCounts, string][] = [
    ['running', 'running'],
    ['queued', 'queued'],
    ['done', 'done'],
    ['failed', 'failed'],
    ['abandoned', 'abandoned'],
  ];
  const parts = order
    .filter(([k]) => (counts?.[k] ?? 0) > 0)
    .map(([k, word]) => `${counts?.[k]} ${word}`);
  return parts.length ? parts.join(' · ') : 'No tasks yet';
}

/**
 * The counts line with the ledger's running bucket split by what the panes say.
 * "1 running · 2 need review" instead of "3 running", so a card never claims
 * work is in flight when every one of its agents has stopped.
 *
 * A blocked agent gets "1 needs you" rather than joining the review figure. It
 * is the phrase the blocked row directly below already uses, and it is what
 * distinguishes an agent stopped at a question from one stopped for good.
 */
export function liveCountsLine(
  counts: (TaskCounts & { blocked?: number; needsReview: number }) | undefined
): string {
  const order: [keyof TaskCounts, string][] = [
    ['running', 'running'],
    ['queued', 'queued'],
    ['done', 'done'],
    ['failed', 'failed'],
    ['abandoned', 'abandoned'],
  ];
  const parts = order
    .filter(([k]) => (counts?.[k] ?? 0) > 0)
    .map(([k, word]) => `${counts?.[k]} ${word}`);
  const review = counts?.needsReview ?? 0;
  if (review > 0) parts.splice(1, 0, `${review} need${review === 1 ? 's' : ''} review`);
  // Ahead of the review figure, and of running: it is the one that wants doing.
  const blocked = counts?.blocked ?? 0;
  if (blocked > 0) parts.unshift(`${blocked} needs you`);
  return parts.length ? parts.join(' · ') : 'No tasks yet';
}

/** Pane ids inside orchestrator text become chips (section 5.4). */
export const PANE_ID_RE = /\bw[\w]+:p\d+\b/g;

/** The orchestrator prefixes some messages with an emoji the UI renders as a glyph. */
export function stripLeadingEmoji(text: string): string {
  return text.replace(/^\s*(?:[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{2705}\u{26A0}]️?\s*)+/u, '');
}

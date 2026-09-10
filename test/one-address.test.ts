// One address in Settings, and everything reached through it.
//
// The Settings sheet used to ask for two: a projtrack URL and a bridge URL.
// They were never two addresses. projtrack binds loopback and sends no CORS
// headers, so no browser has ever called it directly — the app asks for
// `/projtrack/*`, which projtrack itself 404s and the bridge proxies. The
// second field was a spec assumption (DESIGN.md 5.5, default port 8787) that
// the implementation had already outgrown, and its default was a value that
// could not work from a phone: it named the phone.
//
// These are here so a projtrack call cannot quietly acquire a second base again.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS, type Settings } from '../src/lib/settings';
import { bridge, chat, projtrack } from '../src/lib/api';

const AT: Settings = { ...DEFAULTS, bridgeUrl: 'https://orcha.example', token: 'tok' };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Records every URL asked for, answering each with an empty JSON object. */
function urlsAskedFor(): string[] {
  const seen: string[] = [];
  globalThis.fetch = vi.fn(async (url: unknown) => {
    seen.push(String(url));
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return seen;
}

describe('every call goes to the bridge', () => {
  it('sends projtrack reads to the bridge that proxies them', async () => {
    const seen = urlsAskedFor();
    await projtrack.summary(AT);
    await projtrack.project(AT, 5);
    expect(seen).toEqual([
      'https://orcha.example/projtrack/summary?status=all',
      'https://orcha.example/projtrack/projects/5',
    ]);
  });

  it('sends pane and chat reads to the same place', async () => {
    const seen = urlsAskedFor();
    await bridge.panes(AT);
    await chat.state(AT);
    expect(seen).toEqual(['https://orcha.example/panes', 'https://orcha.example/chat/state']);
  });

  it('never asks projtrack directly, on its own port or on loopback', async () => {
    const seen = urlsAskedFor();
    await projtrack.summary(AT);
    await projtrack.task(AT, 17);
    await bridge.machines(AT);
    expect(seen.every((u) => u.startsWith('https://orcha.example/'))).toBe(true);
    expect(seen.some((u) => u.includes('8787') || u.includes('127.0.0.1'))).toBe(false);
  });

  it('has one address to configure', () => {
    expect(Object.keys(DEFAULTS)).not.toContain('projtrackUrl');
  });
});

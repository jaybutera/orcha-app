<script lang="ts">
  import { onMount } from 'svelte';
  import { quotaUsage, type UsageSnapshot } from '../lib/api';
  import { app } from '../lib/store.svelte';
  let data = $state<UsageSnapshot | null>(null);
  let error = $state('');
  let busy = $state(false);
  async function refresh() {
    busy = true; error = '';
    try { data = await quotaUsage(app.settings); }
    catch { error = 'Usage unavailable. Check the bridge connection and try again.'; }
    finally { busy = false; }
  }
  const time = (s: string | null) => s ? new Date(s).toLocaleString() : 'Unknown';
  onMount(() => { void refresh(); });
</script>
<section aria-label="Subscription usage">
  <div class="heading"><h3>Subscription usage</h3><button onclick={refresh} disabled={busy}>{busy ? 'Checking…' : 'Refresh'}</button></div>
  {#if error}<p role="status">{error}</p>{/if}
  {#if data}
    <p>Automatic routing {data.routing?.enabled ? 'on' : 'off'} · applies to new work.</p>
    {#each Object.entries(data.providers) as [provider, value]}
      <h4>{provider === 'claude' ? 'Claude' : 'Codex'}</h4>
      {#each value.accounts as account}
        <p class="meta">Checked {time(account.observed_at)}{account.stale ? ' · stale' : ''}</p>
        {#each account.limits as limit}
          <p>{limit.name}{limit.model ? ` (${limit.model})` : ''}: <strong>{limit.remaining_percent ?? 'Unknown'}{limit.remaining_percent == null ? '' : '%'} remaining</strong><br/><span class="meta">Resets {time(limit.resets_at)}</span></p>
        {/each}
        <p class="meta">Paid extras: {account.extra_usage_enabled === false ? 'disabled' : account.extra_usage_enabled ? 'enabled — automatic admission held' : 'unknown — automatic admission held'}</p>
      {/each}
    {/each}
    {#each data.unavailable as item}<p>{item.provider}: {item.reason}</p>{/each}
    {#each Object.entries(data.routing?.decisions ?? {}) as [scope, decision]}
      <p><strong>{scope === 'root' ? 'Orchestrator' : 'New workers'}: {decision.blocked ? 'held' : decision.provider}</strong><br/>{decision.reason}</p>
    {/each}
    <p class="meta">Shared subscription usage includes activity outside Orcha. These percentages do not predict the cost of a task.</p>
  {/if}
</section>
<style>
  section { border-top: 1px solid var(--border, #444); padding-top: 16px; }
  .heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  h3, h4 { margin: 8px 0; } p { margin: 8px 0; font-size: 13px; line-height: 1.5; }
  .meta { opacity: .7; font-size: 12px; } button { padding: 6px 10px; }
</style>

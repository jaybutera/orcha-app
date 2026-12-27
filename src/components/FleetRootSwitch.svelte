<script lang="ts">
  // Top-level Fleet switcher: Sessions (default landing view) vs Projects.
  // Underline tab strip keeps primary navigation visually distinct from the
  // secondary pill SegmentedFilter inside each screen.
  import { app, type FleetRoot } from '../lib/store.svelte';

  let {
    value,
    onChange,
  }: {
    value: FleetRoot;
    onChange: (next: FleetRoot) => void;
  } = $props();
</script>

<div class="switch" role="tablist" aria-label="Fleet view">
  <button
    type="button"
    role="tab"
    class="tab"
    class:active={value === 'sessions'}
    aria-selected={value === 'sessions'}
    onclick={() => onChange('sessions')}
  >
    <span>Sessions</span>
    {#if app.needsAttention && value !== 'sessions'}
      <span class="dot" aria-label="Attention needed"></span>
    {/if}
  </button>
  <button
    type="button"
    role="tab"
    class="tab"
    class:active={value === 'projects'}
    aria-selected={value === 'projects'}
    onclick={() => onChange('projects')}
  >
    <span>Projects</span>
  </button>
</div>

<style>
  .switch {
    flex: none;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    padding: 0 var(--pad-screen);
    border-bottom: 1px solid var(--hairline);
  }
  .tab {
    position: relative;
    min-height: 44px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    font-size: 14px;
    font-weight: 600;
    color: var(--t-tertiary);
    transition: color var(--d-fast) var(--ease-out);
  }
  .tab.active {
    color: var(--t-primary);
  }
  .tab.active::after {
    content: '';
    position: absolute;
    left: 12px;
    right: 12px;
    bottom: -1px;
    height: 2px;
    border-radius: 2px 2px 0 0;
    background: var(--accent);
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--c-alert);
  }
</style>

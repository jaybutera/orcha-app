<script lang="ts">
  // Esc sends keys:["Escape"]; 1/2/3 send text with no Enter, because Claude
  // Code dialogs select on the digit; Enter sends keys:["Enter"] (section 5.3a).
  // The expandable "More" row adds terminal/TUI control keys (Ctrl+C, Tab,
  // Shift+Tab, arrows, y/n) for AGY, Codex, and plain shell panes.
  let {
    onKey,
    onText,
    disabled = false,
    alertDigits = false,
  }: {
    onKey: (key: string) => void;
    onText: (text: string) => void;
    disabled?: boolean;
    alertDigits?: boolean;
  } = $props();

  let expanded = $state(false);
</script>

<div class="wrap">
  <div class="keys">
    <button class="chip" {disabled} onclick={() => onKey('Escape')}>Esc</button>
    <span class="group" class:alert={alertDigits}>
      {#each ['1', '2', '3'] as d (d)}
        <button class="chip digit" {disabled} onclick={() => onText(d)}>{d}</button>
      {/each}
    </span>
    <button class="chip" {disabled} onclick={() => onKey('Enter')}>Enter</button>
    <button
      class="chip toggle"
      class:on={expanded}
      type="button"
      aria-expanded={expanded}
      aria-label="More terminal keys"
      onclick={() => (expanded = !expanded)}
    >
      {expanded ? 'Less' : 'Keys'}
    </button>
  </div>

  {#if expanded}
    <div class="keys extra">
      <button class="chip warn" {disabled} onclick={() => onKey('ctrl+c')}>Ctrl+C</button>
      <button class="chip" {disabled} onclick={() => onKey('tab')}>Tab</button>
      <button class="chip" {disabled} onclick={() => onKey('shift+tab')}>⇧Tab</button>
      <button class="chip" {disabled} onclick={() => onKey('up')} aria-label="Up arrow">↑</button>
      <button class="chip" {disabled} onclick={() => onKey('down')} aria-label="Down arrow">↓</button>
      <button class="chip" {disabled} onclick={() => onText('y')}>y</button>
      <button class="chip" {disabled} onclick={() => onText('n')}>n</button>
    </div>
  {/if}
</div>

<style>
  .wrap {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .keys {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 0 4px;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .keys::-webkit-scrollbar {
    display: none;
  }
  .extra {
    padding-top: 2px;
  }
  .group {
    display: flex;
    gap: 6px;
  }
  .chip {
    flex: none;
    min-width: 44px;
    min-height: 36px;
    padding: 0 12px;
    border-radius: var(--r-chip);
    background: var(--surface);
    border: 1px solid var(--hairline);
    color: var(--t-secondary);
    font-size: 13px;
    font-weight: 600;
    transition:
      background var(--d-fast) var(--ease-out),
      color var(--d-fast) var(--ease-out),
      border-color var(--d-fast) var(--ease-out);
  }
  .chip:active:not(:disabled) {
    background: var(--surface-2);
  }
  .chip:disabled {
    opacity: 0.45;
  }
  .chip.toggle {
    margin-left: auto;
    color: var(--t-tertiary);
  }
  .chip.toggle.on {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  }
  .chip.warn {
    color: var(--c-alert);
  }
  /* When the pane is blocked the digits read as the way out (section 5.3a). */
  .group.alert .digit {
    color: var(--c-alert);
    border-color: color-mix(in srgb, var(--c-alert) 45%, transparent);
  }
</style>

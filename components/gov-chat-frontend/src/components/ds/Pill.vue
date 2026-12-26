<template>
  <span class="ds-pill" :class="`ds-pill--${variant}`" :data-state="variant">
    <span v-if="$slots.default" class="ds-pill__label"><slot /></span>
    <!-- trailing controls (icons, remove buttons) stay beside the label:
         inside it they would be clipped when the label ellipsizes. -->
    <span v-if="$slots.suffix" class="ds-pill__suffix"><slot name="suffix" /></span>
  </span>
</template>

<script>
const VARIANTS = ['accent', 'success', 'warning', 'danger', 'info', 'neutral'];

export default {
  name: 'DsPill',
  props: {
    variant: {
      type: String,
      default: 'accent',
      validator: (v) => VARIANTS.includes(v)
    }
  }
};
</script>

<style scoped>
.ds-pill {
  font-family: var(--font-mono);
  font-size: 0.7rem;
  font-weight: 600;
  padding: 3px 10px;
  border-radius: 100px;
  letter-spacing: 0.02em;
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
  white-space: nowrap;
  line-height: 1.4;
  /* #3196 — the chip owns its containment. A nowrap inline-flex root with
     no cap is pushed past its container in any flex row that cannot wrap;
     the overflow is the load-bearing half (it zeroes the chip's automatic
     minimum size, so the nowrap label can shrink), the max-width is the
     hard limit on top. */
  max-width: 100%;
  overflow: hidden;
}

/* The ellipsis needs its own element inside the capped chip. */
.ds-pill__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Trailing controls (icons, remove buttons) sit beside the ellipsizing
   label, never inside it: they keep the pill's flex gap and centering and
   stay visible when the label truncates. */
.ds-pill__suffix {
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
  flex-shrink: 0;
}

.ds-pill--accent {
  background: var(--accent-muted);
  color: var(--accent);
}

.ds-pill--success {
  background: var(--success-bg);
  color: var(--success);
}

.ds-pill--warning {
  background: var(--warning-bg);
  color: var(--warning);
}

.ds-pill--danger {
  background: var(--danger-bg);
  color: var(--danger);
}

.ds-pill--info {
  background: var(--info-bg);
  color: var(--info);
}

/* NEUTRAL (2026-09-09): unemphasized status — used by the PII resolved list
   for Redacted items (black per David's action-color spec). Token-based. */
.ds-pill--neutral {
  background: var(--surface-variant, var(--surface));
  color: var(--fg);
  box-shadow: inset 0 0 0 1px var(--border);
}
</style>

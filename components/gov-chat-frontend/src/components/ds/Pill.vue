<template>
  <span class="ds-pill" :class="`ds-pill--${variant}`" :data-state="variant">
    <span v-if="$slots.default" ref="label" class="ds-pill__label"><slot /></span>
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
  },
  mounted() {
    this.syncLabelTitle();
    // A slotted child can update its own text without re-rendering DsPill;
    // observe the label subtree so the fallback title stays current.
    if (typeof MutationObserver !== 'undefined') {
      this.labelObserver = new MutationObserver(() => this.syncLabelTitle());
      this.labelObserver.observe(this.$el, { childList: true, subtree: true, characterData: true });
    }
  },
  updated() {
    this.syncLabelTitle();
  },
  beforeUnmount() {
    if (this.labelObserver) {
      this.labelObserver.disconnect();
      this.labelObserver = null;
    }
  },
  methods: {
    /** #3196 — the label ellipsizes when the pill is capped, so its full text
     *  must stay reachable on hover. A title supplied by the consumer (on the
     *  pill root or on a slotted element) is kept; otherwise the label mirrors
     *  its text as a native tooltip. */
    syncLabelTitle() {
      const label = this.$refs.label;
      if (!label) return;
      label.removeAttribute('title');
      const hasExplicitTitle = Boolean(this.$attrs.title) || Boolean(this.$el.querySelector('[title]'));
      if (hasExplicitTitle) return;
      const text = (label.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) label.setAttribute('title', text);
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
  /* #3196 — the chip owns its containment. The label ellipsizes inside the
     cap; the root itself does not clip (a root overflow: hidden cuts the
     focus ring of the controls in the suffix slot) and min-width: 0 lets
     the pill shrink inside a flex row. */
  max-width: 100%;
  min-width: 0;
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

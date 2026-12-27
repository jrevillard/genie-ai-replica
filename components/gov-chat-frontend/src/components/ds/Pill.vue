<template>
  <span
    class="ds-pill"
    :class="`ds-pill--${variant}`"
    :data-state="variant"
    @mouseenter="onMouseEnter"
    @mouseleave="onMouseLeave"
  >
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
  created() {
    this.hovered = false;
  },
  updated() {
    // Keep a fallback title set while hovered in sync with slot updates.
    if (this.hovered) this.syncLabelTitle();
  },
  methods: {
    onMouseEnter() {
      this.hovered = true;
      this.syncLabelTitle();
    },
    onMouseLeave() {
      this.hovered = false;
      // The fallback lives only while the pointer is on the pill: a title left
      // behind would go stale when the text or the layout changes.
      this.clearLabelTitle();
    },
    /** #3196 — the label ellipsizes when the pill is capped, so a TRUNCATED
     *  label exposes its full text on hover. Runs on hover (and on updates
     *  while hovered) so it reads the current text and layout; a label that
     *  is not actually clipped gets no title, so an ancestor's tooltip is
     *  not shadowed. The probe compares two integers, so a sub-pixel
     *  overflow is not seen. A title the caller put on the pill root is
     *  ADDED to the label text, never replaced (unless one already contains
     *  the other, when the containing one is shown alone): it may explain
     *  something other than the label, and neither the hidden tail nor the
     *  explanation may be lost. A slotted element's own title stays on that
     *  element and shadows the label's over it, so it must carry the full
     *  label text for the tail to stay reachable there. */
    syncLabelTitle() {
      const label = this.$refs.label;
      if (!label) return;
      if (label.scrollWidth <= label.clientWidth) {
        this.clearLabelTitle();
        return;
      }
      const text = (label.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) {
        this.clearLabelTitle();
        return;
      }
      const rootTitle = String(this.$attrs.title || '')
        .replace(/\s+/g, ' ')
        .trim();
      let title = text;
      if (rootTitle && !text.includes(rootTitle)) {
        title = rootTitle.includes(text) ? rootTitle : `${text} — ${rootTitle}`;
      }
      if (label.getAttribute('title') !== title) label.setAttribute('title', title);
    },
    clearLabelTitle() {
      const label = this.$refs.label;
      if (label && label.hasAttribute('title')) label.removeAttribute('title');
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
     the pill shrink inside a flex row. The cap is relative to the pill's
     container: a container that is a flex item and is sized from its own
     content must itself be allowed to shrink (min-width: 0) for the cap
     to bite. */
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

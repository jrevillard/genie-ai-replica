<!--
  DsInfoTip.vue — the ⓘ information icon (David, 2026-09-06): every domain
  term in the UI gets one, with a one-paragraph plain-language explanation
  fed from the i18n glossary (never a docs link as the first resort). An
  optional href adds a "read more" link INSIDE the bubble — after the
  explanation, never instead of it.
  Hover OR keyboard-focus reveals the tip. Click toggles a pinned state
  for touch/pointer-free use; a mousedown anywhere else unpins.
  #2256: the bubble TELEPORTS to document.body and positions itself FIXED
  from the icon's rect, clamped to the viewport — an ancestor overflow pane
  (bounded scroll containers, dialogs, wizard rails) can no longer clip it,
  and a tip near any screen edge stays fully visible. With no room above,
  it flips below the icon and says so (data-placement). While open it
  repositions on scroll and resize. The teleported bubble is not a DOM
  descendant, so leaving the icon schedules a short close — entering the
  bubble cancels it (the hover survives the teleport gap). The bubble's
  z-index sits above the dialogs (DsModal is 10000).
-->
<template>
  <span class="ds-infotip" @mouseenter="onEnter" @mouseleave="onLeave">
    <button
      type="button"
      class="ds-infotip__icon"
      :aria-label="label"
      :aria-expanded="open ? 'true' : 'false'"
      @click.stop.prevent="toggle"
      @focus="focused = true"
      @blur="focused = false"
      @keydown.escape="pinned = false"
    >
      ⓘ
    </button>
    <Teleport to="body">
      <span
        v-if="open"
        ref="bubble"
        class="ds-infotip__bubble"
        role="tooltip"
        :data-placement="placement"
        :style="bubbleStyle"
        @mouseenter="onEnter"
        @mouseleave="onLeave"
        @mousedown.stop
        @click.stop
      >
        {{ text }}
        <a v-if="href" class="ds-infotip__link" :href="href" target="_blank" rel="noopener noreferrer">{{
          linkLabel || href
        }}</a>
      </span>
    </Teleport>
  </span>
</template>

<script>
/** The gap between icon and bubble (px). */
const GAP = 6;
/** The viewport margin the bubble never crosses (px). */
const MARGIN = 8;
/** The bubble's CSS width (px) — the fallback when jsdom reports zero. */
const BUBBLE_WIDTH = 300;
/** How long the pointer may travel the teleport gap before close (ms). */
const CLOSE_DELAY_MS = 180;

export default {
  name: 'DsInfoTip',
  props: {
    /** The plain-language explanation (from the i18n glossary). */
    text: { type: String, required: true },
    /** Accessible label for the icon itself (e.g. "What is Frontmatter?"). */
    label: { type: String, default: 'More information' },
    /** Optional "read more" link rendered inside the bubble, after the text. */
    href: { type: String, default: '' },
    /** Anchor text for the href link (defaults to the raw URL). */
    linkLabel: { type: String, default: '' }
  },
  data() {
    return { hovered: false, focused: false, pinned: false, placement: 'above', bubbleStyle: {} };
  },
  computed: {
    open() {
      return this.hovered || this.focused || this.pinned;
    }
  },
  watch: {
    open(v) {
      if (v) {
        // the bubble renders on this tick; measure on the next
        this.$nextTick(() => {
          this.positionBubble();
          this.addViewportListeners();
        });
      } else {
        this.removeViewportListeners();
      }
    }
  },
  mounted() {
    this._onDocMouseDown = (e) => {
      if (this.pinned && !this.$el.contains(e.target)) this.pinned = false;
    };
    document.addEventListener('mousedown', this._onDocMouseDown);
    // scroll fires on the scrolling element and does not bubble; capture
    // catches every scroll container the tip may live in
    this._onViewport = () => {
      if (this._raf) return;
      const raf = window.requestAnimationFrame || ((cb) => setTimeout(cb, 16));
      this._raf = raf(() => {
        this._raf = null;
        if (this.open) this.positionBubble();
      });
    };
  },
  beforeUnmount() {
    document.removeEventListener('mousedown', this._onDocMouseDown);
    this.removeViewportListeners();
    this.cancelClose();
  },
  methods: {
    toggle() {
      this.pinned = !this.pinned;
    },
    onEnter() {
      this.cancelClose();
      this.hovered = true;
    },
    onLeave() {
      this.cancelClose();
      // the bubble is teleported — not a DOM descendant — so leaving the
      // icon region may be the pointer travelling toward the bubble
      this._closeTimer = setTimeout(() => {
        this.hovered = false;
      }, CLOSE_DELAY_MS);
    },
    cancelClose() {
      if (this._closeTimer) {
        clearTimeout(this._closeTimer);
        this._closeTimer = null;
      }
    },
    positionBubble() {
      const icon = this.$el && this.$el.querySelector('.ds-infotip__icon');
      const bubble = this.$refs.bubble;
      if (!icon || !bubble) return;
      const r = icon.getBoundingClientRect();
      const b = bubble.getBoundingClientRect();
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      const w = b.width || BUBBLE_WIDTH;
      const h = b.height || 0;
      let left = r.left + r.width / 2 - w / 2;
      left = Math.max(MARGIN, Math.min(left, vw - w - MARGIN));
      let placement = 'above';
      let top = r.top - GAP - h;
      if (top < MARGIN) {
        placement = 'below';
        top = r.bottom + GAP;
      }
      // never run off the bottom edge either (a tall bubble on a short
      // viewport is pinned to the top margin — best effort)
      top = Math.max(MARGIN, Math.min(top, vh - h - MARGIN));
      this.placement = placement;
      this.bubbleStyle = {
        position: 'fixed',
        top: `${Math.round(top)}px`,
        left: `${Math.round(left)}px`
      };
    },
    addViewportListeners() {
      window.addEventListener('resize', this._onViewport);
      document.addEventListener('scroll', this._onViewport, true);
    },
    removeViewportListeners() {
      window.removeEventListener('resize', this._onViewport);
      document.removeEventListener('scroll', this._onViewport, true);
    }
  }
};
</script>

<style scoped>
.ds-infotip {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.ds-infotip__icon {
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: help;
  font: inherit;
  font-size: var(--text-sm);
  padding: 0 var(--space-xs);
  line-height: 1;
}
.ds-infotip__icon:hover,
.ds-infotip__icon:focus {
  color: var(--accent);
}
.ds-infotip__bubble {
  /* positioned inline (position:fixed + top/left) by positionBubble() —
     never relative to an ancestor, so an ancestor overflow pane cannot
     clip it (#2256) */
  width: 300px;
  padding: var(--space-sm);
  background: var(--surface);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
  font-size: var(--text-xs);
  font-weight: 400;
  line-height: 1.5;
  z-index: 10001; /* above the dialogs — DsModal is 10000 */
  white-space: normal;
  text-align: left;
}
.ds-infotip__link {
  display: block;
  margin-top: var(--space-xs);
  color: var(--accent);
  text-decoration: underline;
}
</style>

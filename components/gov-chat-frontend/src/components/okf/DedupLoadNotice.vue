<template>
  <!-- #2694 — the dedup scan's load evidence grade, rendered the same way on
    BOTH surfaces that show the ONE scan (the editor's DedupPanel and the
    Validate step's bulk-duplicate card): the scan read fewer rows than the
    repository holds, so a duplicate it never saw is not proven absent. -->
  <p v-if="!loadComplete" data-test-id="okf-dedup-load-partial" class="okf-dedup-load-notice">
    {{
      translate(
        'okf.editor.dedup.loadPartial',
        'The scan did not cover every row of the repository — some rows were never checked.'
      )
    }}
  </p>
</template>

<script>
import translateMixin from '../../mixins/translateMixin';

export default {
  name: 'DedupLoadNotice',
  mixins: [translateMixin],
  props: {
    loadComplete: { type: Boolean, default: true }
  }
};
</script>

<style scoped>
.okf-dedup-load-notice {
  margin: var(--space-sm) 0 0;
  padding: var(--space-sm) var(--space-md);
  background: var(--warning-bg);
  color: var(--fg);
  border-radius: var(--radius-sm);
}
</style>

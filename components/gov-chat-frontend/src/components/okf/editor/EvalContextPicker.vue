<!--
  EvalContextPicker.vue — WHICH evaluation context a suite or benchmark is
  minted FOR (OKF Testing Lab, #2061 phase 4 / E-5).

  WHY THIS EXISTS (2026-11-24): the Lab's generate actions had no context
  affordance, so every suite was minted against the whole deployment — the
  numbers answered "does routing work here", never "does this group's scope
  hold". The evaluation-context engine (phase 1-3) was live and unreachable
  from the dialog; this is the control that reaches it.

  WHAT IT IS NOT: it does not decide anything. It names a context; the
  server resolves the carrier, mints the suite for it, and pairs the run
  with it. The empty choice is the OPEN context — the deployment's default
  posture — which is what the Lab did before contexts existed, and it stays
  the default so nothing changes silently.

  THE LABEL says what the operator is about to measure: the context's name,
  its VERSION and how many repositories it reaches. A name alone ("scope-a")
  says nothing about what the run will cover.
-->
<template>
  <div class="okf-evalctx-picker">
    <label class="okf-evalctx-picker__label" :for="inputId">
      {{ translate('okf.testingLab.contexts.pickerLabel', 'Evaluation context') }}
    </label>
    <DsSelect
      :id="inputId"
      :model-value="modelValue"
      size="sm"
      :disabled="disabled"
      :placeholder="translate('okf.testingLab.contexts.pickerNone', 'No context — the whole deployment')"
      @update:model-value="onPick($event)"
    >
      <option v-for="c in contexts" :key="c._key" :value="c._key">{{ label(c) }}</option>
    </DsSelect>
    <DsInfoTip
      :text="
        translate(
          'okf.testingLab.tips.contextPicker',
          'Names the evaluation context (the frozen principal) the next suite is minted FOR. A suite minted for a context is measured over that principal scope — never over the whole deployment. Empty = the open context.'
        )
      "
    />
    <p v-if="error" class="okf-evalctx-picker__error" role="alert">{{ error }}</p>
  </div>
</template>

<script>
import DsSelect from '@/components/ds/Select.vue';
import DsInfoTip from '@/components/ds/InfoTip.vue';
import evalContextSurfaceMixin from '@/mixins/evalContextSurfaceMixin';
import translateMixin from '@/mixins/translateMixin';
import evalContextService from '@/services/evalContextService';

export default {
  name: 'EvalContextPicker',
  components: {
    DsInfoTip,
    DsSelect
  },
  mixins: [evalContextSurfaceMixin, translateMixin],
  props: {
    modelValue: {
      type: String,
      default: ''
    },
    disabled: {
      type: Boolean,
      default: false
    },
    inputId: {
      type: String,
      default: 'okf-evalctx-picker'
    }
  },
  emits: ['update:modelValue', 'carrier'],
  data() {
    return {
      contexts: [],
      error: ''
    };
  },
  async mounted() {
    await this.load();
  },
  methods: {
    async load() {
      this.error = '';
      try {
        this.contexts = await evalContextService.listContexts();
        this.emitCarrier();
      } catch (err) {
        this.error = this.errorText(err, 'the contexts could not be read');
      }
    },

    /** #2202 — the CARRIER of the selected context, as repository ids. The
     *  picker already holds the catalogue; the consumer (the RAGAS repo
     *  picker) needs the ids to say "this repository is not in this
     *  context's carrier" — the reach facts expose only the count, and a
     *  pick outside the carrier is not measured at all (the server
     *  REPLACES the caller's picks with the carrier's). */
    emitCarrier() {
      const selected = this.contexts.find((c) => c && c._key === this.modelValue);
      this.$emit('carrier', selected ? this.contextCarrierIds(selected) : []);
    },
    onPick(value) {
      this.$emit('update:modelValue', value);
      // The carrier of the NEW selection — the ids, not the old ones.
      const selected = this.contexts.find((c) => c && c._key === value);
      this.$emit('carrier', selected ? this.contextCarrierIds(selected) : []);
    },

    /** "ministry-a readers — v2 · 13 repositories": the name, the version
     *  and the reach — the SAME derivation the binding badge uses, so the
     *  two surfaces cannot disagree. */
    label(c) {
      const reach = this.contextReach(c);
      return `${c.name} — v${reach.version} · ${reach.repos} ${this.translate('okf.testingLab.contexts.reposShort', 'repos')}`;
    }
  }
};
</script>

<style scoped>
.okf-evalctx-picker {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.okf-evalctx-picker__label {
  font-size: 0.78rem;
  font-weight: 600;
}

.okf-evalctx-picker__error {
  margin: 0;
  font-size: 0.75rem;
  color: var(--danger);
}
</style>

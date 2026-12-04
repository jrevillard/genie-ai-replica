/**
 * The frontmatter field vocabulary shared by every editor surface that
 * renders a repository's scope — the Testing Lab's head panel and the
 * steal matrix's drawer (#2332 /simplify: the panel had a byte-identical
 * copy of the dialog's table AND normalizer; a field added to one silently
 * missed the other). ONE table, one normalizer, both consumers.
 */
export const SCOPE_FIELDS = [
  { key: 'topic', labelKey: 'okf.frontmatter.field.topic', label: 'Topics' },
  { key: 'entity', labelKey: 'okf.frontmatter.field.entity', label: 'Entities' },
  { key: 'keyword', labelKey: 'okf.frontmatter.field.keyword', label: 'Keywords' },
  { key: 'scope', labelKey: 'okf.frontmatter.field.scope', label: 'Scope' },
  { key: 'forbidden', labelKey: 'okf.frontmatter.field.forbidden', label: 'Not about' }
];

/**
 * The list rendering of a frontmatter doc over SCOPE_FIELDS — label
 * translated per field, values normalized to a string array.
 */
export function fieldsOf(fm, translate) {
  const doc = fm || {};
  return SCOPE_FIELDS.map((f) => ({
    ...f,
    label: translate(f.labelKey, f.label),
    values: Array.isArray(doc[f.key]) ? doc[f.key] : doc[f.key] ? [String(doc[f.key])] : []
  }));
}

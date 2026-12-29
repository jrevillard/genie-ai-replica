import DsPill from '@/components/ds/Pill.vue';

const { consumerOffences } = require('./consumerScan');

// The shared consumer-contract reader (#3223) has ONE proof suite — this one
// (#3237, on the cssSource owner-suite precedent #3225). Every DS gate runs
// this reader over its own component, so a parser regression would weaken
// every gate at once; the reader mechanics are pinned HERE, once, through
// the richest real configuration (DsPill, all four of its tag spellings, the
// empty-content offence on). A gate spec keeps only what is genuinely its
// own: its tree walk + canary file and its configuration pins — DsStatusTag:
// the `small` refusal, its tag spellings and the computed-variant reach
// (#3232); DsPill: the empty-pill wiring pin and its tag spellings (#3221).

describe('consumerOffences', () => {
  // The reader is exercised through one real gate configuration: DsPill's.
  // The empty-content offence is part of that configuration and is pinned
  // load-bearing in its own describe; the other cases carry slot content so
  // the offence stays out of their verdicts.
  const PILL_SPELLINGS = ['DsPill', 'ds-pill', 'dsPill', 'Ds-Pill'];
  // The same scan over other tag spellings (a colon-namespaced name, a
  // component named like a void element) passes its own spellings.
  const scan = (body, spellings = PILL_SPELLINGS) =>
    consumerOffences(`<template><div>${body}</div></template>`, DsPill, spellings, { emptyContent: true }).flatMap(
      ([, what]) => what
    );

  describe('variant readings', () => {
    test('a static undeclared variant is named as written, in either quote style', () => {
      expect(scan('<DsPill variant="secondary">x</DsPill>')).toEqual(['variant="secondary"']);
      // a single-quoted value is read like a double-quoted one
      expect(scan("<DsPill variant='warn'>x</DsPill>")).toEqual(['variant="warn"']);
      // a static value is read as written: quotes are part of it
      expect(scan('<DsPill variant="\'success\'">x</DsPill>')).toEqual(['variant="\'success\'"']);
    });

    test('a bound expression that is one literal names the same spelling, whatever its text holds', () => {
      expect(scan('<DsPill v-bind:variant="\'oops\'">x</DsPill>')).toEqual(['variant="oops"']);
      expect(scan('<DsPill :variant="`warn`">x</DsPill>')).toEqual(['variant="warn"']);
      expect(scan('<DsPill :variant="\'in-review\'">x</DsPill>')).toEqual(['variant="in-review"']);
    });

    test('every string literal the expression can return is read (#3221)', () => {
      // a ternary arm, a ?? / || / && fallback, a nested ternary — an
      // undeclared variant computed in the template is as unstyled as a
      // static one
      expect(scan("<DsPill :variant=\"serving ? 'succes' : 'warning'\">x</DsPill>")).toEqual(['variant="succes"']);
      expect(scan("<DsPill :variant=\"row.x ? 'good' : 'warn'\">x</DsPill>")).toEqual([
        'variant="good"',
        'variant="warn"'
      ]);
      expect(scan('<DsPill :variant="row.kind ?? \'strict\'">x</DsPill>')).toEqual(['variant="strict"']);
      expect(scan('<DsPill :variant="ready || \'oops\'">x</DsPill>')).toEqual(['variant="oops"']);
      expect(scan('<DsPill :variant="ready && \'oops\'">x</DsPill>')).toEqual(['variant="oops"']);
      expect(scan("<DsPill :variant=\"a ? 'success' : b ? 'info' : 'oops'\">x</DsPill>")).toEqual(['variant="oops"']);
    });

    test('a literal that is not a returned one stays out of the scan', () => {
      // a literal compared in the condition is not a returned one
      expect(scan("<DsPill :variant=\"label === 'what?' ? 'success' : 'warning'\">x</DsPill>")).toEqual([]);
      expect(scan("<DsPill :variant=\"translate('q:') === x ? 'success' : 'warning'\">x</DsPill>")).toEqual([]);
      // a literal handed to a helper belongs to the helper, not to this tag
      expect(scan('<DsPill :variant="variantFor(row.kind, x || \'strict\')">x</DsPill>')).toEqual([]);
    });

    test('an interpolated template is chosen at runtime and is not read', () => {
      expect(scan('<DsPill :variant="`warn-${kind}`">x</DsPill>')).toEqual([]);
      // a `${` inside a quoted literal is plain text, and the literal is read
      expect(scan('<DsPill :variant="\'cost ${n} USD\'">x</DsPill>')).toEqual(['variant="cost ${n} USD"']);
    });

    test('a variant a script helper computes stays outside the scan (documented limit #3221)', () => {
      // reading it needs a JS parser, a new declared dependency — the
      // documented conservative miss
      expect(scan('<DsPill :variant="confidenceVariant(score)">x</DsPill>')).toEqual([]);
    });

    test('a valueless variant attribute passes "" — undeclared (#3221)', () => {
      expect(scan('<DsPill variant>x</DsPill>')).toEqual(['variant=""']);
    });

    test('an escaped quote inside a bound literal does not end it early', () => {
      expect(scan("<DsPill :variant=\"cond ? 'success' : 'it\\'s'\">x</DsPill>")).toEqual(['variant="it\\\'s"']);
    });

    test('a declared spelling carries no offence', () => {
      expect(scan('<DsPill variant="success">x</DsPill>')).toEqual([]);
    });
  });

  test('the label text rides the default slot, in every attribute shape', () => {
    expect(scan('<DsPill label="RAGAS">x</DsPill>')).toEqual(['label attribute']);
    expect(scan("<DsPill :label=\"c.active ? 'a' : 'b'\">x</DsPill>")).toEqual(['label attribute']);
    expect(scan('<DsPill v-bind:label="\'a\'">x</DsPill>')).toEqual(['label attribute']);
  });

  describe('markup boundaries', () => {
    test("text inside another attribute's value is not this tag's markup (#3221)", () => {
      expect(scan('<DsPill variant="info" title="see label=foo">x</DsPill>')).toEqual([]);
      expect(scan('<DsPill :title="\'<DsPill variant=\\\'secondary\\\' />\'" variant="info">x</DsPill>')).toEqual([]);
    });

    test('a value ends at its quote — the escape belongs to the expression', () => {
      // HTML has no escape character, so a quoted value ends at its quote —
      // Vue's TOKENIZER reads it the same way. The escaped quote of a BOUND
      // value's expression belongs to the expression: the tokenizer accepts
      // the double-quoted spelling (the escaped quote stays inside the
      // expression) and rejects the single-quoted one outright (error 17),
      // and `it\'s` is invalid JavaScript in either spelling — so neither
      // markup compiles. The pin is about the READER: the value ends at its
      // quote, so the attribute that follows is read as an attribute.
      expect(scan('<DsPill :title="it\\\'s" variant="secondary">x</DsPill>')).toEqual(['variant="secondary"']);
      // the shape that discriminates: the escaped DOUBLE quote closes the
      // value in HTML, so the attribute after it is read — a reader that
      // honoured the escape would swallow it and report no offence.
      expect(scan('<DsPill :title="a\\" variant="secondary">x</DsPill>')).toEqual(['variant="secondary"']);
    });

    test('the variant survives a truncated attribute value (#3269)', () => {
      // HTML5 opens a value after an attribute NAME, and a name may follow
      // another attribute directly. The reader’s look-back refused it, ended
      // the tag at the `>` inside the value and LOST the `variant` after it —
      // a missed detection, not only a bogus one.
      expect(scan('<DsPill a="1"b="2>3" variant="bogus">x</DsPill>')).toEqual(['variant="bogus"']);
      // the padded `=` is legal too: the value is read, not lost
      expect(scan('<DsPill variant = "bogus">x</DsPill>')).toEqual(['variant="bogus"']);
    });

    test('a multi-line tag is read whole', () => {
      expect(scan('<DsPill\n  variant="secondary"\n  label="y">x</DsPill>')).toEqual([
        'variant="secondary"',
        'label attribute'
      ]);
    });

    test('a tag written inside a script string is not markup', () => {
      expect(scan('<script>const t = \'<DsPill label="x" />\';</script>')).toEqual([]);
    });

    test('a commented-out tag is not markup', () => {
      expect(scan('<!-- <DsPill variant="secondary" label="x" /> -->')).toEqual([]);
    });
  });

  describe('empty content (#3221)', () => {
    test('an element with no slot content is flagged', () => {
      expect(scan('<DsPill variant="info" />')).toEqual(['empty element (no slot content)']);
      expect(scan('<DsPill />')).toEqual(['empty element (no slot content)']);
      // whitespace-only slot content is no content either: Vue's compiler
      // condenses it away, so the pill renders empty. The verdict is a PAIR:
      // the parse attributes no text for a whitespace-only region, and
      // isEmptyElement tests the text with /\S/ — no single edit of either
      // guard turns this pin red, only the pair falling out of step does,
      // and that pair is what the gate reads
      expect(scan('<DsPill variant="info"> </DsPill>')).toEqual(['empty element (no slot content)']);
    });

    test('an attribute value holding the text <template> is not content', () => {
      expect(scan('<DsPill title="<template>" />')).toEqual(['empty element (no slot content)']);
    });

    test('a comment is not content — a comment-only element renders empty', () => {
      // These pins are kept green by cssSource's scanElements strip (it runs
      // before any element is matched); isEmptyElement's own strip is
      // defense-in-depth for the helper's standalone contract.
      expect(scan('<DsPill variant="info"><!-- todo --></DsPill>')).toEqual(['empty element (no slot content)']);
      // a commented-out <template> child is not content either
      expect(scan('<DsPill variant="info"><!-- <template #suffix>x</template> --></DsPill>')).toEqual([
        'empty element (no slot content)'
      ]);
    });

    test('interpolated text and a <template> child are content', () => {
      expect(scan('<DsPill variant="info">{{ label }}</DsPill>')).toEqual([]);
      expect(scan('<DsPill variant="info"><template #suffix>x</template></DsPill>')).toEqual([]);
      // a childless <template> child is content too — the element renders a
      // live slot template, so it never counts as empty
      expect(scan('<DsPill variant="info"><template></template></DsPill>')).toEqual([]);
    });

    test('a colon-namespaced element is read whole (#3256)', () => {
      // The reader's own tag grammar stopped at `:`, so `<svg:rect>` was
      // read as `svg` and its close tag never stripped: the element was
      // reported as carrying content when it carries none.
      expect(scan('<svg:rect></svg:rect>', ['svg:rect'])).toEqual(['empty element (no slot content)']);
    });

    test('a differently-cased close tag still closes the element (#3257)', () => {
      // Vue's parser matches a close tag against the open stack
      // case-insensitively: `<DsPill>…</dspill>` is a closed component.
      expect(scan('<DsPill variant="info"></dspill>')).toEqual(['empty element (no slot content)']);
    });

    test('the close of a void element is never content (#3257)', () => {
      // Vue ignores the close of a void tag: `<Link></link></Link>` gives
      // the component no child at all, so it renders empty.
      expect(scan('<Link></link></Link>', ['Link'])).toEqual(['empty element (no slot content)']);
      // the self-closing spelling is markup Vue REJECTS ("Invalid end tag"),
      // and the reader still reads it as content-free
      expect(scan('<Link></link/></Link>', ['Link'])).toEqual(['empty element (no slot content)']);
    });

    test('a close tag Vue drops is never content (#3262)', () => {
      // Vue drops the close of a void tag, and it drops an end tag that
      // matches no open element ("Invalid end tag"). Neither is a child, so
      // the element renders empty — the reader read them as content and
      // missed the offence.
      // `</LINK>` is no void name (Vue's `isVoidTag` is case-sensitive), so
      // it matches nothing here and is dropped
      expect(scan('<DsPill></LINK></DsPill>')).toEqual(['empty element (no slot content)']);
      // a void close written with attributes is dropped too — Vue ignores
      // the attributes on it and compiles the markup with no error at all
      expect(scan('<DsPill></link foo></DsPill>')).toEqual(['empty element (no slot content)']);
      // an end tag that matches no open element is dropped
      expect(scan('<DsPill></div></DsPill>')).toEqual(['empty element (no slot content)']);
    });

    test('a close tag that closes a CHILD is not content of its own (#3262)', () => {
      // the child element is content; its close tag is structure
      expect(scan('<DsPill><span></span></DsPill>')).toEqual([]);
      // and the empty child is empty in its own right
      expect(scan('<DsPill><span></span></DsPill>', ['span'])).toEqual(['empty element (no slot content)']);
    });
  });

  test('every spelling Vue resolves to the component is scanned (#3221)', () => {
    expect(scan('<ds-pill variant="secondary" label="x">y</ds-pill>')).toEqual([
      'variant="secondary"',
      'label attribute'
    ]);
    expect(scan('<dsPill variant="secondary">y</dsPill>')).toEqual(['variant="secondary"']);
    expect(scan('<Ds-Pill variant="secondary">y</Ds-Pill>')).toEqual(['variant="secondary"']);
  });
});

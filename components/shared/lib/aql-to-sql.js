const { logger } = require('./logger');

/**
 * The refusal raised when a query uses a shape the translator cannot
 * express faithfully. It is a TYPED error, and it carries the shape each
 * consumer's error middleware reads: the backend forwards `statusCode`
 * and `body` verbatim, okf-server reads `status` and `code` - so the
 * refusal reaches the client with the limitation named instead of as an
 * opaque 500 (the condition is permanent for that query — a retry cannot
 * help).
 */
class AqlUnsupportedShapeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AqlUnsupportedShapeError';
    this.statusCode = 400;
    this.body = { error: 'aql_unsupported_shape', message };
    this.status = 400;
    this.code = 'AQL_UNSUPPORTED_SHAPE';
  }
}

/**
 * Escape regex special characters in a string interpolated into a RegExp
 * source. Interpolated values are AQL identifiers (\w+ captures) today, so
 * metacharacters cannot appear in practice — this keeps the dynamic RegExp
 * construction crash-proof if that invariant ever changes.
 */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The clause types the SQL form cannot keep after a LIMIT (AQL applies the
 * clauses in the order they are written; SQL applies every FILTER before the
 * LIMIT). LET is absent on purpose: it is row-wise, so hoisting it into the
 * WITH clause returns the same rows.
 */
const AFTER_LIMIT_REFUSED = new Set(['FILTER', 'SORT', 'COLLECT', 'UPDATE', 'REMOVE', 'LIMIT']);

/**
 * AqlToSqlTranslator Class
 *
 * Translates ArangoDB AQL to ArcadeDB-compatible SQL with improved handling for:
 * - COLLECT and AGGREGATE clauses with proper GROUP BY.
 * - Correct SELECT variable usage (avoiding SELECT *).
 * - Proper LIMIT and OFFSET syntax.
 * - Accurate DATE function translations.
 * - Robust UPDATE and DELETE with RETURN clauses.
 * - Enhanced graph traversal with expand() for DOCUMENT.
 * - Nested FOR loops with JOINs.
 */
class AqlToSqlTranslator {
  constructor() {
    logger.info('AqlToSqlTranslator initialized.');
    this.functionMap = {
      DATE_TIMESTAMP: 'date',
      TO_NUMBER: 'toFloat',
      LOWER: 'lower',
      LIKE: 'like',
      HAS: (args) => {
        this._requireArgs(args, 2, 'HAS');
        const field = args[1].replace(/['"]/g, '');
        return `(${args[0]}.${field} IS NOT NULL AND ${args[0]}.${field} != {})`;
      },
      CONCAT: 'concat',
      DOCUMENT: (args) => {
        this._requireArgs(args, 1, 'DOCUMENT');
        const docIdExpr = args[0];
        logger.debug(`[AQL_TRANSLATE_FUNCTIONS] Translating DOCUMENT(${docIdExpr})`);
        if (docIdExpr.startsWith("'") && docIdExpr.includes('/')) {
          const [collection, key] = docIdExpr.replace(/'/g, '').split('/');
          return `(SELECT * FROM ${collection} WHERE _key = '${key}' LIMIT 1)`;
        }
        return `(SELECT * FROM ${docIdExpr})`;
      },
      FIRST: (args) => {
        this._requireArgs(args, 1, 'FIRST');
        return `${args[0]}[0]`;
      },
      LENGTH: this._handleLength.bind(this),
      COUNT: (args) => `COUNT(${args.length && args[0] !== '' ? args.join(', ') : '*'})`,
      SUM: 'sum',
      AVERAGE: 'avg',
      'AQL::TO_STRING': 'toString',
      DATE_SUBTRACT: (args) =>
        args.length === 3
          ? `date_add(${args[0]}, '${args[2].replace(/['"]/g, '')}', -${args[1]})`
          : `DATE_SUBTRACT(${args.join(', ')})`,
      DATE_ADD: (args) =>
        args.length === 3
          ? `date_add(${args[0]}, '${args[2].replace(/['"]/g, '')}', ${args[1]})`
          : `DATE_ADD(${args.join(', ')})`,
      DATE_NOW: 'sysdate()',
      DATE_ISO8601: (args) => {
        this._requireArgs(args, 1, 'DATE_ISO8601');
        return `TO_CHAR(${args[0]}, 'YYYY-MM-DDTHH24:MI:SSZ')`;
      },
      DATE_HOUR: (args) => {
        this._requireArgs(args, 1, 'DATE_HOUR');
        return `EXTRACT(HOUR FROM ${args[0]})`;
      },
      DATE_FORMAT: (args) => {
        this._requireArgs(args, 2, 'DATE_FORMAT');
        return `format_date(${args[0]}, ${args[1]})`;
      },
      UNIQUE: (args) => {
        this._requireArgs(args, 1, 'UNIQUE');
        return `(SELECT COLLECT(DISTINCT value) FROM UNNEST(${args[0]}) AS value)`;
      },
      ATTRIBUTES: (args) => {
        this._requireArgs(args, 1, 'ATTRIBUTES');
        return `JSON_KEYS(${args[0]})`;
      },
      DATE_DIFF: (args) => {
        this._requireArgs(args, 3, 'DATE_DIFF');
        return `DATEDIFF(${args[2]}, ${args[0]}, ${args[1]})`;
      },
      PARSE_IDENTIFIER: (args) => {
        this._requireArgs(args, 1, 'PARSE_IDENTIFIER');
        return `SUBSTRING(${args[0]}, POSITION(${args[0]}, '/') + 1)`;
      },
      UNION: (args) => `UNIONALL(${args.join(', ')})`,
      RAND: () => 'RAND()',
      MERGE: (args) => {
        this._requireArgs(args, 1, 'MERGE');
        if (args.length === 1) return args[0];
        // AQL MERGE's "later entries override" is ArcadeDB's map.merge
        // (the second map's entries override the first), nested left to
        // right. The `||` operator is ARRAY concatenation in ArcadeDB,
        // never a merge (#2822).
        return args.reduceRight((merged, arg) => (merged === null ? arg : `map.merge(${arg}, ${merged})`), null);
      },
      SUBSTRING: 'SUBSTRING'
    };
    this.intoVar = null;
  }

  /**
   * Guard a function handler's argument count. A call with the wrong
   * arity is invalid AQL: the handler must not index a missing operand
   * (a crash) nor emit an `undefined` operand into the SQL. The guard
   * throws, and the replacement site turns that into a pass-through of
   * the call unchanged (#2534).
   *
   * @param {string[]} args - the translated arguments
   * @param {number} count - the number of arguments the handler needs
   * @param {string} name - the function name, for the error message
   * @returns {string[]} the arguments
   */
  _requireArgs(args, count, name) {
    const received = Array.isArray(args) ? args.length : 0;
    if (received < count) {
      throw new Error(`${name} expects ${count} argument(s), got ${received}`);
    }
    return args;
  }

  /**
   * Apply a function-map handler to the translated arguments.
   *
   * A handler that cannot honor its arguments (a wrong arity on invalid
   * AQL) lets the call pass through unchanged: the database rejects it,
   * never an unhandled throw inside the translator (#2534).
   *
   * A REFUSAL is not a pass-through. A handler can reach a nested query
   * (LENGTH() over a FOR), and that nested query can refuse a shape it
   * cannot express (#2529): the refusal must travel to the caller, not
   * degrade into raw AQL handed to the database as SQL.
   *
   * @param {Function} handler - the function-map handler
   * @param {string[]} args - the translated arguments
   * @param {string} originalText - the call text to pass through unchanged
   * @returns {string} the translated call
   */
  _applyFunction(handler, args, originalText) {
    try {
      return handler(args);
    } catch (error) {
      if (error instanceof AqlUnsupportedShapeError) throw error;
      logger.debug('[AQL_TRANSLATE_EXPRESSION] handler rejected its arguments; passing the call through');
      return originalText;
    }
  }

  _handleLength(args) {
    const arg = args[0];
    // LENGTH() carries no argument: the function text passes through
    // unchanged rather than crashing on a missing operand (review #2515).
    if (!arg) return 'LENGTH()';
    if (arg.trim().toUpperCase().startsWith('FOR ')) {
      const subquery = this.translateQuery(arg, {}).sql;
      return `COUNT() FROM (${subquery})`;
    }
    return `size(${arg})`;
  }

  /**
   * Refuse a REPLACE statement (#2870). REPLACE is not a clause keyword
   * of the scanner, so the statement never becomes a clause: its text
   * rides into the clause that holds it and the emitted SQL mixes SELECT
   * with raw AQL - the database rejects it with an opaque error naming
   * SQL no caller wrote. The scan runs BEFORE the dispatch chain: the
   * nested-FOR, graph, LET and direct REMOVE/UPDATE routes never reach
   * the core-FOR clause parser, and a REPLACE riding on any of them
   * mixes the same way.
   *
   * A bare identifier named `replace` (a collection, a variable) is
   * legal AQL and stays content: the statement is only the REPLACE whose
   * segment carries its payload WITH - the first clause keyword after
   * the REPLACE word must be that WITH (`REPLACE <expr> WITH … IN
   * <coll>`). A WITH behind another clause boundary (the COLLECT WITH
   * COUNT, a later UPDATE) is another clause's, never this statement's.
   * The scan is the file's clause scanner: a REPLACE inside a literal or
   * glued to an attribute (`u.replace`) is content, never the statement.
   *
   * @param {string} sql - the normalized AQL statement
   */
  _refuseReplaceStatement(sql) {
    const segment = this._splitClauses(sql, ['REPLACE']).find((part) => part.keyword === 'REPLACE');
    if (!segment) return;
    const after = this._splitClauses(segment.content, [
      'WITH',
      'FILTER',
      'LET',
      'COLLECT',
      'SORT',
      'LIMIT',
      'RETURN',
      'REMOVE',
      'UPDATE',
      'OPTIONS'
    ]).find((part) => part.keyword !== null);
    if (!after || after.keyword !== 'WITH') return;
    // `WITH COUNT INTO` is COLLECT's fixed phrase (`COLLECT <var> WITH
    // COUNT INTO …`), never a REPLACE payload: a variable named
    // `replace` in front of it is content. The phrase is matched WHOLE -
    // a bare `WITH count` is a REPLACE payload (a variable named count)
    // and the statement must still refuse (#2870 review).
    if (/^COUNT\s+INTO\b/i.test(after.content)) return;
    throw new AqlUnsupportedShapeError(`A REPLACE statement cannot be expressed in the SQL form: '${sql}'.`);
  }

  translateQuery(aqlQuery, bindVars = {}) {
    let sql = aqlQuery.trim().replace(/\s+/g, ' ');
    // The REPLACE refusal runs BEFORE the bind rewrite, so the excerpt it
    // carries is the statement the caller wrote: `REPLACE u WITH @p IN
    // users` must not be reported as `:p`.
    this._refuseReplaceStatement(sql);
    sql = sql.replace(/@(\w+)/g, ':$1');
    logger.debug(`[AQL_TRANSLATE] Starting translation of AQL query: ${sql}`);
    const params = { ...bindVars };
    if (sql.endsWith('[0]')) {
      const innerSql = sql.slice(0, -3).trim();
      const transInner = this.translateQuery(innerSql, params).sql;
      return { sql: `(${transInner})[0]`, params, type: 'select' };
    }
    if (sql.toUpperCase() === 'RETURN 1') {
      logger.debug(`[AQL_TRANSLATE] Detected health check, translating to: SELECT 1 as health_check`);
      return { sql: 'SELECT 1 as health_check', params: {}, type: 'select' };
    }
    if (sql.toUpperCase().startsWith('RETURN ')) {
      const returnExpr = sql.replace(/^RETURN/i, '').trim();
      return { sql: `SELECT ${this._translateReturnProjection(returnExpr)}`, params, type: 'select' };
    }
    if (sql.toUpperCase().startsWith('UPDATE')) return this._translateDirectUpdate(sql, params);
    if (sql.toUpperCase().startsWith('INSERT')) return this._translateDirectInsert(sql, params);
    if (sql.includes(' REMOVE ')) return this._translateForRemove(sql, params);
    if (sql.toUpperCase().startsWith('RETURN LENGTH(')) return this._translateReturnLength(sql, params);
    if (sql.match(/LET\s+.*=\s*\((.|\n)*\)\s*RETURN\s*LENGTH/i)) return this._translateLetReturnLength(sql, params);
    if (this.isGraphTraversal(sql)) return this._translateGraphTraversal(sql, params);
    if (sql.toUpperCase().startsWith('LET ')) return this._translateTopLet(sql, params);
    if (sql.match(/LET\s+.*=\s*\((.|\n)*\)/)) return this._translateComplexLet(sql, params);
    if (this.isNestedFor(sql)) return this._translateNestedFor(sql, params);
    return this._translateCoreForLoop(sql, params);
  }

  isGraphTraversal(sql) {
    return (
      sql.match(/FOR\s+\w+\s+IN\s+\w+\s+FILTER\s+\w+\._(from|to)\s*==/i) &&
      sql.match(/LET\s+\w+\s*=\s*DOCUMENT\s*\(\s*\w+\._(to|from)\s*\)/i)
    );
  }

  isNestedFor(sql) {
    return sql.match(/FOR\s+\w+\s+IN\s+\w+\s+FILTER\s+.+FOR\s+\w+\s+IN\s+\w+/i);
  }

  _translateNestedFor(sql, params) {
    logger.debug(`[AQL_TRANSLATE_NESTED_FOR] Starting nested FOR translation for: ${sql}`);
    const match = sql.match(
      /FOR\s+(\w+)\s+IN\s+(\w+)\s+FILTER\s+(.+?)\s+FOR\s+(\w+)\s+IN\s+(\w+)\s+FILTER\s+(.+?)(?:\s+RETURN\s+(.+)|$)/i
    );
    if (match) {
      const edgeVar = match[1];
      const edgeColl = match[2];
      const filter1 = this._translateExpression(match[3]);
      const docVar = match[4];
      const docColl = match[5];
      // The second FILTER stays RAW here: the join/AND/clause split
      // below works on AQL text, and translating first paid a full
      // expression pass whose result the per-clause translation then
      // recomputed anyway (simplify pass).
      const filter2 = match[6];
      const ret =
        match[7] || `{ _id: ${docVar}._id, nameEN: ${docVar}.nameEN, relevanceScore: ${edgeVar}.relevanceScore }`;
      // The join predicate the translation can carry into an ON clause:
      // `doc._id == edge._to/_from` as whole words. An attribute that
      // only STARTS with the join attribute (`q._tox`) is not the join —
      // the old pattern matched it and the strip half-consumed the
      // filter (#2827). The gate below is a plain test; every later read
      // runs the literal-aware matcher.
      const joinPattern = `${escapeRegExp(docVar)}\\._id\\s*==\\s*${escapeRegExp(edgeVar)}\\._(to|from)(?![\\w])`;
      // One stateful finder serves the gate and every later read; the
      // matcher resets the index each scan, and the gate resets it before
      // its test (both test() and matchAll() inherit lastIndex).
      const joinFinder = new RegExp(joinPattern, 'gi'); // nosemgrep: eslint.detect-non-literal-regexp
      joinFinder.lastIndex = 0;
      if (joinFinder.test(filter2)) {
        // The remainder is split into its clauses FIRST, so the strip can
        // never rewrite a SORT or a LIMIT, and a clause the join shape
        // cannot carry (LET, COLLECT, OPTIONS) is seen as the clause it
        // is instead of riding into the WHERE (#2840). The split is
        // quote-aware: a keyword inside a string literal is content.
        const segments = this._splitClauses(filter2, ['FILTER', 'SORT', 'LIMIT', 'LET', 'COLLECT', 'OPTIONS']);
        let joinSegment = null;
        let joinMatch = null;
        for (const segment of segments) {
          if (segment.keyword !== null && segment.keyword !== 'FILTER') continue;
          joinMatch = this._matchOutsideLiterals(segment.content, joinFinder);
          if (joinMatch) {
            joinSegment = segment;
            break;
          }
        }
        if (!joinSegment) {
          // The join pattern inside a clause the join shape cannot carry
          // (a LET, COLLECT, OPTIONS) is refused: the join-less fallback
          // would emit invalid SQL with no diagnostic, where the old
          // strip's guard refused this shape with a typed error.
          const clauseSegment = segments.find(
            (segment) =>
              (segment.keyword === 'LET' || segment.keyword === 'COLLECT' || segment.keyword === 'OPTIONS') &&
              this._matchOutsideLiterals(segment.content, joinFinder)
          );
          if (clauseSegment) {
            throw new AqlUnsupportedShapeError(
              'A nested-FOR join condition inside ' +
                `${/^[AEIOU]/i.test(clauseSegment.keyword) ? 'an' : 'a'} ${clauseSegment.keyword} clause cannot be ` +
                'expressed: the join must be a FILTER conjunct.'
            );
          }
          // Otherwise the pattern appears only outside a FILTER clause
          // (in a SORT, say): there is no join to carry into the ON
          // clause — the join-less nested-FOR family (#2561).
          logger.warn(`[AQL_TRANSLATE_NESTED_FOR] Join pattern not in a FILTER clause: ${sql}`);
          return this._translateCoreForLoop(sql, params);
        }
        const direction = joinMatch[1];
        // AQL's second FOR is a CROSS PRODUCT, so the INNER JOIN is
        // faithful only while the join is a whole top-level conjunct of
        // the inner FILTER — the SQL is then the cross product filtered
        // by the same conjunction. A top-level OR shares scope with the
        // join in AQL (AND binds tighter), and moving the join into the
        // ON clause would select different rows (#2839).
        if (this._splitClauses(joinSegment.content, ['OR']).length > 1) {
          throw new AqlUnsupportedShapeError(
            'A nested-FOR inner FILTER with a top-level OR cannot be expressed as an INNER JOIN: ' +
              'AQL applies the filter to the cross product, the INNER JOIN only to the joined rows.'
          );
        }
        const unwrapParens = (text) => {
          let unwrapped = text.trim();
          while (this._isParenGroup(unwrapped)) unwrapped = unwrapped.slice(1, -1).trim();
          return unwrapped;
        };
        // The strip removes the whole conjunct carrying the join, never
        // the raw text: a literal holding the join text keeps its
        // content, and a conjunct that only EXTENDS the join
        // (`f(d._id == q._to)`, `d._id == q._to == 1`) is refused instead
        // of leaving a mangled filter or a silently dropped predicate
        // behind (#2827).
        const joinParts = [];
        const restParts = [];
        for (const part of this._splitClauses(joinSegment.content, ['AND'])) {
          if (this._matchOutsideLiterals(part.content, joinFinder)) joinParts.push(part);
          else restParts.push(part);
        }
        for (const part of joinParts) {
          if (unwrapParens(part.content) !== joinMatch[0].trim()) {
            throw new AqlUnsupportedShapeError(
              'A nested-FOR join condition must be a whole top-level conjunct of the inner FILTER: ' +
                `'${part.content.trim()}' carries it inside a larger expression, where the strip would ` +
                'corrupt the filter or drop a predicate.'
            );
          }
        }
        joinSegment.content = restParts
          .map((part) => part.content.trim())
          .filter(Boolean)
          .join(' AND ');
        let sortClause = '';
        let limitClause = '';
        let limitSeen = false;
        const filterParts = [];
        const withClauses = [];
        for (const segment of segments) {
          if (segment.keyword === 'SORT') {
            if (limitSeen) this._refuseClauseAfterLimit('SORT');
            sortClause = ` ORDER BY ${this._translateExpression(segment.content)}`;
          } else if (segment.keyword === 'LIMIT') {
            // The operand must be a number or a bind variable: anything else
            // cannot be rendered as SQL and is refused (#2581). A second
            // LIMIT is refused too - keeping only the last one would select
            // different rows (#2577 review).
            if (limitSeen) this._refuseClauseAfterLimit('LIMIT');
            limitClause = this._limitClause(segment.content);
            limitSeen = true;
          } else if (segment.keyword === 'LET') {
            // A LET is row-wise, so hoisting it into a WITH clause returns
            // the same rows. Only a COMPLETE one: the nested-FOR match
            // itself cuts a LET's subquery at its first RETURN, and the
            // service queries rely on that cut text translating — a cut
            // fragment rides into the WHERE as it did before (#2840).
            const letBody = segment.content.match(/^(\w+)\s*=\s*([\s\S]+)$/);
            if (letBody && this._isCompleteExpression(segment.content)) {
              const letVar = letBody[1];
              let expr = letBody[2].trim();
              let isArrayIndex = false;
              if (expr.endsWith('[0]')) {
                const inner = expr.slice(0, -3).trim();
                // The trailing [0] is the value's OWN accessor only when
                // what precedes it is one operand - a parenthesized
                // subquery or an atom. On a compound value
                // (`n = d.a[0] == d.b[0]`) the index belongs to the last
                // sub-operand, and moving it would index the comparison.
                if (this._isParenGroup(inner) || /^[A-Za-z_][\w.]*((\[[^\]]*\])|(\([^()]*\)))*$/.test(inner)) {
                  isArrayIndex = true;
                  expr = inner;
                }
              }
              if (this._isParenGroup(expr)) {
                expr = expr.slice(1, -1).trim();
              }
              let translatedExpr;
              if (/^(FOR|LET|RETURN)\s+/i.test(expr)) {
                translatedExpr = this.translateQuery(expr, params).sql;
              } else {
                // A value the operand scan cannot read (`n = d.a +`) is
                // refused, never hoisted verbatim into the WITH clause.
                this._requireReadableFilter(expr);
                translatedExpr = this._translateExpression(expr);
              }
              if (isArrayIndex) {
                translatedExpr = `(${translatedExpr})[0]`;
              }
              withClauses.push(`${letVar} = ${translatedExpr}`);
            } else {
              // The keyword was the split's boundary: the riding text
              // carries it again, exactly as the pre-split translation
              // emitted it (#2840).
              filterParts.push(`LET ${segment.content}`);
            }
          } else if (segment.keyword === 'COLLECT' || segment.keyword === 'OPTIONS') {
            // Like the UPDATE path (#2671): an OPTIONS changes how the
            // statement behaves, and this join shape carries none; a
            // COLLECT has no SQL reading in the join shape either (#2840).
            const article = /^[AEIOU]/i.test(segment.keyword) ? 'An' : 'A';
            throw new AqlUnsupportedShapeError(
              `${article} ${segment.keyword} clause after a nested-FOR join cannot be expressed in the SQL form.`
            );
          } else if (segment.content) {
            // A FILTER written after a LIMIT selects different rows once
            // the clauses are flattened into SQL (#2581).
            if (limitSeen) this._refuseClauseAfterLimit('FILTER');
            filterParts.push(segment.content);
          }
        }
        // A filter that is only parentheses and whitespace is what a
        // parenthesized join leaves behind (however deeply nested): it
        // carries no predicate, exactly like the unparenthesized join,
        // which leaves nothing at all.
        const extraFilters = filterParts
          .filter((f) => !/^[\s()]*$/.test(f))
          .map((f) => {
            this._requireReadableFilter(f);
            return this._translateExpression(f);
          });
        // Every filter the traversal ANDs - the outer FILTER first - is
        // joined parenthesized: a bare join would let an OR inside one
        // filter leak into the next (AND binds tighter) and select
        // different rows (#2672). With no extra filter the outer filter
        // keeps its own shape.
        const whereSql = this._whereSql([filter1, ...extraFilters]);
        const returnProcessed = this._translateReturnProjection(ret);
        // A hoisted LET rides in front of the statement, the same clause
        // order the core FOR loop emits (#2840).
        const withPrefix = withClauses.length ? ` WITH ${withClauses.join(', ')} ` : '';
        const finalSql = `${withPrefix}SELECT ${returnProcessed} FROM ${edgeColl} AS ${edgeVar} JOIN ${docColl} AS ${docVar} ON ${docVar}._id = ${edgeVar}._${direction}${whereSql}${sortClause}${limitClause}`;
        logger.debug(`[AQL_TRANSLATE_NESTED_FOR] Translated to: ${finalSql}`);
        return { sql: finalSql, params, type: 'select' };
      }
    }
    logger.warn(`[AQL_TRANSLATE_NESTED_FOR] No matching pattern for: ${sql}`);
    return this._translateCoreForLoop(sql, params);
  }

  /**
   * Refuse a filter text that is no longer a readable expression. The
   * join strip removes the join text from the inner FILTER wherever it
   * sits: as ONE OPERAND of a conjunction it leaves the conjunction
   * behind (`a == 1 OR`, `OR a == 1`, `a == 1 OR OR b == 2`, `()`), and
   * that remainder flowed verbatim into the WHERE - invalid SQL the
   * database refuses at query time (#2757). Re-deriving the expression
   * would be a rewrite; refusing is the honest, smallest change.
   *
   * The scan is the file's literal-aware convention: a keyword inside a
   * string literal is content, and a keyword glued to surrounding text
   * (`q.and` an attribute, `:and` a bind variable) is not a keyword. It
   * tracks operand position, bracket balance and object-value position:
   * a remainder with a stray closer, an unterminated literal, a dangling
   * arithmetic operator or an emptied object value is not a complete
   * expression and is refused (#2828). What is NOT checked is a bracket
   * left OPEN at the end: the nested-FOR match itself can hand this a
   * text cut mid-subquery (a RETURN inside a LET value ends the match),
   * and a real service query relies on the translation of that text
   * today.
   *
   * @param {string} text - the filter remainder after the join strip, or
   *   a LET value about to be hoisted into the WITH clause
   */
  _requireReadableFilter(text) {
    const refused = () => {
      throw new AqlUnsupportedShapeError(
        `A nested-FOR join condition leaves an unreadable filter ('${original.trim()}'): ` +
          'the remainder is not a complete expression.'
      );
    };
    // AQL array expansion `[*]` is content the expression translation
    // rewrites to `[]`: the scan reads the rewritten form, so its `*` is
    // never a dangling arithmetic operator. The message keeps the text
    // the query wrote.
    const original = text;
    text = text.replace(/\[\*\]/g, '[]');
    const spans = this._literalSpans(text);
    // An unterminated literal cannot be read: the scan would treat its
    // tail as content and accept an expression that is not one - the
    // emitted WHERE would hold an open quote (#2828).
    const tailStart = spans.length ? spans[spans.length - 1][1] : 0;
    if (/['"]/.test(text.slice(tailStart))) refused();
    // Sticky patterns anchored at the scan position: no substring copy per
    // character. XOR is absent from the conjunctions: AQL has no infix
    // XOR, it is only a function, so `XOR(a, b)` is an operand.
    const CONJUNCTION = /(?:&&|\|\||!(?!=)|\b(AND|OR|NOT)\b)/iy;
    // Comparison operators close an operand and open one (`a IN [1, 2]`):
    // the join strip can leave one without either side. `NOT IN` and
    // `NOT LIKE` are one operator, not a prefix NOT plus another.
    const COMPARISON = /(?:==|!=|<=|>=|<>|=~|=|<|>|\bNOT\s+(?:IN|LIKE)\b|\b(?:IN|LIKE)\b)/iy;
    // Arithmetic operators behave like the comparisons: they close an
    // operand and open one, so a remainder that ends on one (`d.a +`)
    // cannot pass the end check (#2828).
    const ARITHMETIC = /[-+*/%]/y;
    let spanIndex = 0;
    let expectOperand = true;
    // The bracket depth of each unresolved `?`: its `:` only resolves at
    // the depth the `?` was seen at.
    const ternaryDepths = [];
    // The kind of every open bracket: a `:` inside an object is the key
    // separator, not a ternary resolution or bare text. The stack's
    // length is the bracket depth.
    const bracketStack = [];
    let i = 0;
    while (i < text.length) {
      while (spanIndex < spans.length && spans[spanIndex][1] <= i) spanIndex++;
      if (spanIndex < spans.length && spans[spanIndex][0] <= i) {
        // A complete literal is an operand.
        expectOperand = false;
        i = spans[spanIndex][1];
        continue;
      }
      const char = text[i];
      if (/\s/.test(char)) {
        i++;
        continue;
      }
      // An opener is followed by an operand. `[` and `{` open array and
      // object literals whose elements are operands too: `[, 2]` (a join
      // stripped out of one element) silently loses the first element,
      // exactly like `f(, b)`.
      if (char === '(' || char === '[' || char === '{') {
        const closer = { '(': ')', '[': ']', '{': '}' }[char];
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j++;
        if (text[j] === ',') refused();
        // The star argument of COUNT(*) is an operand of its own, not a
        // dangling arithmetic operator (#2828); spaces may surround it.
        if (char === '(' && text[j] === '*') {
          let k = j + 1;
          while (k < text.length && /\s/.test(text[k])) k++;
          if (text[k] === ')') {
            expectOperand = false;
            i = k + 1;
            continue;
          }
        }
        if (text[j] === closer) {
          // An empty array/object literal and an empty argument list
          // (COUNT()) are operands; an empty parenthesized group in
          // operand position is not (a parenthesized join leaves it).
          if (char === '(' && expectOperand) refused();
          expectOperand = false;
          i = j + 1;
          continue;
        }
        bracketStack.push(char);
        expectOperand = true;
        i++;
        continue;
      }
      // A keyword operator is a whole word, and a keyword glued to an
      // identifier or attribute that ENDS in its name (`q.and`, `band`) is
      // no operator. A keyword that names a FUNCTION (`LIKE(a, b)`,
      // `LIKE (a, b)`) is a call in operand position, not the infix
      // operator.
      COMPARISON.lastIndex = i;
      let operator = COMPARISON.exec(text);
      if (operator && /^[A-Za-z]/.test(operator[0]) && i > 0 && /[\w.:]/.test(text[i - 1])) operator = null;
      if (operator && expectOperand && text.slice(i + operator[0].length).match(/^\s*\(/)) operator = null;
      // A conjunction is a whole word, and NOT / ! open an operand. The
      // `!` of a `!=` comparison is not the prefix negation, and `&&` and
      // `||` are symbols, never part of a name.
      CONJUNCTION.lastIndex = i;
      const conjunction = operator ? null : CONJUNCTION.exec(text);
      const isGlued = conjunction && /^[A-Za-z]/.test(conjunction[0]) && i > 0 && /[\w.:]/.test(text[i - 1]);
      if (operator) {
        if (expectOperand) refused();
        expectOperand = true;
        i += operator[0].length;
        continue;
      }
      if (conjunction && !isGlued) {
        const isPrefix = /^(NOT|!)$/i.test(conjunction[0]);
        if (expectOperand && !isPrefix) refused();
        expectOperand = true;
        i += conjunction[0].length;
        continue;
      }
      // An arithmetic operator closes an operand and opens one. In operand
      // position a sign opens its operand - a unary minus (`d.at >= -5`).
      ARITHMETIC.lastIndex = i;
      if (ARITHMETIC.test(text)) {
        expectOperand = true;
        i++;
        continue;
      }
      // A `?` opens a ternary branch, and only a `:` at the SAME bracket
      // depth resolves it: a join stripped out of a branch leaves it bare
      // (`? d.y :` / `?  : d.y`), which is not a complete expression. A `:`
      // with no open ternary is not a separator - a bind-variable `:`
      // (`:and`), an array slice bound (`a[1:]`, `a[:2]`) and an object key
      // (`{ a: 1 }`) all carry one, and a bind variable never is a
      // separator. Depth matters: the `:` of `[1:]` or `{ k: 1 }` inside a
      // branch closes nothing.
      if (char === '?') {
        if (expectOperand) refused();
        ternaryDepths.push(bracketStack.length);
        expectOperand = true;
        i++;
        continue;
      }
      if (char === ':' && ternaryDepths.length > 0 && ternaryDepths[ternaryDepths.length - 1] === bracketStack.length) {
        // In operand position a `:` starts a bind variable (`? :x : d.y`):
        // its name is the operand. Anywhere else it is the separator.
        if (expectOperand && /\w/.test(text[i + 1] || '')) {
          i++;
          continue;
        }
        if (expectOperand) refused();
        ternaryDepths.pop();
        expectOperand = true;
        i++;
        continue;
      }
      if (char === ':' && bracketStack[bracketStack.length - 1] === '{') {
        // An object key colon opens the VALUE position: a join stripped
        // out of a value leaves `{ k: }`, which the closing brace must
        // not accept (#2828).
        expectOperand = true;
        i++;
        continue;
      }
      if (char === ')' || char === ']' || char === '}' || char === ',') {
        if (expectOperand) refused();
        if (char !== ',') {
          // A closer with no opener behind it is an unbalanced remainder:
          // invalid SQL the strip must not emit (#2828).
          if (bracketStack.length === 0) refused();
          bracketStack.pop();
        }
        // A comma opens the next argument or element, an operand of its own.
        expectOperand = char === ',';
        i++;
        continue;
      }
      expectOperand = false;
      i++;
    }
    if (expectOperand || ternaryDepths.length > 0) refused();
  }

  /**
   * Split AQL text into segments at top-level boundaries: a top-level
   * comma, and/or a top-level occurrence of one of `keywords`. A
   * boundary inside a quoted string literal (backslash escapes
   * included) or inside brackets is content, never a boundary — a
   * literal like 'a\'b, c' holds one field, and a clause keyword in a
   * literal is text, not a clause (#2445 review, #2511 review).
   *
   * @param {string} text - the AQL text to split
   * @param {string[]} keywords - clause keywords that start a segment
   * @param {boolean} splitCommas - also break on top-level commas
   * @returns {{keyword: string|null, content: string}[]} one segment per clause
   */
  _splitClauses(text, keywords = [], splitCommas = false) {
    const upper = text.toUpperCase();
    const upperKeywords = keywords.map((keyword) => keyword.toUpperCase());
    const segments = [];
    let keyword = null;
    let content = '';
    let depth = 0;
    let quote = null;
    let i = 0;
    while (i < text.length) {
      const char = text[i];
      if (quote) {
        content += char;
        // A backslash escapes the next character inside a literal: the
        // escaped quote does not close it.
        if (char === '\\' && i + 1 < text.length) {
          content += text[i + 1];
          i += 2;
          continue;
        }
        if (char === quote) quote = null;
        i++;
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        content += char;
        i++;
        continue;
      }
      if (char === '(' || char === '{' || char === '[') {
        depth++;
        content += char;
        i++;
        continue;
      }
      if (char === ')' || char === '}' || char === ']') {
        depth--;
        content += char;
        i++;
        continue;
      }
      const boundary = depth === 0 ? this._matchClauseKeyword(upper, text, i, upperKeywords) : null;
      if (boundary) {
        segments.push({ keyword, content: content.trim() });
        content = '';
        keyword = boundary;
        i += boundary.length;
        continue;
      }
      if (splitCommas && depth === 0 && char === ',') {
        segments.push({ keyword, content: content.trim() });
        content = '';
        keyword = null;
        i++;
        continue;
      }
      content += char;
      i++;
    }
    segments.push({ keyword, content: content.trim() });
    return segments;
  }

  /**
   * The clause keyword starting at `index`, or null. A keyword glued to
   * surrounding text is not a keyword: AQL clauses are
   * whitespace-separated, so an attribute named `sort` or `limit`
   * (`q.limit == 3`) is a field access, never a clause boundary.
   *
   * @param {string} upper - the uppercased text
   * @param {string} text - the original text
   * @param {number} index - the position to test
   * @param {string[]} keywords - the keywords to look for
   * @returns {string|null} the matched keyword
   */
  _matchClauseKeyword(upper, text, index, keywords) {
    for (const kw of keywords) {
      if (!upper.startsWith(kw, index)) continue;
      const end = index + kw.length;
      if (end < text.length && /[a-zA-Z0-9_]/.test(text[end])) continue;
      if (index > 0 && !/\s/.test(text[index - 1])) continue;
      return kw;
    }
    return null;
  }

  /**
   * Split an expression list on top-level commas (paren/brace/bracket
   * depth 0), so a comma inside a nested object or a function call never
   * splits a field. A comma inside a quoted string is content too — quote
   * state ('…' and "…") gates the depth counter (#2445 review).
   */
  _splitTopLevel(list) {
    return this._splitClauses(list, [], true)
      .map((segment) => segment.content)
      .filter((content) => content !== '');
  }

  /**
   * Whether the text is ONE parenthesized group — it opens with '(' and
   * that parenthesis closes at the very end — so `f(x)` and `(a) + (b)`
   * are not. A LET value of this shape is a subquery: the translation
   * sees the query inside, not the parentheses. The count follows the
   * file's literal rule: a parenthesis inside a quoted string literal
   * (backslash escapes included) is content, never a group boundary —
   * a subquery whose filter compares against `')'` must not end the
   * group at that parenthesis (#2535).
   *
   * The spans come from `_literalSpans`, not from an inline quote walk:
   * on an UNTERMINATED literal the span helper yields no span (the tail
   * counts as code) while an open quote would swallow the rest — the
   * two rules disagree exactly there, and this group test keeps the
   * span rule. The spans are ordered and non-overlapping, so one cursor
   * answers containment without rescanning the list per character.
   *
   * @param {string} expr - the expression to test
   * @returns {boolean} true when the expression is one group
   */
  _isParenGroup(expr) {
    if (!expr.startsWith('(') || !expr.endsWith(')')) return false;
    const spans = this._literalSpans(expr);
    let spanIndex = 0;
    let depth = 0;
    for (let i = 0; i < expr.length; i++) {
      while (spanIndex < spans.length && spans[spanIndex][1] <= i) spanIndex++;
      if (spanIndex < spans.length && spans[spanIndex][0] <= i) continue;
      if (expr[i] === '(') depth++;
      else if (expr[i] === ')') {
        depth--;
        if (depth === 0) return i === expr.length - 1;
      }
    }
    return false;
  }

  /**
   * Render an AQL LIMIT operand as the SQL LIMIT clause. AQL's
   * `LIMIT offset, count` becomes SQL's `LIMIT count OFFSET offset`; a
   * single operand becomes `LIMIT n`.
   *
   * An operand that is neither a number nor a bind variable cannot be
   * rendered - it would be carried into the SQL as raw AQL text
   * (`LIMIT 0, null` rendered as `LIMIT null OFFSET 0`) - so the query is
   * REFUSED with the typed error instead (#2581).
   *
   * @param {string} operand - the AQL LIMIT operand(s)
   * @returns {string} the SQL LIMIT clause
   */
  _limitClause(operand) {
    const trimmed = operand.trim();
    // One grammar, anchored: `count` or `offset, count`. Anchoring also
    // keeps a trailing token (`LIMIT x, 5 garbage`) a refusal, never a
    // silently dropped operand. AQL accepts every numeric literal form
    // (an exponent included) and a bind variable.
    const operandPattern = '(\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?|:\\w+)';
    const match = trimmed.match(new RegExp(`^${operandPattern}(?:\\s*,\\s*${operandPattern})?$`));
    if (!match) {
      throw new AqlUnsupportedShapeError(
        `A LIMIT operand could not be read: '${trimmed}' is neither a number nor a bind variable.`
      );
    }
    return match[2] ? ` LIMIT ${match[2]} OFFSET ${match[1]}` : ` LIMIT ${match[1]}`;
  }

  /**
   * Refuse a clause the SQL form cannot apply after a LIMIT. AQL applies
   * the clauses in the order they are written; SQL applies every FILTER
   * before the LIMIT, so a clause written after one selects different
   * rows (#2581).
   *
   * @param {string} keyword - the offending clause keyword
   */
  _refuseClauseAfterLimit(keyword) {
    const article = /^[AEIOU]/i.test(keyword) ? 'An' : 'A';
    throw new AqlUnsupportedShapeError(
      `${article} ${keyword} clause follows a LIMIT: AQL applies the clauses in the order they are written, ` +
        'and the SQL form applies every FILTER before the LIMIT.'
    );
  }

  /**
   * Translate one RETURN projection value. A nested object becomes an
   * ArcadeDB map literal (#2445) — the old translation flattened the
   * inner object and emitted its first key and value swapped
   * ("{ responseType AS relationship }"). Plain expressions go through
   * the function translator. A colon-less entry is AQL shorthand for
   * `name: name` — its alias must survive whole (review #2445).
   */
  _translateProjectionValue(value) {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) {
      return this._translateExpression(trimmed);
    }
    const literal = this._splitProjectionEntries(trimmed)
      .map(({ alias, value }) => `"${alias}": ${this._translateProjectionValue(value || alias)}`)
      .join(', ');
    return `{${literal}}`;
  }

  /**
   * Parse an AQL RETURN object into its projection entries. A `field:
   * value` pair yields {alias, value}; a colon-less shorthand entry
   * (`{ extra }` — AQL shorthand for `extra: extra`) yields a null value
   * so the caller reads the alias twice; the shorthand rule lives HERE,
   * once (fix review, #2445). Returns null when the expression is not an
   * object.
   */
  _splitProjectionEntries(expr) {
    const trimmed = expr.trim();
    if (!trimmed.startsWith('{')) {
      return null;
    }
    const inner = trimmed.slice(1, trimmed.lastIndexOf('}'));
    return this._splitTopLevel(inner).map((entry) => {
      const colon = entry.indexOf(':');
      return {
        alias: (colon === -1 ? entry : entry.slice(0, colon)).trim(),
        value: colon === -1 ? null : entry.slice(colon + 1).trim()
      };
    });
  }

  /**
   * Translate an AQL RETURN projection into the SQL select list: each
   * `field: value` pair becomes a `value AS field` column. A leading
   * `DISTINCT` is stripped from the projection and re-emitted before it,
   * so `RETURN DISTINCT { ... }` projects the payload, never raw braces
   * (#2515 review).
   */
  _translateReturnProjection(expr) {
    const trimmed = expr.trim();
    const distinct = /^DISTINCT\s+/i.test(trimmed);
    // .replace() is a no-op when the prefix is absent — one pattern, one
    // strip.
    const payload = trimmed.replace(/^DISTINCT\s+/i, '');
    const entries = this._splitProjectionEntries(payload);
    const projected = entries
      ? entries.map(({ alias, value }) => `${this._translateProjectionValue(value || alias)} AS ${alias}`).join(', ')
      : this._translateExpression(payload);
    return distinct ? `DISTINCT ${projected}` : projected;
  }

  _translateTopLet(sql, params) {
    logger.debug(`[AQL_TRANSLATE_TOP_LET] Starting top-level LET translation for: ${sql}`);
    const withClauses = [];
    // The clauses are read at top level: a LET value can hold a
    // subquery with its own LET/RETURN, and those belong to the value,
    // not to this query's clause list (#2515). The RETURN the
    // projection applies to is the TOP-LEVEL one for the same reason.
    const segments = this._splitClauses(sql, ['LET', 'RETURN']);
    for (const segment of segments) {
      if (segment.keyword !== 'LET') continue;
      const letMatch = segment.content.match(/^(\w+)\s*=\s*(.+)$/);
      if (!letMatch) continue;
      const varName = letMatch[1];
      let expr = letMatch[2].trim();
      let isArrayIndex = false;
      if (expr.endsWith('[0]')) {
        isArrayIndex = true;
        expr = expr.slice(0, -3).trim();
      }
      if (this._isParenGroup(expr)) {
        // A parenthesized subquery value: the translation sees the
        // query inside the parentheses, not the parentheses.
        expr = expr.slice(1, -1).trim();
      }
      let translatedExpr = this.translateQuery(expr, params).sql;
      if (isArrayIndex) {
        translatedExpr = `(${translatedExpr})[0]`;
      }
      withClauses.push(`${varName} AS (${translatedExpr})`);
    }
    const returnSegment = segments.find((segment) => segment.keyword === 'RETURN');
    // No top-level RETURN (the query is not valid AQL): the first
    // RETURN in the text is the fallback the pre-!1400 code used for
    // that degenerate shape.
    const returnExpr = returnSegment ? returnSegment.content : sql.match(/RETURN\s+(.+)/i)?.[1] || '';
    const translatedReturn = this._translateReturnProjection(returnExpr);
    const finalSql = `WITH ${withClauses.join(', ')} SELECT ${translatedReturn}`;
    logger.debug(`[AQL_TRANSLATE_TOP_LET] Translated to: ${finalSql}`);
    return { sql: finalSql, params, type: 'select' };
  }

  _translateGraphTraversal(sql, params) {
    logger.debug(`[AQL_TRANSLATE_GRAPH_TRAVERSAL] Starting graph traversal translation for: ${sql}`);
    const edgeMatch = sql.match(/FOR\s+(\w+)\s+IN\s+(\w+)\s+FILTER\s+\1\._(from|to)\s*==\s*(\S+)(?:\s+(.+))?/i);
    if (edgeMatch) {
      const edgeVar = edgeMatch[1];
      const coll = edgeMatch[2];
      const direction = edgeMatch[3];
      const id = edgeMatch[4];
      const remaining = edgeMatch[5] || '';
      const docMatch = remaining.match(/LET\s+(\w+)\s*=\s*DOCUMENT\s*\(\s*(\w+)\._(to|from)\s*\)/i);
      let returnProcessed = edgeVar;
      const type = 'select';
      let additionalClauses = '';
      let finalSql;
      if (docMatch && docMatch[2] === edgeVar) {
        const docVar = docMatch[1];
        const postDoc = remaining.substring(docMatch[0].length).trim();
        const remMatch = postDoc.match(
          /(?:\s+FILTER\s+(.+?))?(?:\s+SORT\s+(.+?))?(?:\s+LIMIT\s+(.+?))?\s+RETURN\s+(.+)/i
        );
        if (remMatch) {
          const filter = remMatch[1]
            ? ` AND ${this._translateExpression(remMatch[1]).replaceAll(`${docVar}.`, docVar + '.')}`
            : '';
          const sort = remMatch[2] ? ` ORDER BY ${this._translateExpression(remMatch[2])}` : '';
          const limit = remMatch[3] || '';
          returnProcessed = this._translateExpression(remMatch[4]);
          let limitClause = '';
          if (limit) {
            limitClause = this._limitClause(limit);
          }
          additionalClauses = `${filter}${sort}${limitClause}`;
        }
        const joinType = direction === 'from' ? 'out' : 'in';
        const expandDir = direction === 'from' ? 'in' : 'out';
        finalSql = `SELECT ${returnProcessed} FROM (SELECT expand(${joinType}E('${coll}').${expandDir}) FROM ${id}) LET ${docVar} = @this${additionalClauses}`;
      } else {
        const remMatch = remaining.match(/(?:\s+SORT\s+(.+?))?(?:\s+LIMIT\s+(.+?))?\s+RETURN\s+(.+)/i);
        if (remMatch) {
          const sort = remMatch[1] ? ` ORDER BY ${this._translateExpression(remMatch[1])}` : '';
          const limit = remMatch[2] || '';
          returnProcessed = this._translateExpression(remMatch[3]);
          let limitClause = '';
          if (limit) {
            limitClause = this._limitClause(limit);
          }
          additionalClauses = `${sort}${limitClause}`;
        }
        finalSql = `SELECT ${returnProcessed} FROM ${coll} LET ${edgeVar} = @this WHERE ${edgeVar}._${direction} == ${id}${additionalClauses}`;
      }
      logger.debug(`[AQL_TRANSLATE_GRAPH_TRAVERSAL] Translated to: ${finalSql}`);
      return { sql: finalSql, params, type };
    }
    logger.warn(`[AQL_TRANSLATE_GRAPH_TRAVERSAL] No matching pattern for: ${sql}`);
    return this._translateCoreForLoop(sql, params);
  }

  /**
   * Build the SQL SET pairs of an UPDATE payload.
   *
   * The payload's entries are separated by the commas OUTSIDE the string
   * literals: a value that holds a comma is ONE entry and survives whole
   * (#2564). The bare split cut it in half and the rejoin wrote a
   * rewritten value (`status: "x,y"` became `SET status = "x, y"`).
   *
   * An entry that cannot be read MUST NOT become a SET clause - the
   * statement would write a wrong value - so the payload is refused
   * instead: an entry with no key/value separator, a key that is a
   * literal, a value whose literal is left open, an empty entry.
   *
   * The key/value separator is the first colon OUTSIDE the literals: a
   * bind variable (`:currentTime`) carries a colon of its own, and a
   * colon inside a quoted key or a quoted value is content.
   *
   * The values go through the expression translation: an AQL literal
   * escape becomes its SQL form on the emit path (#2532).
   *
   * @param {string} payload - the AQL payload text (`k: v, k: v`)
   * @returns {string} the SQL SET pairs
   */
  _translateUpdatePayload(payload) {
    // The split keeps every entry, including an empty one: an entry that
    // is not there cannot be dropped silently - the rest of the payload
    // would be applied without it.
    return this._splitClauses(payload, [], true)
      .map((segment) => {
        const fragment = segment.content;
        const spans = this._literalSpans(fragment);
        // The separator is the first colon that is not inside a literal.
        let separator = -1;
        for (let i = 0; i < fragment.length; i++) {
          if (fragment[i] !== ':') continue;
          if (spans.some(([from, to]) => from <= i && i < to)) continue;
          separator = i;
          break;
        }
        if (separator === -1) {
          const cause = !fragment
            ? 'the payload holds an empty entry'
            : fragment.includes(':')
              ? 'its key/value separator is inside a literal'
              : 'it is not a key/value pair';
          throw new AqlUnsupportedShapeError(
            'An UPDATE payload value could not be read: ' + `'${fragment.trim()}' ${cause}.`
          );
        }
        const key = fragment.slice(0, separator).trim();
        const value = fragment.slice(separator + 1).trim();
        // A key that is a literal is not an attribute name: the SQL SET
        // clause cannot carry it. The key's FIRST character decides - a
        // key that opens with a quote is a literal whatever follows it
        // (`'a': 1` and `'a' : 1` are the same shape).
        if (spans.some(([from]) => from === 0)) {
          throw new AqlUnsupportedShapeError(
            'An UPDATE payload value could not be read: ' +
              `'${fragment.trim()}' names its key as a literal, not an attribute.`
          );
        }
        // A literal the value leaves open would be written truncated (and
        // the SQL unterminated): the AQL itself holds an unterminated
        // literal, which no split can repair.
        const valueSpans = this._literalSpans(value);
        const tail = value.slice(valueSpans.length ? valueSpans[valueSpans.length - 1][1] : 0);
        if (tail.includes("'") || tail.includes('"')) {
          throw new AqlUnsupportedShapeError(
            'An UPDATE payload value could not be read: ' + `'${fragment.trim()}' holds an unterminated literal.`
          );
        }
        return `${key} = ${this._translateExpression(value)}`;
      })
      .join(', ');
  }

  _translateDirectUpdate(sql, params) {
    logger.debug(`[AQL_TRANSLATE_DIRECT_UPDATE] Starting UPDATE translation for: ${sql}`);
    let match = sql.match(/UPDATE\s+{\s*_key:\s*([^,]+),\s*(.+)}\s+IN\s+(\w+)/i);
    if (match) {
      const updates = match[2].trim();
      const coll = match[3];
      const setPairs = this._translateUpdatePayload(updates);
      const key = this._translateExpression(match[1].trim());
      const finalSql = `UPDATE ${coll} SET ${setPairs} WHERE _key = ${key}`;
      logger.debug(`[AQL_TRANSLATE_DIRECT_UPDATE] Translated to: ${finalSql}`);
      return { sql: finalSql, params, type: 'update' };
    }
    match = sql.match(/UPDATE\s+:(\w+)\s+WITH\s+:(\w+)\s+IN\s+(\w+)/i);
    if (match) {
      const keyVar = match[1];
      const dataVar = match[2];
      const coll = match[3];
      const finalSql = `UPDATE ${coll} SET content = :${dataVar} WHERE @rid = :${keyVar}`;
      logger.debug(`[AQL_TRANSLATE_DIRECT_UPDATE] Translated to: ${finalSql}`);
      return { sql: finalSql, params, type: 'update' };
    }
    logger.warn(`[AQL_TRANSLATE_DIRECT_UPDATE] No matching pattern for: ${sql}`);
    return { sql, params, type: 'update' };
  }

  _translateDirectInsert(sql, params) {
    logger.debug(`[AQL_TRANSLATE_DIRECT_INSERT] Starting INSERT translation for: ${sql}`);
    const match = sql.match(/INSERT\s+:(\w+)\s+INTO\s+(\w+)/i);
    if (match) {
      const dataVar = match[1];
      const coll = match[2];
      const finalSql = `INSERT :${dataVar} INTO ${coll}`;
      logger.debug(`[AQL_TRANSLATE_DIRECT_INSERT] Translated to: ${finalSql}`);
      return { sql: finalSql, params, type: 'insert' };
    }
    logger.warn(`[AQL_TRANSLATE_DIRECT_INSERT] No matching pattern for: ${sql}`);
    return { sql, params, type: 'insert' };
  }

  _translateForRemove(sql, params) {
    logger.debug(`[AQL_TRANSLATE_FOR_REMOVE] Starting REMOVE translation for: ${sql}`);
    const match = sql.match(/FOR\s+(\w+)\s+IN\s+(\w+)\s+FILTER\s+(.+)\s+REMOVE\s+\1\s+IN\s+\2(?:\s+RETURN\s+(.+))?/i);
    if (match) {
      const varName = match[1];
      const coll = match[2];
      // The loop variable's prefix is stripped from the filter; the
      // strip's rules (a literal keeps what it holds, the strip is
      // word-bounded) live on the helper. AQL identifiers are
      // case-sensitive, so the strip is too (#2756): `U.` is not the
      // loop variable `u.`, and stripping it drops a prefix the AQL
      // never meant as the loop variable.
      const filters = this._stripVarPrefix(this._translateExpression(match[3]), varName);
      let finalSql = `DELETE FROM ${coll} WHERE ${filters}`;
      if (match[4] === 'OLD') {
        finalSql += ' RETURN BEFORE';
      }
      logger.debug(`[AQL_TRANSLATE_FOR_REMOVE] Translated to: ${finalSql}`);
      return { sql: finalSql, params, type: 'delete' };
    }
    logger.warn(`[AQL_TRANSLATE_FOR_REMOVE] No matching pattern for: ${sql}`);
    return { sql, params, type: 'delete' };
  }

  _translateReturnLength(sql, params) {
    logger.debug(`[AQL_TRANSLATE_RETURN_LENGTH] Starting RETURN LENGTH translation for: ${sql}`);
    const match = sql.match(/RETURN\s+LENGTH\s*\((.+)\)/i);
    if (match) {
      const subquery = match[1];
      const translatedSub = this.translateQuery(subquery, params).sql;
      const finalSql = `SELECT COUNT() FROM (${translatedSub})`;
      logger.debug(`[AQL_TRANSLATE_RETURN_LENGTH] Translated to: ${finalSql}`);
      return { sql: finalSql, params, type: 'select' };
    }
    logger.warn(`[AQL_TRANSLATE_RETURN_LENGTH] No matching pattern for: ${sql}`);
    return { sql, params, type: 'select' };
  }

  _translateLetReturnLength(sql, params) {
    logger.debug(`[AQL_TRANSLATE_LET_RETURN_LENGTH] Starting LET RETURN LENGTH translation for: ${sql}`);
    const match = sql.match(/LET\s+(\w+)\s*=\s*\((.+)\)\s*RETURN\s+LENGTH\s*\((.+)\)/i);
    if (match) {
      const varName = match[1];
      const subquery1 = match[2];
      const subquery2 = match[3];
      const translatedSub1 = this.translateQuery(subquery1, params).sql;
      let finalSql;
      if (subquery2.trim() === varName) {
        finalSql = `WITH ${varName} AS (${translatedSub1}) SELECT size(${varName})`;
      } else {
        const translatedSub2 = this.translateQuery(subquery2, params).sql;
        finalSql = `WITH ${varName} AS (${translatedSub1}) SELECT COUNT() FROM (${translatedSub2})`;
      }
      logger.debug(`[AQL_TRANSLATE_LET_RETURN_LENGTH] Translated to: ${finalSql}`);
      return { sql: finalSql, params, type: 'select' };
    }
    logger.warn(`[AQL_TRANSLATE_LET_RETURN_LENGTH] No matching pattern for: ${sql}`);
    return { sql, params, type: 'select' };
  }

  _translateComplexLet(sql, params) {
    logger.debug(`[AQL_TRANSLATE_COMPLEX_LET] Starting COMPLEX LET translation for: ${sql}`);
    const match = sql.match(/LET\s+(\w+)\s*=\s*\((.+?)\)\s*(.+)/i);
    if (!match) {
      logger.warn(`[AQL_TRANSLATE_COMPLEX_LET] No matching pattern for: ${sql}`);
      return { sql, params, type: 'select' };
    }
    const varName = match[1];
    let subquery = match[2];
    let remaining = match[3];
    let isArrayIndex = false;
    if (remaining.startsWith('[0]')) {
      subquery += '[0]';
      remaining = remaining.substring(3).trim();
      isArrayIndex = true;
    }
    let translatedSub = this.translateQuery(subquery, params).sql;
    if (isArrayIndex) {
      translatedSub = `(${translatedSub})[0]`;
    }
    const translatedRemaining = this.translateQuery(remaining, params);
    const finalSql = `WITH ${varName} AS (${translatedSub}) ${translatedRemaining.sql}`;
    logger.debug(`[AQL_TRANSLATE_COMPLEX_LET] Translated to: ${finalSql}`);
    return { sql: finalSql, params, type: translatedRemaining.type };
  }

  _translateCoreForLoop(sql, params) {
    logger.debug(`[AQL_TRANSLATE_CORE_FOR_LOOP] Starting FOR loop translation for: ${sql}`);
    const clauseList = this._parseAqlClauses(sql);
    if (!clauseList.find((c) => c.type === 'FOR')) {
      logger.warn(`[AQL_TRANSLATE_CORE_FOR_LOOP] No FOR clause found for: ${sql}`);
      return { sql: this._translateExpression(sql), params, type: 'select' };
    }
    const forC = clauseList.find((c) => c.type === 'FOR').content;
    const forMatch = forC.match(/(\w+)\s+IN\s+(\w+)/i);
    if (!forMatch) {
      logger.warn(`[AQL_TRANSLATE_CORE_FOR_LOOP] Invalid FOR clause: ${forC}`);
      return { sql, params, type: 'select' };
    }
    const varName = forMatch[1];
    const coll = forMatch[2];
    let type = 'select';
    let finalSql = ` FROM ${coll} LET ${varName} = @this`;
    let selectClause = varName;
    let groupByClause = '';
    const aggVars = [];
    let hasAgg = false;
    let isGlobalAgg = false;
    let groupVar = null;
    let groupExpr = '';
    this.intoVar = '';
    const postWithClauses = [];
    const postCollectLets = [];
    let afterCollect = false;
    let havingClause = '';
    let returnContent = '';
    let limitSeen = false;
    // Whether a WHERE carried by a RETURN segment was written AFTER a
    // LIMIT: AQL limits then filters there, and the SQL form would filter
    // then limit. The LIMIT's word in the tail says nothing (it can be an
    // identifier or a literal).
    let returnWhereAfterLimit = false;
    // An UPDATE statement is assembled in SQL clause order (#2577): the
    // filters accumulate (a FILTER before, after, or written after the
    // RETURN token), SORT/LIMIT keep the order they were written in, and
    // the RETURN is emitted once at the end. Both are null when the
    // statement is not an UPDATE.
    const updateReturnPlan = clauseList.some((c) => c.type === 'UPDATE') ? this._updateReturnPlan(clauseList) : null;
    const updateParts = updateReturnPlan ? { filters: [], tail: '', setSql: '', collection: null } : null;
    if (clauseList.find((c) => c.type === 'RETURN')) {
      returnContent = clauseList.find((c) => c.type === 'RETURN').content;
      selectClause = this._translateReturnProjection(returnContent);
      // An UPDATE statement's RETURN is emitted once, at the end of the
      // assembly below (#2577).
      if (!updateReturnPlan && /^(OLD|NEW)$/.test(returnContent)) {
        finalSql += this._returnSuffix(returnContent);
      }
    }

    // A nested FOR that the join translation does not take (no
    // `inner._id == outer._to` to join on) reaches this path with its
    // clauses flattened. AQL's nested FOR is a CROSS PRODUCT, and SORT
    // and LIMIT are stream operators over the rows produced so far -
    // so the clauses of the inner loop become the global ORDER BY and
    // LIMIT of the joined stream, which is what AQL means here.
    for (const clause of clauseList) {
      if (clause.type === 'RETURN') {
        // A WHERE carried by THIS RETURN, written after a LIMIT: scan the
        // content only when a LIMIT was already seen (the common case pays
        // nothing), and only this clause's own text - a WHERE of an
        // earlier RETURN says nothing about this one.
        if (limitSeen && this._splitClauses(clause.content, ['WHERE']).length > 1) {
          returnWhereAfterLimit = true;
        }
        continue;
      }
      if (clause.type === 'FOR') continue;
      // AQL applies the clauses in the order they are written; the SQL form
      // applies every FILTER before the LIMIT, so a clause written after a
      // LIMIT would select different rows (#2581).
      // LET is not in the set: it is row-wise, so hoisting it into the WITH
      // clause returns the same rows.
      if (limitSeen && AFTER_LIMIT_REFUSED.has(clause.type)) {
        this._refuseClauseAfterLimit(clause.type);
      }
      if (clause.type === 'FILTER') {
        // An OPTIONS written inside the FILTER is a clause, not part of the
        // filter expression: the UPDATE assembly would carry it into the
        // WHERE as raw text (#2577 review).
        const translatedContent = this._translateExpression(
          updateParts ? this._whereExpression(clause.content) : clause.content
        );
        if (updateParts) {
          // The UPDATE assembly collects the filters and joins them last.
          // A COLLECT in an UPDATE is refused above, so afterCollect can
          // never be true here.
          updateParts.filters.push(translatedContent);
        } else if (!afterCollect) {
          finalSql += ` WHERE ${translatedContent}`;
        } else {
          havingClause += ` HAVING ${translatedContent}`;
        }
      } else if (clause.type === 'LET') {
        const letMatch = clause.content.match(/(\w+)\s*=\s*(.+)/i);
        if (!letMatch) continue;
        const letVar = letMatch[1];
        let expr = letMatch[2].trim();
        let isArrayIndex = false;
        if (expr.endsWith('[0]')) {
          isArrayIndex = true;
          expr = expr.slice(0, -3).trim();
        }
        let translatedExpr;
        if (expr.match(/^(FOR|LET|RETURN)\s+/i)) {
          translatedExpr = this.translateQuery(expr, params).sql;
        } else {
          translatedExpr = this._translateExpression(expr);
        }
        if (isArrayIndex) {
          translatedExpr = `(${translatedExpr})[0]`;
        }
        if (updateParts) {
          // A LET in an UPDATE statement cannot be carried into the
          // UPDATE assembly (a WITH clause is not part of it), and
          // dropping it silently would lose it (#2577 review) - wherever
          // it was written, COLLECT or not.
          throw new AqlUnsupportedShapeError(
            'A LET clause in an UPDATE statement cannot be expressed in the SQL form.'
          );
        } else if (afterCollect) {
          postCollectLets.push({ letVar, translatedExpr });
        } else {
          postWithClauses.push(`${letVar} = ${translatedExpr}`);
        }
      } else if (clause.type === 'COLLECT') {
        if (updateParts) {
          // The UPDATE assembly renders no GROUP BY: the grouping that
          // was meant to scope the write would be dropped, and the
          // update would hit every row (#2577 review).
          throw new AqlUnsupportedShapeError('A COLLECT in an UPDATE statement cannot be expressed in the SQL form.');
        }
        afterCollect = true;
        hasAgg = true;
        const collect = clause.content;
        if (collect.match(/AGGREGATE\s+/i)) {
          const aggMatch = collect.match(/AGGREGATE\s+(.+)/i);
          if (aggMatch) {
            selectClause = this._splitTopLevel(aggMatch[1])
              .map((agg) => {
                const [aggVar, expr] = agg.trim().split('=');
                // A fragment that is not a `var = FUNC(arg)` pair is not
                // readable: the split of the aggregate list can only be
                // so precise, and a malformed aggregate must not crash
                // the translator (#2534) - the raw text passes through.
                const funcMatch = expr && expr.match(/(\w+)\(/);
                if (!expr || !funcMatch) {
                  return `${expr || agg.trim()} AS ${aggVar.trim()}`;
                }
                const func = funcMatch[1].toUpperCase();
                const argsMatch = expr.match(/\(([^)]*)\)/);
                const args = this._splitTopLevel(argsMatch ? argsMatch[1] : '').map((a) =>
                  this._translateExpression(a.trim())
                );
                const funcValue = this.functionMap[func];
                let aggExpr;
                if (typeof funcValue === 'function') {
                  // The aggregate calls the handler DIRECTLY, so the
                  // handler's own guard (the arity of the aggregate
                  // function) would otherwise escape as an unhandled
                  // error: the call must pass through unchanged like
                  // every other wrong-arity call (#2534).
                  aggExpr = this._applyFunction(funcValue, args, expr.trim());
                } else {
                  aggExpr = `${funcValue || func}(${args.join(', ')})`;
                }
                aggVars.push(aggVar.trim());
                return `${aggExpr} AS ${aggVar.trim()}`;
              })
              .join(', ');
            isGlobalAgg = true;
          }
        } else if (collect.match(/WITH COUNT INTO/i)) {
          this.intoVar = collect.match(/WITH COUNT INTO\s+(\w+)/i)[1];
          selectClause = `COUNT(*) AS ${this.intoVar}`;
          aggVars.push(this.intoVar);
          isGlobalAgg = true;
        } else {
          // The group expression is everything after `var =` up to an
          // INTO clause, read with the file's clause scanner: the old
          // `[^ ]+` cut it at the first space, so a group function call
          // (DATE_FORMAT(u.ts, "%Y")) was truncated mid-call — both the
          // projected alias and the GROUP BY were invalid SQL (#2823).
          const intoSegments = this._splitClauses(collect, ['INTO']);
          const assignMatch = intoSegments[0].content.match(/^(\w+)\s*=\s*([\s\S]+)$/);
          if (assignMatch) {
            groupVar = assignMatch[1];
            groupExpr = this._translateExpression(assignMatch[2]);
            const intoMatch = intoSegments[1] ? intoSegments[1].content.match(/^(\w+)/) : null;
            this.intoVar = intoMatch ? intoMatch[1] : 'groups';
            groupByClause = ` GROUP BY ${groupExpr}`;
          }
        }
      } else if (clause.type === 'SORT') {
        const sortSql = ` ORDER BY ${this._translateExpression(clause.content)}`;
        if (updateParts) updateParts.tail += sortSql;
        else finalSql += sortSql;
      } else if (clause.type === 'LIMIT') {
        const limitSql = this._limitClause(clause.content);
        if (updateParts) updateParts.tail += limitSql;
        else finalSql += limitSql;
        limitSeen = true;
      } else if (clause.type === 'UPDATE') {
        // The payload is read outside the string literals: a `}` inside a
        // literal is content, not the end of the payload, and a nested
        // group is counted so the closing brace is the one that matches
        // the opening one (#2564). The payload ANCHOR is literal-aware too:
        // a `WITH {` inside a value is literal content, never the anchor
        // (#2871).
        const withMatch = this._matchOutsideLiterals(clause.content, /(\w+)\s+WITH\s+\{/gi);
        const payload = withMatch
          ? this._readBracedPayload(clause.content, withMatch.index + withMatch[0].length - 1)
          : null;
        if (payload) {
          const collection = clause.content.slice(payload.closeIndex + 1).match(/^\s*IN\s+(\w+)/i);
          if (collection) {
            // The statement is assembled after the loop, in SQL clause
            // order (#2577): the SET pairs, the target collection, and a
            // WHERE written after it are recorded here.
            updateParts.setSql = this._translateUpdatePayload(payload.content);
            updateParts.collection = collection[1];
            for (const trailingWhere of this._trailingWheres(
              clause.content.slice(payload.closeIndex + 1 + collection[0].length)
            )) {
              updateParts.filters.push(this._translateExpression(trailingWhere));
            }
            type = 'update';
          } else {
            // The payload was read but the target did not match: a
            // bind-variable target (`IN :coll`), an `INTO`, or a statement
            // truncated before the target. Degrading the statement into
            // the SELECT the FOR-loop assembly produces would make the
            // write a read - the write never happens and nothing says so
            // (#2869).
            throw new AqlUnsupportedShapeError(
              'An UPDATE target collection could not be read: the statement carries no `IN <collection>` ' +
                'after the payload, and a bind-variable or INTO target is not supported - ' +
                'the write must not degrade into a read.'
            );
          }
        } else if (withMatch) {
          // The payload is never closed: it cannot be read, and a WRITE
          // that cannot be read must not fall back to the SELECT the
          // statement would otherwise be - the caller answers 400 with
          // the cause instead (#2564).
          throw new AqlUnsupportedShapeError(
            "An UPDATE payload value could not be read: the payload's closing brace is missing."
          );
        } else {
          // The payload reader opens at a literal brace only, so a payload
          // written as an EXPRESSION (`WITH MERGE(...)`, a bind variable)
          // matched nothing: the statement silently became the SELECT the
          // FOR-loop assembly produces - a WRITE that reads as a READ
          // writes nothing and says nothing (#2860). Refusing is the honest
          // floor, the same contract as the never-closed payload above.
          throw new AqlUnsupportedShapeError(
            'An UPDATE payload could not be read: the statement carries no `{ … }` payload literal after WITH, ' +
              'and an expression payload is not supported by the FOR-loop translation - ' +
              'the write must not degrade into a read.'
          );
        }
      } else if (clause.type === 'REMOVE') {
        const match = clause.content.match(/(\w+)\s+IN\s+(\w+)/i);
        if (match) {
          const removeColl = match[2];
          finalSql = `DELETE FROM ${removeColl}` + finalSql.replace(` FROM ${coll} LET ${varName} = @this`, '');
          // The same prefix strip as the UPDATE branch (#2668).
          finalSql = this._stripVarPrefix(finalSql, varName);
          type = 'delete';
        }
      }
    }

    if (type === 'update') {
      // SQL clause order, once: UPDATE <coll> SET <pairs> WHERE <filters>
      // <ORDER BY / LIMIT> <RETURN>. The filters are the FILTER clauses
      // (wherever they were written) and the WHERE after the target
      // collection. The loop variable's prefix is stripped from the whole
      // statement (SET values included), but never from inside a string
      // literal.
      // A WHERE written after a LIMIT cannot be hoisted before it: AQL
      // limits then filters, the SQL form would filter then limit (#2577
      // review).
      if (returnWhereAfterLimit) this._refuseClauseAfterLimit('FILTER');
      const allFilters = updateParts.filters.concat(updateReturnPlan.extraFilters);
      finalSql = this._stripVarPrefix(
        `UPDATE ${updateParts.collection} SET ${updateParts.setSql}${this._whereSql(allFilters)}${updateParts.tail}${updateReturnPlan.returnSql}`,
        varName
      );
      logger.debug(`[AQL_TRANSLATE_CORE_FOR_LOOP] Translated to: ${finalSql}`);
      return { sql: finalSql, params, type };
    }
    {
      // An UPDATE clause never reaches this block: the UPDATE branch
      // either assembles the statement (returned above, in SQL clause
      // order) or refuses it (#2564, #2860, #2869).
      if (groupByClause) {
        finalSql += groupByClause;
      }

      if (hasAgg && !isGlobalAgg && groupVar) {
        if (returnContent === groupVar) {
          selectClause = groupExpr;
        } else {
          selectClause = selectClause.replace(new RegExp(`\\b${escapeRegExp(groupVar)}\\b`), groupExpr); // nosemgrep: eslint.detect-non-literal-regexp
        }
      }

      postCollectLets.forEach(({ letVar, translatedExpr }) => {
        selectClause = selectClause.replace(new RegExp(`\\b${escapeRegExp(letVar)}\\b`), translatedExpr); // nosemgrep: eslint.detect-non-literal-regexp
      });

      if (postWithClauses.length) {
        finalSql = ` WITH ${postWithClauses.join(', ')}` + finalSql;
      }

      if (type === 'select') {
        finalSql = `SELECT ${selectClause}` + finalSql;
      }

      if (havingClause) {
        finalSql += havingClause;
      }
    }

    logger.debug(`[AQL_TRANSLATE_CORE_FOR_LOOP] Translated to: ${finalSql}`);
    return { sql: finalSql, params, type };
  }

  /**
   * The expressions of the `WHERE` clauses written after the target
   * collection of an UPDATE ('IN users WHERE … WHERE …'), in order. A
   * `WHERE` inside a literal or glued to an attribute is content: the
   * file's one clause scanner decides. An OPTIONS inside any of them is
   * refused (it cannot be expressed), and so is an OPTIONS written
   * between the collection and the first WHERE, or with no WHERE at all:
   * it changes how the write behaves (ignoreErrors, keepNull), the SQL
   * form carries no OPTIONS, and dropping it silently would change the
   * write's meaning (#2671).
   *
   * @param {string} text - the text after the collection
   * @returns {string[]} the WHERE expressions, possibly empty
   */
  _trailingWheres(text) {
    // The leading-OPTIONS scan stays OUT of the WHERE gathering's
    // keywords: OPTIONS must not become a boundary of this split, or a
    // WHERE body that OPENS with the attribute `options`
    // (`WHERE options == 1`) would be split at the attribute and lose the
    // filter. Inside a WHERE body, _whereExpression keeps the operand
    // reading and refuses a real OPTIONS clause there. The text before
    // the first WHERE is the split's first segment (the whole text when
    // no WHERE follows): that region is no expression, so a
    // whitespace-delimited `options` at its head is itself an OPTIONS
    // keyword segment (index 1, refused) and only glue-attached text
    // (`usersoptions`) stays in segment 0 - every OPTIONS segment after
    // it is the clause, bare or not, because dropping it silently is the
    // defect this scan closes (#2671). The `i > 0` guard mirrors the
    // sibling scan in _whereExpression: segment 0 is the pre-keyword
    // text, never a judged clause.
    const wheres = this._splitClauses(text, ['WHERE']);
    const leadingSegments = this._splitClauses(wheres[0].content, ['OPTIONS']);
    if (leadingSegments.some((segment, i) => i > 0 && segment.keyword === 'OPTIONS')) {
      throw new AqlUnsupportedShapeError(
        'An OPTIONS clause after an UPDATE target collection cannot be expressed in the SQL form.'
      );
    }
    return wheres
      .filter((segment) => segment.keyword === 'WHERE')
      .map((segment) => this._whereExpression(segment.content))
      .filter((expr) => expr !== '');
  }

  /**
   * Render a filter list as the SQL WHERE clause. Each filter is
   * parenthesized when several are AND-joined: AQL's separate clauses are
   * ANDed, and a bare join would let an OR inside one change meaning
   * (`a == 1 OR b == 2` ANDed with `c == 3` is not `a == 1 OR (b == 2 AND
   * c == 3)`). A single filter keeps its own shape.
   *
   * @param {string[]} filters - the translated filters
   * @returns {string} ` WHERE …`, or ''
   */
  _whereSql(filters) {
    const joined = filters.length > 1 ? filters.map((part) => `(${part})`).join(' AND ') : filters.join('');
    return joined ? ` WHERE ${joined}` : '';
  }

  /**
   * Read a WHERE body, refusing an OPTIONS clause written inside it: OPTIONS
   * is a clause of its own, not part of the filter expression, so carrying
   * it into the WHERE would emit invalid SQL. Only a real OPTIONS clause
   * counts - `options == 1` (an attribute) and `u.options` stay content.
   *
   * @param {string} body - the text after the WHERE keyword
   * @returns {string} the filter expression
   */
  _whereExpression(body) {
    // The OPTIONS clause is `OPTIONS { … }`, `OPTIONS :bind` or a bare
    // `OPTIONS`: an attribute named `options` (`options == 1`, `a ==
    // options`, `a == 1 AND options`) is not one. Every segment after the
    // first is checked - a mid-expression `options` splits the body too -
    // and an EMPTY segment counts only when the text before it expects a
    // complete expression next (it does not end with an operator or a
    // conjunction: `a == options` and `AND options` are operands,
    // `a == 1 OPTIONS` is the clause). The leading-OPTIONS scan of
    // _trailingWheres deliberately does NOT share this predicate: its
    // region is no expression, so there every OPTIONS segment is the
    // clause.
    const options = this._splitClauses(body, ['OPTIONS']);
    const isOptionsClause = (segment, index) =>
      /^\s*\{/.test(segment.content) ||
      /^\s*:\w+\s*$/.test(segment.content) ||
      (/^\s*$/.test(segment.content) &&
        options[index - 1].content.trim() !== '' &&
        !/(==|!=|<=|>=|<|>|=|,|\(|\+|-|\*|\/|&&|\|\||!|\?|:|\bAND|\bOR|\bNOT|\bIN|\bXOR|\bLIKE|\bMOD)\s*$/i.test(
          options[index - 1].content
        ));
    if (options.some((segment, i) => i > 0 && isOptionsClause(segment, i))) {
      throw new AqlUnsupportedShapeError(
        'An OPTIONS clause follows a WHERE after the UPDATE target: it cannot be expressed in the SQL form.'
      );
    }
    return body.trim();
  }

  /**
   * Read an UPDATE statement's RETURN plan. AQL's `RETURN OLD`/`BEFORE`
   * maps to ArcadeDB's `RETURN BEFORE`, `RETURN NEW`/`AFTER` to
   * `RETURN AFTER`; any other RETURN expression has no UPDATE reading
   * (the statement modifies, it does not project), so it emits nothing.
   * Everything after the RETURN token is still clauses the loop applies
   * in order - a WHERE written there is a filter, not a projection.
   *
   * @param {{type: string, content: string}[]} clauseList - the parsed clauses
   * @returns {{returnSql: string, extraFilters: string[]}} the RETURN
   *   suffix and the WHERE expressions written after the RETURN token
   */
  _updateReturnPlan(clauseList) {
    let returnSql = '';
    const extraFilters = [];
    for (const clause of clauseList) {
      if (clause.type !== 'RETURN') continue;
      const content = clause.content.trim();
      if (content === '') continue;
      // The RETURN content is split with the file's clause scanner, so a
      // WHERE inside a literal or a `doc.where` attribute is content, and
      // only a real WHERE clause starts a filter (#2577 review).
      const segments = this._splitClauses(content, ['WHERE', 'OPTIONS']);
      const expression = segments[0].content.trim();
      const lead = expression.match(/^(OLD|NEW|BEFORE|AFTER)$/i);
      if (lead) {
        returnSql = this._returnSuffix(lead[1]);
      }
      // An UPDATE statement does not project, so a RETURN expression has
      // no SQL reading: the projection is dropped (a pre-existing defect
      // of the whole family, filed) but the update itself must still run.
      for (const segment of segments.slice(1)) {
        if (segment.keyword === 'WHERE') {
          // A bare WHERE carries no filter: pushing an empty one would
          // render as `AND ()` (#2577 review).
          const filter = this._whereExpression(segment.content);
          if (filter !== '') extraFilters.push(this._translateExpression(filter));
        } else {
          // An OPTIONS changes how the write behaves (ignoreErrors,
          // keepNull): silently dropping it would change the write's
          // meaning.
          throw new AqlUnsupportedShapeError(
            `An OPTIONS after an UPDATE RETURN cannot be expressed: '${content}' has no SQL reading.`
          );
        }
      }
    }
    return { returnSql, extraFilters };
  }

  /**
   * The SQL RETURN suffix of an AQL RETURN word: `OLD`/`BEFORE` map to
   * `RETURN BEFORE`, `NEW`/`AFTER` to `RETURN AFTER` - one mapping for
   * every site that needs it.
   *
   * @param {string} word - the AQL RETURN word
   * @returns {string} the SQL suffix
   */
  _returnSuffix(word) {
    return /^(OLD|BEFORE)$/i.test(word) ? ' RETURN BEFORE' : ' RETURN AFTER';
  }

  /**
   * Split a core-FOR query into its clauses. The scan is the file's ONE
   * clause scanner (`_splitClauses`): a keyword inside a quoted string
   * literal ('LIMIT 5' is a value, not a clause) or glued to surrounding
   * text (`q.filter` is a field access) is content, never a boundary
   * (#2530) — the old hand-rolled scan tracked parentheses only and
   * corrupted both.
   *
   * @param {string} sql - the AQL query
   * @returns {{type: string, content: string}[]} one entry per clause
   */
  _parseAqlClauses(sql) {
    const keywords = ['FOR', 'FILTER', 'LET', 'COLLECT', 'SORT', 'LIMIT', 'RETURN', 'REMOVE', 'UPDATE'];
    return this._splitClauses(sql, keywords)
      .filter((segment) => segment.keyword !== null)
      .map((segment) => ({ type: segment.keyword, content: segment.content }));
  }

  /**
   * The character spans of the string literals in an expression ('…' or
   * "…", backslash escapes included). Text inside a span is a VALUE:
   * the function translation never rewrites it, so a returned value
   * like 'CONCAT(a,b)' stays the value it is (#2515 review).
   *
   * @param {string} expr - the expression to scan
   * @returns {number[][]} [start, end) spans, end exclusive
   */
  _literalSpans(expr) {
    const spans = [];
    let quote = null;
    let start = -1;
    let i = 0;
    while (i < expr.length) {
      const char = expr[i];
      if (quote) {
        if (char === '\\' && i + 1 < expr.length) {
          i += 2;
          continue;
        }
        if (char === quote) {
          spans.push([start, i + 1]);
          quote = null;
        }
        i++;
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        start = i;
      }
      i++;
    }
    return spans;
  }

  /**
   * The first regex match that STARTS outside a string literal (the
   * regex must carry the global flag for matchAll). A match inside a
   * literal is literal content, never code — the join text inside a
   * literal is a VALUE, not the join (#2827).
   *
   * @param {string} text - the text to scan
   * @param {RegExp} regex - a global regex
   * @returns {RegExpMatchArray|null} the first match outside the literals
   */
  _matchOutsideLiterals(text, regex) {
    // The helper owns the stateful index: every caller wants a full scan,
    // and a /g regex reused across texts would otherwise start where its
    // last test stopped (matchAll inherits lastIndex).
    regex.lastIndex = 0;
    const spans = this._literalSpans(text);
    for (const match of text.matchAll(regex)) {
      const start = match.index;
      if (spans.some(([from, to]) => start >= from && start < to)) continue;
      return match;
    }
    return null;
  }

  /**
   * Whether the text is one complete expression: brackets balanced and
   * every literal closed. The nested-FOR match cuts a LET's subquery at
   * its first RETURN — the cut fragment is NOT complete and must keep
   * today's translation instead of being hoisted (#2840).
   *
   * @param {string} text - the text to test
   * @returns {boolean} true when brackets balance and no literal is open
   */
  _isCompleteExpression(text) {
    const spans = this._literalSpans(text);
    const tail = text.slice(spans.length ? spans[spans.length - 1][1] : 0);
    if (/['"]/.test(tail)) return false;
    let spanIndex = 0;
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      while (spanIndex < spans.length && spans[spanIndex][1] <= i) spanIndex++;
      if (spanIndex < spans.length && spans[spanIndex][0] <= i) continue;
      const char = text[i];
      if (char === '(' || char === '[' || char === '{') depth++;
      else if (char === ')' || char === ']' || char === '}') {
        depth--;
        if (depth < 0) return false;
      }
    }
    return depth === 0;
  }

  /**
   * The content of the brace group that opens at `openIndex`, and the
   * index of the brace that closes it. The scan skips the string
   * literals: a `}` inside a literal is content, never the end of the
   * group, and a nested group is counted so the closing brace is the
   * one that matches the opening one (#2564).
   *
   * @param {string} text - the text to scan
   * @param {number} openIndex - the index of the opening brace
   * @returns {{content: string, closeIndex: number}|null} the group's
   *   content and its closing brace, or null when the group is never
   *   closed
   */
  _readBracedPayload(text, openIndex) {
    let quote = null;
    let depth = 0;
    for (let i = openIndex; i < text.length; i++) {
      const char = text[i];
      if (quote) {
        if (char === '\\' && i + 1 < text.length) {
          i++;
          continue;
        }
        if (char === quote) quote = null;
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        continue;
      }
      if (char === '{') {
        depth++;
        continue;
      }
      if (char === '}') {
        depth--;
        if (depth === 0) {
          return { content: text.slice(openIndex + 1, i), closeIndex: i };
        }
      }
    }
    return null;
  }

  /**
   * Strip the loop variable's prefix (`u.`) from a statement or filter.
   * The strip is word-bounded: the prefix only when it starts a token of
   * its own, never inside an attribute name that ENDS in the variable's
   * name (`menu.` holds `u.` at its third character, and stripping there
   * corrupts it, #2668). A string literal keeps the prefix it holds: the
   * prefix inside a literal is a VALUE, and rewriting it would make the
   * statement match the wrong rows.
   *
   * The match is case-SENSITIVE, like AQL identifiers: `U.` is not the
   * loop variable `u.` (#2756).
   *
   * @param {string} text - the statement or filter to rewrite
   * @param {string} varName - the loop variable's name
   * @returns {string} the rewritten text
   */
  _stripVarPrefix(text, varName) {
    return this._replaceOutsideLiterals(
      text,
      new RegExp(`(?<![\\w.])${escapeRegExp(varName)}\\.`, 'g'), // nosemgrep: eslint.detect-non-literal-regexp
      () => ''
    );
  }

  /**
   * Replace the regex matches that START outside a string literal. A
   * match inside a literal is literal content and passes through
   * unchanged — `CONCAT('a,b', c)` still translates (its match starts
   * in code), while `'CONCAT(a,b)'` (a whole literal) does not.
   *
   * @param {string} expr - the expression to rewrite
   * @param {RegExp} regex - a global regex
   * @param {Function} replacer - (matchArray) => replacement
   * @returns {string} the rewritten expression
   */
  _replaceOutsideLiterals(expr, regex, replacer) {
    const spans = this._literalSpans(expr);
    let result = '';
    let last = 0;
    for (const match of expr.matchAll(regex)) {
      const start = match.index;
      if (spans.some(([from, to]) => start >= from && start < to)) continue;
      result += expr.slice(last, start) + replacer(match);
      last = start + match[0].length;
    }
    return result + expr.slice(last);
  }

  /**
   * Rewrite the string literals of an EMITTED expression from AQL escape
   * form to SQL escape form. AQL escapes a quote with a backslash (`\'`);
   * SQL escapes it by doubling (`''`). Every other backslash sequence
   * passes through untouched, and a backslash that escapes a backslash is
   * not a quote escape — the literal keeps its closing quote (#2532).
   *
   * The walk is quote-aware for the same reason the rest of the file is:
   * the literal's extent must survive the rewrite, or the doubled quote
   * would close it early.
   *
   * @param {string} expr - the emitted expression
   * @returns {string} the expression with SQL-escaped literals
   */
  _aqlLiteralsToSql(expr) {
    let result = '';
    let quote = null;
    let i = 0;
    while (i < expr.length) {
      const char = expr[i];
      if (quote) {
        if (char === '\\' && i + 1 < expr.length) {
          const escaped = expr[i + 1];
          // An escaped quote becomes SQL's doubled quote — the literal
          // continues, exactly as the escaped quote did.
          result += escaped === quote ? quote + quote : char + escaped;
          i += 2;
          continue;
        }
        if (char === quote) quote = null;
        result += char;
        i++;
        continue;
      }
      if (char === "'" || char === '"') quote = char;
      result += char;
      i++;
    }
    return result;
  }

  /**
   * Translate every call of ONE function-map key in the expression. The
   * name is matched whole — never as an attribute's tail, and never
   * inside a translated call such as `map.merge`, which the old
   * case-insensitive substring match rewrote into `map.map.merge…`
   * forever (#2822) — and the argument span is read BALANCED: the old
   * `[^)]*` cut a nested call of the same family
   * (MERGE(a, MERGE(b, c))) at its inner closing parenthesis and
   * translated the outer call from a fragment (#2822). The scan skips
   * the string literals: a call named in a literal is a VALUE. A call
   * whose argument span never closes passes through unchanged, like
   * every degenerate shape (#2534).
   *
   * @param {string} expr - the expression to rewrite
   * @param {string} key - the function-map key (the AQL call name)
   * @param {Function|string} value - the function-map value
   * @returns {string} the rewritten expression
   */
  _translateFunctionCalls(expr, key, value) {
    const spans = this._literalSpans(expr);
    const regex = new RegExp(`(?<![\\w.])${escapeRegExp(key)}\\s*\\(`, 'gi'); // nosemgrep: eslint.detect-non-literal-regexp
    let result = '';
    let last = 0;
    for (const match of expr.matchAll(regex)) {
      const start = match.index;
      // A match inside an already-translated call's span (the nested call
      // the outer one carried) is consumed: processing it again would
      // duplicate its arguments.
      if (start < last) continue;
      if (spans.some(([from, to]) => start >= from && start < to)) continue;
      const openIndex = start + match[0].length - 1;
      const argsText = this._readCallArguments(expr, openIndex, spans);
      if (argsText === null) continue;
      const end = openIndex + 1 + argsText.length + 1;
      const whole = expr.slice(start, end);
      const argArr = this._splitTopLevel(argsText);
      const translatedArgs = argArr.map((arg) => this._translateExpression(arg.trim()));
      let replacement;
      if (typeof value === 'function') {
        replacement = this._applyFunction(value, translatedArgs, whole);
      } else {
        replacement = translatedArgs.length === 0 ? value : `${value}(${translatedArgs.join(', ')})`;
      }
      result += expr.slice(last, start) + replacement;
      last = end;
    }
    return result + expr.slice(last);
  }

  /**
   * The argument span of a call whose opening parenthesis sits at
   * `openIndex`: the text between it and the parenthesis that CLOSES it,
   * or null when the call is never closed. Nesting is counted — a nested
   * call's arguments belong to it, not to this one — and the string
   * literals are skipped, so a parenthesis inside a literal is content
   * (#2822).
   *
   * @param {string} text - the expression holding the call
   * @param {number} openIndex - the index of the opening parenthesis
   * @param {number[][]} spans - the expression's literal spans, which the
   *   caller already derived
   * @returns {string|null} the argument text, or null when never closed
   */
  _readCallArguments(text, openIndex, spans) {
    let spanIndex = 0;
    let depth = 0;
    for (let i = openIndex; i < text.length; i++) {
      while (spanIndex < spans.length && spans[spanIndex][1] <= i) spanIndex++;
      if (spanIndex < spans.length && spans[spanIndex][0] <= i) continue;
      const char = text[i];
      if (char === '(') depth++;
      else if (char === ')') {
        depth--;
        if (depth === 0) return text.slice(openIndex + 1, i);
      }
    }
    return null;
  }

  _translateExpression(expr) {
    expr = this._replaceOutsideLiterals(expr, /\[\*\]/g, () => '[]');
    let oldExpr;
    let iterations = 0;
    const maxIterations = 100; // Prevent infinite loops
    do {
      oldExpr = expr;
      for (const [key, value] of Object.entries(this.functionMap)) {
        expr = this._translateFunctionCalls(expr, key, value);
      }
      iterations++;
      if (iterations > maxIterations) {
        logger.error('[AQL_TRANSLATE_EXPRESSION] Max iterations exceeded, potential infinite loop');
        return oldExpr;
      }
    } while (expr !== oldExpr);
    // The emit path converts AQL literal escapes to SQL ones, in one
    // place: the expression paths funnel through here, and the conversion
    // is idempotent (a doubled quote contains no backslash), so nested
    // calls that pass through again change nothing (#2532). The UPDATE
    // payload has its own split, which reads the separators outside the
    // literals (#2564).
    return this._aqlLiteralsToSql(expr);
  }

  translateInsert(collectionName, doc, options = {}) {
    logger.debug(
      `[AQL_TRANSLATE_INSERT] Starting translation for INSERT in ${collectionName} with doc: ${JSON.stringify(doc)}`
    );
    const params = { doc: JSON.stringify(doc) };
    let sql = `INSERT :doc INTO ${collectionName}`;
    if (options.returnNew) {
      sql += ' RETURN @this';
    } else if (options.returnOld) {
      sql += ' RETURN BEFORE';
    }
    logger.debug(`[AQL_TRANSLATE_INSERT] Translated INSERT SQL: ${sql}`);
    return { sql, params };
  }

  translateGet(collectionName, key) {
    logger.debug(`[AQL_TRANSLATE_GET] Starting translation for GET in ${collectionName} with key: ${key}`);
    const params = { key };
    const sql = `SELECT FROM ${collectionName} WHERE _key = :key LIMIT 1`;
    logger.debug(`[AQL_TRANSLATE_GET] Translated GET SQL: ${sql}`);
    return { sql, params };
  }

  translateUpdate(collectionName, key, newData, options = {}) {
    logger.debug(
      `[AQL_TRANSLATE_UPDATE] Starting translation for UPDATE in ${collectionName} with key: ${key}, newData: ${JSON.stringify(newData)}`
    );
    const params = { key, newData: JSON.stringify(newData) };
    let sql = `UPDATE ${collectionName} MERGE :newData WHERE _key = :key`;
    if (options.returnNew) {
      sql += ' RETURN AFTER';
    } else if (options.returnOld) {
      sql += ' RETURN BEFORE';
    } else if (options.keepNull === false) {
      sql += ' WHERE :newData IS NOT NULL';
    }
    logger.debug(`[AQL_TRANSLATE_UPDATE] Translated UPDATE SQL: ${sql}`);
    return { sql, params };
  }

  translateReplace(collectionName, key, newData, options = {}) {
    logger.debug(
      `[AQL_TRANSLATE_REPLACE] Starting translation for REPLACE in ${collectionName} with key: ${key}, newData: ${JSON.stringify(newData)}`
    );
    const params = { key, newData: JSON.stringify(newData) };
    let sql = `UPDATE ${collectionName} CONTENT :newData WHERE _key = :key`;
    if (options.returnNew) {
      sql += ' RETURN AFTER';
    } else if (options.returnOld) {
      sql += ' RETURN BEFORE';
    }
    logger.debug(`[AQL_TRANSLATE_REPLACE] Translated REPLACE SQL: ${sql}`);
    return { sql, params };
  }

  translateRemove(collectionName, key, options = {}) {
    logger.debug(`[AQL_TRANSLATE_REMOVE] Starting translation for REMOVE in ${collectionName} with key: ${key}`);
    const params = { key };
    let sql = `DELETE FROM ${collectionName} WHERE _key = :key`;
    if (options.returnOld) {
      sql += ' RETURN BEFORE';
    }
    logger.debug(`[AQL_TRANSLATE_REMOVE] Translated REMOVE SQL: ${sql}`);
    return { sql, params };
  }
}

module.exports = { AqlToSqlTranslator };

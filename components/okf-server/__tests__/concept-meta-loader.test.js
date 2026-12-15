'use strict';

jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));

const dbService = require('../shared-lib/db-connection-service');
const { loadConceptMeta, PAGE } = require('../lib/concept-meta-loader');
const { returnMembers } = require('./helpers/return-members');
const { cursorBindOf } = require('./helpers/cursor-bind');

// The pager's OWN contract (#2579): it is shared code now, so the rules it
// holds — the termination rule, the cursor it carries, the projection it
// builds, the loud failure — are pinned here, where a rewrite of the query's
// SHAPE cannot silently change them. The calling suites (concept-dedup,
// validation-service) pin the shape their own callers depend on.

const COLUMNS = { title: 'm.title' };

function rows(n, prefix = 'c') {
  return Array.from({ length: n }, (_, i) => ({
    concept_id: `${prefix}${String(i).padStart(4, '0')}`,
    title: 'T'
  }));
}

/** Serve `pages` in order; record every query the pager issued. */
async function read(repo_id, columns, pages, opts = {}) {
  const calls = [];
  dbService.getConnection.mockResolvedValue({
    query: jest.fn(async (text, binds) => {
      calls.push({ text: String(text), binds });
      return { all: async () => pages[calls.length - 1] || [] };
    })
  });
  const out = await loadConceptMeta(repo_id, columns, opts);
  return { out, calls };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('loadConceptMeta — the ONE paged reader of okf_concepts_meta with this filter', () => {
  test('the page size is the shipped 400 rows per pass', () => {
    // The loader owns the constant (one home); the SUITE pins its value —
    // 400 rows per pass is the load's memory/IO contract, and a suite that
    // compared the bind to the loader's own constant could never fail.
    expect(PAGE).toBe(400);
  });

  test('the walk is a KEYSET, not an offset', async () => {
    // The pager's central rule, pinned in the pager's own suite: the next
    // page starts AFTER the last id of the previous one. The cursor's BIND
    // NAME is read from the query, so the assertion survives a rename of it.
    const { calls } = await read('r1', COLUMNS, [[]]);
    const cursorBind = cursorBindOf(calls[0].text);
    expect(cursorBind).not.toBeNull();
    expect(calls[0].binds[cursorBind]).toBe('');
    expect(calls[0].text).not.toContain('@offset');
  });

  test('an empty corpus is one empty page and one query', async () => {
    const { out, calls } = await read('r1', COLUMNS, [[]]);
    expect(out).toEqual([]);
    expect(calls.length).toBe(1);
    expect(calls[0].binds).toMatchObject({ r: 'r1', last: '', page: PAGE });
  });

  test('a corpus smaller than one page stops after one query', async () => {
    const { out, calls } = await read('r1', COLUMNS, [rows(3)]);
    expect(out.length).toBe(3);
    expect(calls.length).toBe(1);
  });

  test('a corpus exactly one page long asks once more and stops on the empty page', async () => {
    // The termination rule: a FULL page is never the last page — the walk
    // asks again and ends on the short page that answers.
    const { out, calls } = await read('r1', COLUMNS, [rows(PAGE), []]);
    expect(out.length).toBe(PAGE);
    expect(calls.length).toBe(2);
    expect(calls[1].binds.last).toBe(`c${String(PAGE - 1).padStart(4, '0')}`);
  });

  test('the cursor is the last id of the previous page', async () => {
    const { calls } = await read('r1', COLUMNS, [rows(PAGE, 'a'), rows(PAGE, 'b'), []]);
    expect(calls.length).toBe(3);
    const cursorBind = cursorBindOf(calls[0].text);
    expect(cursorBind).not.toBeNull();
    expect(calls[0].binds[cursorBind]).toBe('');
    expect(calls[1].binds[cursorBind]).toBe(`a${String(PAGE - 1).padStart(4, '0')}`);
    expect(calls[2].binds[cursorBind]).toBe(`b${String(PAGE - 1).padStart(4, '0')}`);
  });

  test("the projection is the caller's columns plus concept_id", async () => {
    const { calls } = await read('r1', { title: 'm.title', body: 'm.body' }, [[]]);
    // the MEMBER SET, not the string: the row is the same whatever order the
    // RETURN clause lists its members in.
    expect(returnMembers(calls[0].text).sort()).toEqual(['body', 'concept_id', 'title']);
    // and the EXPRESSION travels verbatim — a member set alone would not see
    // a projection that changed what it reads.
    expect(calls[0].text).toContain('body: m.body');
    expect(calls[0].text).toContain('title: m.title');
  });

  test('a caller with no columns is refused before any query', async () => {
    await expect(read('r1', {}, [[]])).rejects.toThrow(/columns/);
    expect(dbService.getConnection).not.toHaveBeenCalled();
  });

  test('a caller that passes a LIST of columns is refused before any query', async () => {
    // The seam is alias -> expression: a list (the shape this pager replaced)
    // would build `0: title: m.title` and fail in the database, not here.
    await expect(read('r1', ['title: m.title'], [[]])).rejects.toThrow(/columns/);
    expect(dbService.getConnection).not.toHaveBeenCalled();
  });

  test('a caller whose alias is not an identifier is refused before any query', async () => {
    // The alias IS the member's name in the RETURN clause.
    await expect(read('r1', { 'title: m.title': 'm.title' }, [[]])).rejects.toThrow(/identifier/);
    expect(dbService.getConnection).not.toHaveBeenCalled();
  });

  test('a caller that projects concept_id again is refused before any query', async () => {
    // The loader owns the cursor column: a second member of that name would
    // shadow it in the RETURN clause, and the walk would carry a cursor the
    // caller chose.
    await expect(read('r1', { concept_id: 'm.other' }, [[]])).rejects.toThrow(/concept_id/);
    expect(dbService.getConnection).not.toHaveBeenCalled();
  });

  test('a row whose concept_id is not a string fails LOUDLY, not silently', async () => {
    // The FILTER excludes such a row and a missing id sorts FIRST, so the
    // database cannot hand one back — but a row whose id is not a string has
    // no place in a walk keyed by that id (the callers key their groups by
    // it), and a quiet truncation is the defect this pager exists to remove.
    const bad = rows(PAGE);
    bad[PAGE - 1].concept_id = null;
    await expect(read('r1', COLUMNS, [bad])).rejects.toThrow(/concept_id/);
  });

  test('onPage reports the rows read so far', async () => {
    const totals = [];
    await read('r1', COLUMNS, [rows(PAGE), rows(2), []], { onPage: (total) => totals.push(total) });
    expect(totals).toEqual([PAGE, PAGE + 2]);
  });

  // #2559 — the guarantee the docstring states, pinned as BEHAVIOUR: the load
  // is PAGED (the driver never sees the whole corpus in one query) but the
  // rows are ACCUMULATED and returned whole. The analysis downstream is
  // whole-corpus by construction (near-dup compares globally, union-find and
  // in-degree span the repo), so a loader that streamed or dropped pages
  // would change its groups. This test certifies the limitation on purpose:
  // a rewrite into a streaming loader must fail here and go change the
  // docstring with it, never silently.
  test('the rows of every page are ACCUMULATED and returned in order', async () => {
    const page1 = rows(PAGE, 'a');
    const page2 = rows(2, 'b');
    const { out } = await read('r1', COLUMNS, [page1, page2, []]);
    expect(out.length).toBe(PAGE + 2);
    // identity, not a re-read: the returned rows ARE the served ones
    expect(out[0]).toBe(page1[0]);
    expect(out[PAGE - 1]).toBe(page1[PAGE - 1]);
    expect(out[PAGE]).toBe(page2[0]);
    expect(out[PAGE + 2 - 1]).toBe(page2[1]);
  });

  // #2559 / #2203 — the event loop breathes BETWEEN pages: the turn the pager
  // yields on must run before the next page is asked for. A corpus shorter
  // than one page has no second page to breathe before, so only the
  // multi-page shape discriminates a real yield from none.
  test('the event loop turn runs between two pages, before the next query', async () => {
    const events = [];
    dbService.getConnection.mockResolvedValue({
      query: jest.fn(async (text) => {
        events.push('query');
        if (events.filter((e) => e === 'query').length === 1) {
          setImmediate(() => events.push('tick')); // queued while page 1 is served
        }
        const n = events.filter((e) => e === 'query').length;
        return { all: async () => (n === 1 ? rows(PAGE, 'a') : n === 2 ? rows(2, 'b') : []) };
      })
    });
    await loadConceptMeta('r1', COLUMNS);
    // page 1 is full, page 2 is short: two queries, and the turn queued during
    // the first ran BEFORE the second was issued.
    expect(events).toEqual(['query', 'tick', 'query']);
  });
});

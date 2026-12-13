'use strict';

jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));

const dbService = require('../shared-lib/db-connection-service');
const { conceptMetaPages, PAGE } = require('../lib/concept-meta-loader');

// The pager's OWN contract (#2579): it is shared code now, so the rules it
// holds — the termination rule, the cursor it carries, the loud failure —
// are pinned here, where a rewrite of the query's SHAPE cannot silently
// change them. The calling suites (concept-dedup, validation-service) pin
// the shape their own callers depend on.

const COLUMNS = ['title: m.title'];

function rows(n, prefix = 'c') {
  return Array.from({ length: n }, (_, i) => ({
    concept_id: `${prefix}${String(i).padStart(4, '0')}`,
    title: 'T'
  }));
}

/** Serve `pages` in order; record every query the pager issued. */
async function walk(repo_id, opts, pages) {
  const calls = [];
  dbService.getConnection.mockResolvedValue({
    query: jest.fn(async (text, binds) => {
      calls.push({ text: String(text), binds });
      return { all: async () => pages[calls.length - 1] || [] };
    })
  });
  const out = [];
  for await (const page of conceptMetaPages(repo_id, opts)) {
    out.push(...page);
  }
  return { out, calls };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('conceptMetaPages — the ONE paged reader of okf_concepts_meta with this filter', () => {
  test('the walk is a KEYSET, not an offset', async () => {
    // The pager's central rule, pinned in the pager's own suite: the next
    // page starts AFTER the last id of the previous one.
    const { calls } = await walk('r1', { columns: COLUMNS }, [[]]);
    expect(calls[0].text).toContain('m.concept_id > @last');
    expect(calls[0].text).not.toContain('@offset');
  });

  test('an empty corpus is one empty page and one query', async () => {
    const { out, calls } = await walk('r1', { columns: COLUMNS }, [[]]);
    expect(out).toEqual([]);
    expect(calls.length).toBe(1);
    expect(calls[0].binds).toMatchObject({ r: 'r1', last: '', page: PAGE });
  });

  test('a corpus smaller than one page stops after one query', async () => {
    const { out, calls } = await walk('r1', { columns: COLUMNS }, [rows(3)]);
    expect(out.length).toBe(3);
    expect(calls.length).toBe(1);
  });

  test('a corpus exactly one page long asks once more and stops on the empty page', async () => {
    // The termination rule: a FULL page is never the last page — the walk
    // asks again and ends on the short page that answers.
    const { out, calls } = await walk('r1', { columns: COLUMNS }, [rows(PAGE), []]);
    expect(out.length).toBe(PAGE);
    expect(calls.length).toBe(2);
    expect(calls[1].binds.last).toBe(`c${String(PAGE - 1).padStart(4, '0')}`);
  });

  test('the cursor is the last id of the previous page', async () => {
    // pageSize 2 keeps the fixture small: every page but the last is FULL,
    // which is what makes the walk ask for the next one.
    const { calls } = await walk('r1', { columns: COLUMNS, pageSize: 2 }, [rows(2, 'a'), rows(2, 'b'), []]);
    expect(calls.length).toBe(3);
    expect(calls[0].binds.last).toBe('');
    expect(calls[1].binds.last).toBe('a0001');
    expect(calls[2].binds.last).toBe('b0001');
  });

  test("the projection is the caller's columns plus concept_id", async () => {
    const { calls } = await walk('r1', { columns: ['title: m.title', 'body: m.body'] }, [[]]);
    // the MEMBER SET, not the string: the row is the same whatever order the
    // RETURN clause lists its members in.
    const members = [.../RETURN \{([\s\S]*)\}/.exec(calls[0].text)[1].matchAll(/(\w+):/g)].map((m) => m[1]);
    expect(members.sort()).toEqual(['body', 'concept_id', 'title']);
  });

  test('a caller with no columns is refused before any query', async () => {
    await expect(walk('r1', { columns: [] }, [[]])).rejects.toThrow(/columns/);
    expect(dbService.getConnection).not.toHaveBeenCalled();
  });

  test('a caller that projects concept_id again is refused before any query', async () => {
    // The loader owns the cursor column: a second member of that name would
    // shadow it in the RETURN clause, and the walk would carry a cursor the
    // caller chose.
    await expect(walk('r1', { columns: ['concept_id: m.other'] }, [[]])).rejects.toThrow(/concept_id/);
    expect(dbService.getConnection).not.toHaveBeenCalled();
  });

  test('a column that declares TWO members is refused before any query', async () => {
    // One column string is one RETURN member: a comma outside any
    // parenthesis would smuggle a second one in.
    await expect(walk('r1', { columns: ['title: m.title, body: m.body'] }, [[]])).rejects.toThrow(/concept_id/);
    expect(dbService.getConnection).not.toHaveBeenCalled();
  });

  test('a column whose expression carries a comma is ONE member', async () => {
    // SUBSTRING(m.body, 0, 24000) is one member — the comma is inside the
    // expression's own argument list.
    const { calls } = await walk('r1', { columns: ['body_head: SUBSTRING(m.body, 0, 24000)'] }, [[]]);
    expect(calls.length).toBe(1);
    expect(calls[0].text).toContain('body_head: SUBSTRING(m.body, 0, 24000)');
  });

  test('a row whose concept_id is not a string fails LOUDLY, not silently', async () => {
    // The FILTER excludes such a row and a missing id sorts FIRST, so the
    // database cannot hand one back — but a cursor that is not an id would
    // end the walk quietly, and a quiet truncation is the defect this pager
    // exists to remove. The walk says so instead.
    const bad = rows(PAGE);
    bad[PAGE - 1].concept_id = null;
    await expect(walk('r1', { columns: COLUMNS }, [bad])).rejects.toThrow(/concept_id/);
  });
});

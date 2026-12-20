// #1172: the reader side of the crawl split (ingest-service splitBySourceMarkers,
// the legacy dataprep re-ingest path) must derive concept IDENTITIES with the
// SAME helpers the author side (crawl-conversion-service) uses — one grammar,
// so re-splitting the same crawl file never yields different concept ids/titles
// than the original conversion produced. The drift list this pins shut:
// path fallbacks crawl-<fileId>-N vs crawl-page-N; titles raw-heading/raw-URL
// vs link-unwrapped+unslugified+cleaned.
const { splitBySourceMarkers } = require('../src/host/composition').ingestService;
const { conceptPathForUrl, deriveTitleFromUrl, deriveTitleFromBody, cleanTitle } =
  require('../src/host/composition').crawlConversionService;

const FILE = 'file-abc-123';

// A representative multi-page crawl document: the marker format the crawler
// writes, with the title shapes the drift list names (markdown links in
// headings, slugged URL segments, root URLs, no-URL pages, messy headings).
const RAW = [
  // The shape the REAL producers write (crawlWorker.js / fileService.js):
  // '## Source: <url>' then a BLANK line, then MULTI-LINE markdown.
  '## Source: https://en.wikipedia.org/wiki/100_metres_hurdles',
  '',
  '## [Russo-Ukrainian War](https://example.com/war) \u2014 overview',
  '',
  'Body text one.',
  'Body line two.',
  '',
  '## Source: https://example.com/',
  '',
  '## Root Page: A Guide',
  '',
  'Body text two.',
  '',
  '## Source: ',
  '',
  '## The #### messy _heading_ [with a link](https://x.y) end',
  '',
  'Body text three.',
  'Body line two.'
].join('\n');

describe('#1172 the crawl re-split identity contract (reader === author)', () => {
  const concepts = splitBySourceMarkers(RAW, FILE);

  it('derives each concept path with the author-side conceptPathForUrl', () => {
    const urls = ['https://en.wikipedia.org/wiki/100_metres_hurdles', 'https://example.com/', ''];
    concepts.forEach((c, i) => {
      expect(c.path).toBe(conceptPathForUrl(urls[i], i + 1));
    });
    // and the no-URL page falls back to the author’s crawl-page-N form,
    // never the reader’s legacy crawl-<fileId>-N form
    expect(concepts[2].path).toBe('crawl-page-3.md');
    expect(concepts[2].path).not.toContain(FILE);
    // MULTI-LINE bodies survive the split (a truncating terminator would
    // cut every page to its first line or empty it entirely)
    expect(concepts[0].body).toContain('Body line two.');
    expect(concepts[2].body).toContain('Body line two.');
    expect(concepts[2].body).toContain('## The');
  });

  it('derives each concept title with the author-side chain (url segment, then heading, then path slug — all cleaned)', () => {
    const urls = ['https://en.wikipedia.org/wiki/100_metres_hurdles', 'https://example.com/', ''];
    concepts.forEach((c, i) => {
      const authorTitle =
        deriveTitleFromUrl(urls[i]) || deriveTitleFromBody(c.body) || cleanTitle(c.path.replace(/\.md$/, ''));
      expect(c.frontmatter.title).toBe(authorTitle);
    });
    // concrete: the slugged URL segment wins, unslugified — not the raw
    // heading, and never the raw URL
    expect(concepts[0].frontmatter.title).toBe('100 metres hurdles');
    // the no-URL page falls back to the CLEANED heading (markdown stripped)
    expect(concepts[2].frontmatter.title).toBe('The messy heading with a link end');
    // titles are never raw URLs
    concepts.forEach((c) => expect(c.frontmatter.title.startsWith('http')).toBe(false));
  });
});

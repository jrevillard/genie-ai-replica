// #1172: the ONE crawl-identity grammar — slug a URL to a concept path and
// derive a human title. Leaf module (requires only ./slug): BOTH sides of the
// crawl split require it top-level. It must stay leaf — crawl-conversion-
// service top-level-requires ingest-service, so anything conversion imports
// top-level must not import conversion back (the cycle that broke one of the
// two services in every process, caught in the !1485 review).
const { slugify: slugSSOT } = require('./slug');

/** Slug a URL/path to a concept path (the #1190 SSOT's base grammar). */
function conceptPathForUrl(url, fallbackIndex) {
  if (!url) return `crawl-page-${fallbackIndex}.md`;
  try {
    const u = new URL(url);
    const slug = slugSSOT(`${u.hostname}${u.pathname}`);
    return (slug || `crawl-page-${fallbackIndex}`) + '.md';
  } catch {
    return `crawl-page-${fallbackIndex}.md`;
  }
}

/** Clean a derived title: UNWRAP links (keep the anchor text — a heading
 * like '## [Russo-Ukrainian War](…) — overview' keeps its name; the URL is
 * metadata, not a name), unslugify, strip markdown tokens, collapse
 * whitespace, cap length. Titles feed the file list, search and dedup —
 * they must be human names, never raw markdown (David, 2026-09-06). */
function cleanTitle(raw) {
  return String(raw || '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // [text](url) -> text (the URL is never a name)
    .replace(/%20/g, ' ')
    .replace(/_/g, ' ')
    .replace(/[#`*>~[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** (1) The source URL's last path segment, unslugified: '100_metres_hurdles'
 * -> '100 metres hurdles'. Empty for root/query-only URLs. */
function deriveTitleFromUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    if (!seg || /^index\.(html?|php)$/i.test(seg)) return '';
    return cleanTitle(decodeURIComponent(seg).replace(/\.(html?|php|aspx?)$/i, ''));
  } catch {
    return '';
  }
}

/** (2) The page's first H1/heading. */
function deriveTitleFromBody(body) {
  const m = body.match(/^#{1,2}\s+(.+)$/m);
  return m ? cleanTitle(m[1]) : '';
}

module.exports = { conceptPathForUrl, cleanTitle, deriveTitleFromUrl, deriveTitleFromBody };

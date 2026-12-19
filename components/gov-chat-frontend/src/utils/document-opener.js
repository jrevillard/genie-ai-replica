// src/utils/document-opener.js — Shared helpers for opening repository
// documents. The repository serves files behind Bearer auth, so a plain
// link cannot carry the session — the fetch-blob flow is the only way to
// hand the browser a viewable document.

import MarkdownIt from 'markdown-it';
import conceptService from '../services/conceptService';

/**
 * Whether a stored url points outside the repository.
 * @param {String} url
 * @returns {Boolean}
 */
export function isExternalUrl(url) {
  if (!url) return false;
  const isHttp = url.startsWith('http://') || url.startsWith('https://');
  const isPlaceholder = url.includes('<HOST>') || url.includes('<PORT>');
  // A URL is considered external only if it's a valid HTTP link AND not a
  // placeholder.
  return isHttp && !isPlaceholder;
}

// ---------------------------------------------------------------------------
// OKF concept sources (CAP-2/CAP-3, chat-source resolution). A concept has NO
// doc-repository file (content-only chunking) — the open/download flows go
// through the okf-server concept route under the caller's own scope, never
// through the /api/files URL family. An unavailable concept (restricted repo,
// retracted, deleted) resolves to OKF_CONCEPT_UNAVAILABLE so the callers can
// render an honest "unavailable" notice instead of a generic open error.
// ---------------------------------------------------------------------------

/** Error shape for a concept that exists as a citation but cannot be served. */
export function okfConceptUnavailable(message) {
  const err = new Error(message || 'OKF concept content is not available');
  err.code = 'OKF_CONCEPT_UNAVAILABLE';
  return err;
}

/** Fetch one concept's meta row through conceptService (user bearer, per-request scope authz). */
export async function fetchOkfConcept(repoId, conceptId, { bundleVersion } = {}) {
  if (!repoId || !conceptId) throw okfConceptUnavailable();
  let meta;
  try {
    // A carried citation version (#2113) pins the read: the route flags a
    // version mismatch additively, and the flag rides the meta back for
    // the surface to show. No pin carried = the shipped two-arg call —
    // the shipped shape stays the shipped shape.
    const opts = bundleVersion ? { bundleVersion } : undefined;
    meta = opts ? await conceptService.get(repoId, conceptId, opts) : await conceptService.get(repoId, conceptId);
  } catch (err) {
    // A 403 is a correct authz refusal for THIS concept (the closed-mode
    // scope gate; open mode has no 403 on this route) — render it as the
    // same honest "not available" the anti-enumeration 404 gets, not a
    // generic open failure (review fix 2026-11-07).
    if (err && err.status === 403) throw okfConceptUnavailable();
    throw err;
  }
  // conceptService maps 404/501 → null: the concept is gone or fenced (404 is
  // the anti-enumeration denial for restricted repos too).
  if (!meta) throw okfConceptUnavailable();
  return meta;
}

/** The concept's display title: frontmatter title, else the humanized id. */
export function okfConceptTitle(meta, conceptId) {
  const t = meta && meta.frontmatter && meta.frontmatter.title;
  return (typeof t === 'string' && t.trim()) || String(conceptId).replace(/_/g, ' ').trim();
}

/** The repository that serves a concept was resolved. */
export const OKF_REPO_RESOLVED = 'resolved';
/** No visible repository holds the concept (404 is the anti-enumeration refusal). */
export const OKF_REPO_UNAVAILABLE = 'unavailable';
/** The resolution failed for any other reason — a transport failure, a rejected session. */
export const OKF_REPO_FAILED = 'failed';

/**
 * Resolve the repository that serves a concept whose citation row carries
 * none (#2184). A pre-CAP-1 row names its concept but not its repository;
 * okf-server answers GET /api/okf/concepts/resolve-repo with the
 * caller-visible holding repository — the same live resolution the mobile
 * opener performs.
 *
 * The outcome carries WHY it failed, because the surfaces owe the user
 * different answers: a refusal is an unavailability claim the server made;
 * any other failure (a transport failure, a rejected session) proves
 * nothing about availability and answers the generic open error. ONE table
 * for every surface.
 *
 * @param {String} conceptId
 * @returns {Promise<{repoId: String|null, status: String}>}
 */
export async function resolveOkfRepoId(conceptId) {
  if (!conceptId) return { repoId: null, status: OKF_REPO_UNAVAILABLE };
  try {
    const resolved = await conceptService.resolveRepo(conceptId);
    if (resolved && resolved.repo_id) return { repoId: resolved.repo_id, status: OKF_REPO_RESOLVED };
    return { repoId: null, status: OKF_REPO_UNAVAILABLE };
  } catch {
    // A rejected session gets the generic error too: the login redirect is
    // NOT guaranteed (the axios-instance 401 interceptor redirects only when
    // the stored user is missing or expired), so silence here would be a dead click.
    return { repoId: null, status: OKF_REPO_FAILED };
  }
}

/**
 * The answer a surface owes when the repository could not be resolved:
 * the honest "not available" notice for a refusal, the generic open error
 * for anything else (a failure proves nothing about availability — an
 * unanswered click is never an answer).
 *
 * @param {String} status one of the OKF_REPO_* values
 * @returns {{level: String, key: String, fallback: String}}
 */
export function okfRepoFailureNotice(status) {
  if (status === OKF_REPO_UNAVAILABLE) {
    return {
      level: 'info',
      key: 'chatbot.okfSourceUnavailable',
      fallback: 'This source is not available to view.'
    };
  }
  return {
    level: 'error',
    key: 'chatbot.documentOpenError',
    fallback: 'Could not open the document'
  };
}

/**
 * #2594 — the BROWSER CARD's title: frontmatter title, else the stored
 * meta title. ONE spelling of the rungs the browser's selectedTitle
 * computed renders and translateBrowserConcept translates — the drift
 * failure mode (the hook translates a field the dialog no longer renders,
 * a quiet no-op) dies here. Whitespace-only rungs fall through, so the
 * caller's own final fallback (the humanized id) applies.
 */
export function browserCardTitle(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const fm = meta.frontmatter;
  if (fm && typeof fm.title === 'string' && fm.title.trim()) return fm.title;
  if (typeof meta.title === 'string' && meta.title.trim()) return meta.title;
  return '';
}

/**
 * #2594 — the BROWSER CARD's title: frontmatter title, else the stored
 * meta title. ONE spelling of the rungs the browser's selectedTitle
 * computed renders and translateBrowserConcept translates — the drift
 * failure mode (the hook translates a field the dialog no longer renders,
 * a quiet no-op) dies here. Whitespace-only rungs fall through, so the
 * caller's own final fallback (the humanized id) applies.
 */
export function browserCardTitle(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const fm = meta.frontmatter;
  if (fm && typeof fm.title === 'string' && fm.title.trim()) return fm.title;
  if (typeof meta.title === 'string' && meta.title.trim()) return meta.title;
  return '';
}

/**
 * Open a concept as rendered markdown in a new tab (the viewbrowser
 * equivalent for OKF concepts).
 * @param {String} repoId
 * @param {String} conceptId
 */
export async function openOkfConcept(repoId, conceptId) {
  const meta = await fetchOkfConcept(repoId, conceptId);
  const title = okfConceptTitle(meta, conceptId);
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
  const rendered = md.render(String(meta.body || ''));
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<title>${title.replace(/[<>&]/g, '')}</title>` +
    '<style>body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:52rem;line-height:1.55;color:#1a1a1a;padding:0 1rem}' +
    'h1,h2,h3{line-height:1.25}code,pre{background:#f4f4f4;border-radius:4px;font-family:ui-monospace,monospace}' +
    'pre{padding:.75rem;overflow:auto}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:.35rem .5rem}' +
    'img{max-width:100%}</style></head><body>' +
    `<h1>${title.replace(/[<>&]/g, '')}</h1>` +
    rendered +
    '</body></html>';
  const blobUrl = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  // A popup blocker answers null and swallows the tab: that is a FAILURE
  // the caller owes the user a notice for, not a silent success — the
  // transient-activation window only ever narrows as the awaits in front
  // of this open pile up.
  const opened = window.open(blobUrl, '_blank');
  setTimeout(() => URL.revokeObjectURL(blobUrl), 100);
  if (!opened) throw new Error('The browser blocked the new tab');
  return opened;
}

/**
 * Download a concept's markdown body as <title>.md.
 * @param {String} repoId
 * @param {String} conceptId
 */
export async function downloadOkfConcept(repoId, conceptId) {
  const meta = await fetchOkfConcept(repoId, conceptId);
  const title = okfConceptTitle(meta, conceptId);
  const blob = new Blob([String(meta.body || '')], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  // \p{L}\p{N} (unicode property escapes) keep non-Latin titles readable —
  // the ASCII \w turned any Arabic/Chinese title into all-underscores
  // (review fix 2026-11-07; the UI ships 14 locales).
  a.download = `${title.replace(/[^\p{L}\p{N}\-. ]+/gu, '_')}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 100);
}

/**
 * Resolve a concept's real title for a citation card (async id → title swap).
 * Returns null when the concept cannot be fetched — the caller keeps the
 * fallback title (never blocks render).
 * @param {String} repoId
 * @param {String} conceptId
 */
export async function fetchOkfConceptTitle(repoId, conceptId) {
  try {
    const meta = await fetchOkfConcept(repoId, conceptId);
    return okfConceptTitle(meta, conceptId);
  } catch {
    return null;
  }
}

/**
 * Fetch a repository document with the session token and open the browser
 * on a blob URL (revoked shortly after).
 * @param {String} docId - Repository file id
 * @param {String} accessToken - OIDC access token
 */
export async function openRepositoryDocument(docId, accessToken) {
  if (!docId) return;
  if (!accessToken) throw new Error('Authentication token not found. Unable to open internal document.');
  const fileUrl = `${window.location.origin}/api/files/${docId}/viewbrowser`;
  const response = await fetch(fileUrl, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });
  if (!response.ok) {
    // W5 (CAP-4): the status rides the error so callers can distinguish an
    // honest refusal (D4's 403 OKF_RESTRICTED, a 404) from a transient
    // failure — additive; existing callers only read the message.
    const err = new Error(`Network response was not ok: ${response.statusText}`);
    err.status = response.status;
    throw err;
  }
  const fileBlob = await response.blob();
  const blobUrl = URL.createObjectURL(fileBlob);
  window.open(blobUrl, '_blank');
  setTimeout(() => URL.revokeObjectURL(blobUrl), 100);
}

// ---------------------------------------------------------------------------
// OKF ORIGINAL SOURCE documents (CAP-4/W5, chat-source resolution). A concept
// card can name the doc-repository documents the concept ORIGINATED from
// (narrowed sources[] from the CAP-2 route). Those open through the legacy
// fetch-blob flow; the D4 serve-refusal (403 OKF_RESTRICTED) and a gone file
// (404) resolve to the honest unavailable code — never a generic open error.
// ---------------------------------------------------------------------------

/** Error shape for an original-source document that cannot be served. */
export function okfSourceDocUnavailable(message) {
  const err = new Error(message || 'OKF original source is not available');
  err.code = 'OKF_SOURCE_UNAVAILABLE';
  return err;
}

/**
 * Open a concept's original source document in a new tab.
 * @param {String} fileId - the doc-repository file id from the concept's sources
 * @param {String} accessToken - OIDC access token
 */
export async function openOkfSource(fileId, accessToken) {
  if (!fileId) throw okfSourceDocUnavailable();
  try {
    await openRepositoryDocument(fileId, accessToken);
  } catch (err) {
    // 403 = the D4 serve refusal (restricted repo, caller without the scope
    // or role); 404 = the file is gone. Both are honest unavailability.
    if (err && (err.status === 403 || err.status === 404)) throw okfSourceDocUnavailable();
    throw err;
  }
}

/**
 * Map a file name (or extension) to a badge label and tone for the
 * document families the platform supports. Pure CSS + text, so every
 * mark stays license-free.
 * @param {String} name - File name, extension, or upper-case type label
 * @returns {{label: String, tone: String}}
 */
export function fileTypeBadge(name) {
  const n = String(name || '').toLowerCase();
  const ext = n.includes('.') ? n.split('.').pop() : n;
  if (ext === 'pdf') return { label: 'PDF', tone: 'danger' };
  if (['doc', 'docx'].includes(ext)) return { label: 'DOC', tone: 'info' };
  if (['xls', 'xlsx', 'csv'].includes(ext)) return { label: 'XLS', tone: 'success' };
  if (['ppt', 'pptx'].includes(ext)) return { label: 'PPT', tone: 'warning' };
  if (['md', 'markdown'].includes(ext)) return { label: 'MD', tone: 'warning' };
  if (['html', 'htm'].includes(ext)) return { label: 'HTML', tone: 'warning' };
  if (['json', 'xml'].includes(ext)) return { label: 'JSON', tone: 'warning' };
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) return { label: 'IMG', tone: 'accent' };
  if (['zip', 'gz', 'tar'].includes(ext)) return { label: 'ZIP', tone: 'muted' };
  if (ext === 'txt') return { label: 'TXT', tone: 'muted' };
  return { label: ext ? ext.slice(0, 4).toUpperCase() : 'FILE', tone: 'muted' };
}

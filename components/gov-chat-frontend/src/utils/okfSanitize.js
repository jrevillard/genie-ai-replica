/**
 * The OKF concept-body sanitizer (#2229).
 *
 * ONE decision, ONE place. The concept browser and the concept editor render
 * the SAME body — a steward-curated concept document — and each used to carry
 * its own copy of the DOMPurify profile. That duplication is what let the two
 * halves disagree: the html-ONLY profile excludes the SVG namespace, so an
 * embedded <svg> figure was silently DROPPED from the rendered body. The
 * reader saw a missing graphic with no trace, and no error anywhere.
 *
 * Two surfaces, one rule — the same reasoning as #2200's catalogue: the
 * decision lives in the library, not in each caller.
 *
 * WHY svg + svgFilters:
 * - `svg` keeps the drawing vocabulary (<svg>, <circle>, <path>, <g>,
 *   gradients…). Without it the figure vanishes entirely — the #2229 defect.
 * - `svgFilters` keeps the filter primitives (<feGaussianBlur>…). Without
 *   it the <filter> element survives but its primitive is emptied, which
 *   renders a VISIBLY WRONG figure — the same class of silent mangling,
 *   one level down. Measured on DOMPurify 3.4.18:
 *     svg only  → "<svg><filter></filter><rect …></svg>"  (the blur is gone)
 *     +filters  → "<svg><filter><feGaussianBlur …></feGaussianBlur></filter>…"
 *
 * WHY this is still safe (measured on the pinned DOMPurify 3.4.18, not
 * assumed): the profile allows MARKUP, never code. A hostile
 * `<svg onload="alert(1)"><script>alert(2)</script><circle/></svg>` comes
 * back as "<svg><circle …></circle></svg>" — the event handler and the
 * script element are stripped, the benign shape survives. A
 * <foreignObject> wrapper comes back EMPTY, so SVG cannot smuggle HTML back
 * into the page. DOMPurify's own DEFAULT profile (already in use by the chat
 * and sidebar surfaces) allows this same SVG set, so this widens nothing
 * beyond what the app already renders.
 */
import DOMPurify from 'dompurify';

/**
 * The DOMPurify profile for concept bodies. Exported so a surface that needs
 * a different sanitize call (a custom hook, say) can reuse the SAME decision
 * instead of re-deriving it.
 */
export const OKF_SANITIZE_PROFILES = { USE_PROFILES: { html: true, svg: true, svgFilters: true } };

/**
 * Sanitize a rendered concept body.
 *
 * No input guard: DOMPurify itself coerces every non-string input to the
 * empty string (measured on 3.4.18 — undefined, null, 0 and false all come
 * back as ""), so a guard here would be an uncovered branch doing work the
 * sanitizer already does.
 *
 * @param {string} html — the markdown-it output for a concept body.
 * @returns {string} — the sanitized HTML, safe to bind with v-html.
 */
export function sanitizeOkfHtml(html) {
  return DOMPurify.sanitize(html, OKF_SANITIZE_PROFILES);
}

export default sanitizeOkfHtml;

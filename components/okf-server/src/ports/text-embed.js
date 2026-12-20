/**
 * PORT — text embedding (wave W-A177, #3010).
 *
 * The business capability the attribution domain needs: texts in, one vector
 * per text out. It is the high-level face of the tei-embed wire (the
 * frontmatter domain owns the chunking, the credential scoping and the
 * response decoding behind it), so a consumer depends on this contract
 * instead of a bare function.
 */
const PORT_MEMBERS = ['embedTexts'];

/**
 * @callback embedTexts — (texts: string[]) → Promise<number[][]>, one vector
 *   per input text, in input order.
 */
module.exports = { PORT_MEMBERS };

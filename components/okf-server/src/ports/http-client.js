/**
 * PORT — HTTP client (wave W-A177, #3010).
 *
 * The platform `fetch` as an injectable capability: the domain names the
 * request, an adapter owns the transport. The response is the platform
 * Response object unchanged (streaming bodies included).
 */
const PORT_MEMBERS = ['fetch'];

/**
 * @callback fetch — (url: string, init?: object) → Promise<Response>.
 */
module.exports = { PORT_MEMBERS };

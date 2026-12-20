/**
 * PORT — the crawl source stream (MR d5-era extraction, #2711 program;
 * single-homed by #2998). The bounded fetch/download/page-iterate surface
 * the crawl-conversion domain drives. Asserted with assertPort at both
 * factory ends; this file owns the member list.
 */

const PORT_MEMBERS = ['open', 'downloadToTempFile', 'iteratePages', 'readFile', 'unlinkQuiet'];

module.exports = { PORT_MEMBERS };

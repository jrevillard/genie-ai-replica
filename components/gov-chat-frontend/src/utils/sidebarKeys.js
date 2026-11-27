// src/utils/sidebarKeys.js
//
// The localStorage key names the sidebar layout persists.
//
// Two modules need them: the composable that writes them
// (composables/sidebarLayout.js) and the display-preference contract that
// must not wipe them on a reset (utils/displayPrefKeys.js). This module
// depends on neither and both depend on it — one place naming them is
// what keeps a rename from silently wiping the user's layout.
//
// `sidebarOpen` is the app's existing key for the left panel's open state
// and is read verbatim, so an upgrade does not reset anyone's preference.
export const KEY_WIDTH_LEFT = 'sidebarWidthLeft';
export const KEY_WIDTH_RIGHT = 'sidebarWidthRight';
export const KEY_OPEN_LEFT = 'sidebarOpen';
export const KEY_OPEN_RIGHT = 'sidebarOpenRight';

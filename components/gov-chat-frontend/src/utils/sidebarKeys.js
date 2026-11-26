// src/utils/sidebarKeys.js
//
// The localStorage key names the sidebar layout persists.
//
// They live here, in a leaf module, because two modules need them: the
// composable that writes them (composables/sidebarLayout.js) and the
// display-preference contract that must not wipe them on a reset
// (utils/displayPrefKeys.js). Both depend downward on this module; neither
// depends on the other.
//
// One key per concern, reusing the mechanism the collapsed state already
// used (localStorage) rather than inventing a second store.
//
// `sidebarOpen` is the app's existing key for the left panel's open state
// and is read verbatim, so an upgrade does not reset anyone's preference.
// Both open keys store "open".
export const KEY_WIDTH_LEFT = 'sidebarWidthLeft';
export const KEY_WIDTH_RIGHT = 'sidebarWidthRight';
export const KEY_OPEN_LEFT = 'sidebarOpen';
export const KEY_OPEN_RIGHT = 'sidebarOpenRight';

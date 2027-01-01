'use strict';

/**
 * SettingsComponent — reset-data notification contract.
 *
 * The backend `POST /api/me/reset-data` may answer `filesDeletionFailed: true`
 * when the user's uploads directory could not be removed after the committed
 * reset. The component must surface that with a warning instead of the
 * unconditional success message, and degrade to the success message when the
 * flag is absent (backends without the flag) or explicitly false.
 */
const { mount, flushPromises } = require('@vue/test-utils');

const mockResetUserData = jest.fn();
const mockDeleteAccount = jest.fn();

jest.mock('../../services/userService', () => ({
  __esModule: true,
  default: {
    resetUserData: mockResetUserData,
    deleteAccount: mockDeleteAccount
  }
}));

const mockI18nT = jest.fn((key) => key);
const mockNotificationSuccess = jest.fn();
const mockNotificationWarning = jest.fn();
const mockNotificationError = jest.fn();
const mockNotificationInfo = jest.fn();
const mockStoreCommit = jest.fn();
const mockStoreDispatch = jest.fn();

jest.mock('../../services/notificationService', () => ({
  __esModule: true,
  default: {
    success: mockNotificationSuccess,
    warning: mockNotificationWarning,
    error: mockNotificationError,
    info: mockNotificationInfo
  }
}));

jest.mock('../../config/oidcConfig', () => ({
  __esModule: true,
  default: { authority: 'https://keycloak.example.test' }
}));

jest.mock('../../utils/ThemeManager', () => ({
  __esModule: true,
  themeManager: {
    getCurrentTheme: jest.fn().mockReturnValue('light'),
    applyTheme: jest.fn(),
    setTheme: jest.fn(),
    getFontSize: jest.fn().mockReturnValue(16),
    applyFontSize: jest.fn(),
    getCurrentLanguage: jest.fn().mockReturnValue('en'),
    getAvailableLanguages: jest.fn().mockReturnValue([])
  }
}));

jest.mock('../../components/LanguageSelector.vue', () => ({
  __esModule: true,
  default: { name: 'LanguageSelector', template: '<div />' }
}));

const SettingsComponent = require('../../components/SettingsComponent.vue').default;
const enMessages = require('../../i18n/locales/en').default;
const { DISPLAY_PREF_KEYS, RESET_PRESERVED_KEYS } = require('../../utils/displayPrefKeys');
const { RENEW_LEASE_KEY, RENEW_USER_KEY } = require('../../services/keycloakAuthService');

// ---------------------------------------------------------------------------
// Mount helper
// ---------------------------------------------------------------------------

async function buildWrapper() {
  const wrapper = mount(SettingsComponent, {
    global: {
      stubs: {
        // DsModal teleports its dialog to <body>; keep it in place so the
        // test can drive the confirm button through the component tree.
        teleport: true
      },
      mocks: {
        $t: mockI18nT,
        $i18n: {
          locale: 'en',
          availableLocales: ['en', 'fr']
        },
        $router: {
          push: jest.fn()
        },
        $store: {
          commit: mockStoreCommit,
          dispatch: mockStoreDispatch,
          getters: {
            currentUser: {
              name: 'Test User',
              email: 'test@example.test',
              accountType: 'standard',
              userId: 'user-1',
              createdAt: '2026-01-01T00:00:00Z'
            }
          }
        }
      }
    }
  });
  await wrapper.vm.$nextTick();
  return wrapper;
}

// Drives the real user path: click the reset tile, confirm the modal, and
// let the reset flow complete — so the confirm-dialog wiring is exercised.
async function resetViaModal(wrapper) {
  const resetTile = wrapper.findAll('button').find((b) => b.text() === 'Reset User Data');
  await resetTile.trigger('click');
  await wrapper.vm.$nextTick();

  const confirmButton = wrapper.findAll('button').find((b) => b.text() === 'Reset');
  await confirmButton.trigger('click');
  await flushPromises();
  await wrapper.vm.$nextTick();
}

// Same for the delete flow: click the delete tile (its declared test handle),
// confirm through the dialog's own contract event, and let the deletion
// complete — the warning branch must be wired through the dialog.
async function deleteViaModal(wrapper) {
  const deleteTile = wrapper.find('[data-test-id="settings-delete-account-tile"]');
  await deleteTile.trigger('click');
  await wrapper.vm.$nextTick();

  const confirmDialog = [...wrapper.findAllComponents({ name: 'ConfirmDialog' })].find(
    (d) => d.props('visible') === true
  );
  confirmDialog.vm.$emit('confirm');
  await flushPromises();
  await wrapper.vm.$nextTick();
}

describe('SettingsComponent — resetUserData notification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('shows the success message when the flag is absent', async () => {
    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({});

    await resetViaModal(wrapper);

    expect(mockResetUserData).toHaveBeenCalledTimes(1);
    expect(mockNotificationSuccess).toHaveBeenCalledWith('Your profile data has been successfully reset.');
    expect(mockNotificationWarning).not.toHaveBeenCalled();
  });

  test('shows the success message when the flag is false', async () => {
    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({ filesDeletionFailed: false });

    await resetViaModal(wrapper);

    expect(mockNotificationSuccess).toHaveBeenCalledWith('Your profile data has been successfully reset.');
    expect(mockNotificationWarning).not.toHaveBeenCalled();
  });

  test('shows a warning instead of success when filesDeletionFailed is true', async () => {
    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({ filesDeletionFailed: true });

    await resetViaModal(wrapper);

    expect(mockNotificationWarning).toHaveBeenCalledWith(
      'Your profile data has been reset, but some stored files could not be removed. Please contact an administrator.'
    );
    expect(mockNotificationSuccess).not.toHaveBeenCalled();
    // The component resolved the warning through the settings key — not a
    // hard-coded literal — and the locale string the translators maintain
    // matches the fallback shown above.
    expect(mockI18nT).toHaveBeenCalledWith('settings.userDataResetFilesFailed');
    expect(enMessages.settings.userDataResetFilesFailed).toBe(
      'Your profile data has been reset, but some stored files could not be removed. Please contact an administrator.'
    );
  });

  test('the warning key exists in the en locale and is used by the component', () => {
    // The component's translate() falls back to the hardcoded literal when
    // $t cannot resolve, so a key typo degrades silently — the $t spy
    // assertion in the warning test pins the key the component actually
    // references; this one pins the locale string the translators maintain.
    const warning =
      'Your profile data has been reset, but some stored files could not be removed. Please contact an administrator.';
    expect(enMessages.settings.userDataResetFilesFailed).toBe(warning);
  });

  // #1473: the reset now purges the server-side chat history too; a purge
  // failure rides the same warn-and-report contract as filesDeletionFailed.
  test('shows a warning instead of success when chatDeletionFailed is true', async () => {
    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({ filesDeletionFailed: false, chatDeletionFailed: true });

    await resetViaModal(wrapper);

    expect(mockNotificationWarning).toHaveBeenCalledWith(
      'Your profile data has been reset, but some chat history could not be deleted. Please contact an administrator.'
    );
    expect(mockNotificationSuccess).not.toHaveBeenCalled();
    expect(mockI18nT).toHaveBeenCalledWith('settings.userDataResetChatFailed');
    expect(enMessages.settings.userDataResetChatFailed).toBe(
      'Your profile data has been reset, but some chat history could not be deleted. Please contact an administrator.'
    );
  });

  // The two flags are independent post-commit steps and can fail together;
  // an else-if chain would report only the first and stay silent about the
  // other — a false deletion claim. Both warnings must fire, and the
  // success message must not.
  test('shows both warnings when filesDeletionFailed and chatDeletionFailed are both true', async () => {
    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({ filesDeletionFailed: true, chatDeletionFailed: true });

    await resetViaModal(wrapper);

    expect(mockNotificationWarning).toHaveBeenCalledTimes(2);
    expect(mockNotificationWarning).toHaveBeenCalledWith(
      'Your profile data has been reset, but some stored files could not be removed. Please contact an administrator.'
    );
    expect(mockNotificationWarning).toHaveBeenCalledWith(
      'Your profile data has been reset, but some chat history could not be deleted. Please contact an administrator.'
    );
    expect(mockNotificationSuccess).not.toHaveBeenCalled();
  });

  test('keeps the error path untouched when the request fails', async () => {
    const wrapper = await buildWrapper();
    mockResetUserData.mockRejectedValue(new Error('boom'));

    await resetViaModal(wrapper);

    expect(mockNotificationError).toHaveBeenCalled();
    expect(mockNotificationSuccess).not.toHaveBeenCalled();
    expect(mockNotificationWarning).not.toHaveBeenCalled();
  });
});

describe('SettingsComponent — deleteAccount notification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // #1460 contract mirror: the backend POST /api/me/delete may answer
  // filesDeletionFailed: true when the uploads directory could not be removed
  // after the committed erasure. The component must surface that warning
  // BEFORE the logout redirect, and never warn when the flag is absent
  // (backends without the flag) or explicitly false.
  test('warns before logout when filesDeletionFailed is true', async () => {
    const wrapper = await buildWrapper();
    mockDeleteAccount.mockResolvedValue({ success: true, filesDeletionFailed: true });

    await deleteViaModal(wrapper);

    expect(mockDeleteAccount).toHaveBeenCalledTimes(1);
    expect(mockNotificationWarning).toHaveBeenCalledWith(
      'Your account has been deleted, but some stored files could not be removed. Please contact an administrator.'
    );
    // The warning resolved through the settings key — not a hardcoded literal.
    expect(mockI18nT).toHaveBeenCalledWith('settings.accountDeletedFilesFailed');
    expect(enMessages.settings.accountDeletedFilesFailed).toBe(
      'Your account has been deleted, but some stored files could not be removed. Please contact an administrator.'
    );
    expect(mockStoreDispatch).toHaveBeenCalledWith('logout');
  });

  test('does not warn when the flag is absent', async () => {
    const wrapper = await buildWrapper();
    mockDeleteAccount.mockResolvedValue({ success: true });

    await deleteViaModal(wrapper);

    expect(mockNotificationWarning).not.toHaveBeenCalled();
    expect(mockStoreDispatch).toHaveBeenCalledWith('logout');
  });

  test('does not warn when the flag is false', async () => {
    const wrapper = await buildWrapper();
    mockDeleteAccount.mockResolvedValue({ success: true, filesDeletionFailed: false });

    await deleteViaModal(wrapper);

    expect(mockNotificationWarning).not.toHaveBeenCalled();
    expect(mockNotificationError).not.toHaveBeenCalled();
    expect(mockStoreDispatch).toHaveBeenCalledWith('logout');
  });

  test('keeps the error path untouched when the request fails', async () => {
    const wrapper = await buildWrapper();
    mockDeleteAccount.mockRejectedValue(new Error('boom'));

    await deleteViaModal(wrapper);

    expect(mockNotificationError).toHaveBeenCalled();
    expect(mockNotificationWarning).not.toHaveBeenCalled();
    expect(mockStoreDispatch).not.toHaveBeenCalledWith('logout');
  });
});

describe('SettingsComponent — resetUserData preserves display preferences', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // clearAllMocks keeps implementations — drop the sibling describe's
    // mockRejectedValue/mockResolvedValue leftovers so each test here is
    // self-contained.
    mockResetUserData.mockReset();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    jest.restoreAllMocks();
  });

  test('keeps every preserve-list key across the clear', async () => {
    const seeded = {
      theme: 'dark',
      userLocale: 'fr',
      fontSize: '80',
      emailUpdates: 'true',
      soundNotifications: 'false'
    };
    for (const key of RESET_PRESERVED_KEYS) {
      localStorage.setItem(key, seeded[key] || `value-of-${key}`);
    }
    // A key the reset owns — chat cache leftovers and the like — must go.
    localStorage.setItem('junkCacheKey', 'wipe-me');

    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({});

    await resetViaModal(wrapper);

    for (const key of RESET_PRESERVED_KEYS) {
      expect(localStorage.getItem(key)).toBe(seeded[key] || `value-of-${key}`);
    }
    expect(localStorage.getItem('junkCacheKey')).toBeNull();
    // Full-inventory closure: exactly the preserve list survives, nothing
    // else. Combined with the save() drift guard below, both directions of
    // drift between save()'s keys and RESET_PRESERVED_KEYS turn red.
    expect(Object.keys(localStorage).sort()).toEqual([...RESET_PRESERVED_KEYS].sort());
  });

  test('a stored locale the build no longer ships falls back to English and is cleared', async () => {
    // A locale removed from the build (or filtered out by the deployment
    // whitelist) must not be re-applied from storage: vue-i18n would fall
    // back to English for messages while locale-keyed runtime config still
    // resolved the stale code, and the picker would render empty.
    localStorage.setItem('userLocale', 'man');

    const wrapper = await buildWrapper();

    expect(wrapper.vm.$i18n.locale).toBe('en');
    expect(wrapper.vm.settings.language).toBe('en');
    expect(localStorage.getItem('userLocale')).toBeNull();
  });

  test('a stored locale the build still ships is honoured and kept', async () => {
    localStorage.setItem('userLocale', 'fr');

    const wrapper = await buildWrapper();

    expect(wrapper.vm.$i18n.locale).toBe('fr');
    expect(wrapper.vm.settings.language).toBe('fr');
    expect(localStorage.getItem('userLocale')).toBe('fr');
  });

  test('does not write display-preference keys that were absent before the reset', async () => {
    localStorage.setItem(DISPLAY_PREF_KEYS[0], 'light');

    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({});

    await resetViaModal(wrapper);

    expect(localStorage.getItem(DISPLAY_PREF_KEYS[0])).toBe('light');
    for (const key of DISPLAY_PREF_KEYS.slice(1)) {
      expect(localStorage.getItem(key)).toBeNull();
    }
    expect(Object.keys(localStorage)).toEqual([DISPLAY_PREF_KEYS[0]]);
  });

  test('the keys save() persists are all covered by the reset preserve list', async () => {
    // Drift guard: a display preference written by save() but missed by the
    // reset's preserve list would silently revert on the next reset. save()
    // covers a subset of the preserve list — the sidebar layout keys and the
    // OKF expert-mode flag are written by their own components, not by the
    // Save button — so the contract is containment, not equality.
    const written = [];
    const setItem = Storage.prototype.setItem;
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation((key, value) => {
      written.push(key);
      setItem.call(localStorage, key, value);
    });

    const wrapper = await buildWrapper();
    const saveButton = wrapper.findAll('button').find((b) => b.text() === 'Save Settings');
    await saveButton.trigger('click');
    await flushPromises();

    // A key written twice is fine; a key save() writes that the reset does
    // not preserve is the drift this pins. The filter form names the
    // drifting key in the failure instead of a bare boolean mismatch.
    const writtenKeys = [...new Set(written)].sort();
    const preserveSet = new Set(RESET_PRESERVED_KEYS);
    expect(writtenKeys.filter((key) => !preserveSet.has(key))).toEqual([]);
    // save() still writes the five settings-screen keys it always did.
    expect(writtenKeys).toEqual(['emailUpdates', 'fontSize', 'soundNotifications', 'theme', 'userLocale']);
  });

  test('preserves the layout keys no settings-screen writer touches', async () => {
    // The sidebar layout and OKF expert-mode keys are written by their own
    // components, not by save() — the closure test above seeds them from the
    // preserve list itself, which cannot go red if the list loses one. Pin
    // them here by hand so dropping a key from DISPLAY_PREF_KEYS fails.
    localStorage.setItem('sidebarOpen', 'true');
    localStorage.setItem('sidebarOpenRight', 'false');
    localStorage.setItem('sidebarWidthLeft', '420');
    localStorage.setItem('sidebarWidthRight', '310');
    localStorage.setItem('okf.studio.expertMode', 'expert');
    localStorage.setItem('okf.editor.panes', '{"left":260}');
    localStorage.setItem('okf.studio.seenNarratives', '["a","b"]');

    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({});

    await resetViaModal(wrapper);

    expect(localStorage.getItem('sidebarOpen')).toBe('true');
    expect(localStorage.getItem('sidebarOpenRight')).toBe('false');
    expect(localStorage.getItem('sidebarWidthLeft')).toBe('420');
    expect(localStorage.getItem('sidebarWidthRight')).toBe('310');
    expect(localStorage.getItem('okf.studio.expertMode')).toBe('expert');
    expect(localStorage.getItem('okf.editor.panes')).toBe('{"left":260}');
    expect(localStorage.getItem('okf.studio.seenNarratives')).toBe('["a","b"]');
  });

  test('preserves the live cross-tab renewal-coordination keys', async () => {
    // Not preferences — live state: wiping the lease or the published
    // renewal user mid-renewal lets two tabs rotate the same refresh token
    // and trips Keycloak reuse detection (forced logout of every tab).
    localStorage.setItem(RENEW_LEASE_KEY, '{"tab":"t1","at":123}');
    localStorage.setItem(RENEW_USER_KEY, '{"access_token":"x"}');

    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({});

    await resetViaModal(wrapper);

    expect(localStorage.getItem(RENEW_LEASE_KEY)).toBe('{"tab":"t1","at":123}');
    expect(localStorage.getItem(RENEW_USER_KEY)).toBe('{"access_token":"x"}');
  });

  test('the reset drops the in-session chat and conversation store state', async () => {
    // The chat-history and conversation subscriptions re-persist on the next
    // mutation: an in-memory history surviving the reset would write the
    // wiped data straight back to storage (#1455). The reset must abort any
    // in-flight generation and leave the stores in their fresh shape; the
    // sessionStorage payload replacement is the conversation subscription's
    // own contract (pinned in the store tests).
    const wrapper = await buildWrapper();
    mockResetUserData.mockResolvedValue({});

    await resetViaModal(wrapper);

    expect(mockStoreDispatch).toHaveBeenCalledWith('conversation/abortStream');
    expect(mockStoreCommit).toHaveBeenCalledWith('chatHistory/RESET');
    expect(mockStoreCommit).toHaveBeenCalledWith('conversation/RESET');
  });
});

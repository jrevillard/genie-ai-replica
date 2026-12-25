'use strict';

/**
 * AdminDashboard tests — AC4 through AC6 + tab navigation and loading.
 *
 * Covers: renders without errors, auth state from Vuex, tab navigation,
 * overview tab content, users tab content, and loading state.
 */
const { mount, flushPromises } = require('@vue/test-utils');
const { createStore } = require('vuex');
const { createAuthenticatedState, createUnauthenticatedState } = require('../fixtures/store-state');
const { realI18nMock } = require('../helpers/realI18n');

// ---------------------------------------------------------------------------
// Service mocks (closure-based refs for per-test control)
// ---------------------------------------------------------------------------

const mockGetSystemHealth = jest.fn().mockResolvedValue({
  metrics: {
    systemUptime: 99.98,
    avgResponseTime: 245,
    errorRate: 0.05,
    monthlyActiveUsers: 42
  },
  healthServices: [{ id: 'apiServices', name: 'API Services', status: 'good' }],
  resourceUsage: { cpu: 42, memory: 78, storage: 92, network: 35 }
});

const mockGetUserStats = jest.fn().mockResolvedValue({
  totalUsers: 150,
  activeUsers: 42,
  monthlyActiveUsers: 130,
  newUsers: 12,
  users: [
    {
      _key: 'user-1',
      loginName: 'user1',
      fullName: 'User One',
      email: 'one@test.com',
      roles: []
    },
    {
      _key: 'user-2',
      loginName: 'user2',
      fullName: 'User Two',
      email: 'two@test.com',
      roles: []
    }
  ]
});

const mockGetSecurityMetrics = jest.fn().mockResolvedValue({
  // The REAL service returns the axios envelope's `data`: {success, data}.
  // The loader reads `response.data` — the old mock resolved the metrics
  // bare, so the loader's `if (response && response.data)` silently skipped
  // and the fabricated boot defaults stood in for a "successful" load.
  data: {
    failedLoginAttempts: 5,
    suspiciousActivities: 1,
    lastSecurityScan: '1 hour ago',
    vulnerabilities: { critical: 0, medium: 1, low: 3 }
  }
});

const mockGetLogs = jest.fn().mockResolvedValue([]);
const mockGetLogsSummary = jest.fn().mockResolvedValue({
  errorLogs: [],
  warningLogs: []
});
const mockSearchLogs = jest.fn().mockResolvedValue([]);
const mockSearchUsers = jest.fn().mockResolvedValue({
  data: {
    users: [
      {
        _key: 'user-1',
        loginName: 'user1',
        fullName: 'User One',
        email: 'one@test.com',
        roles: []
      },
      {
        _key: 'user-2',
        loginName: 'user2',
        fullName: 'User Two',
        email: 'two@test.com',
        roles: []
      }
    ],
    total: 2
  }
});
const mockGetSecurityDetails = jest.fn().mockResolvedValue({});
const mockRunDiagnostics = jest.fn().mockResolvedValue({});
const mockRunSecurityScan = jest.fn().mockResolvedValue({});

jest.mock('../../services/adminDashboardService', () => ({
  getSystemHealth: mockGetSystemHealth,
  getUserStats: mockGetUserStats,
  getSecurityMetrics: mockGetSecurityMetrics,
  getLogs: mockGetLogs,
  getLogsSummary: mockGetLogsSummary,
  searchLogs: mockSearchLogs,
  searchUsers: mockSearchUsers,
  getSecurityDetails: mockGetSecurityDetails,
  runDiagnostics: mockRunDiagnostics,
  runSecurityScan: mockRunSecurityScan
}));

jest.mock('../../services/serviceTreeService', () => ({
  getAdminCategories: jest.fn().mockResolvedValue([]),
  getCategoryTranslations: jest.fn().mockResolvedValue([]),
  getServiceTranslations: jest.fn().mockResolvedValue([]),
  createCategory: jest.fn().mockResolvedValue({}),
  updateCategory: jest.fn().mockResolvedValue({}),
  createService: jest.fn().mockResolvedValue({}),
  updateService: jest.fn().mockResolvedValue({}),
  deleteCategory: jest.fn().mockResolvedValue({}),
  deleteService: jest.fn().mockResolvedValue({})
}));

jest.mock('../../services/databaseOperationsService', () => ({
  // REVIEW H1: a real stats shape — the old `{ data: {} }` payload now trips
  // the loader's success:false/unfigured guard and lands the DB tab in its
  // error state, which is not what the general-mount tests are about.
  getDatabaseStats: jest.fn().mockResolvedValue({ data: { success: true, databaseSize: '12.5 GB', totalTables: 42 } }),
  backupDatabase: jest.fn().mockResolvedValue({ data: {} }),
  optimizeDatabase: jest.fn().mockResolvedValue({ data: {} })
}));

jest.mock('../../services/documentFileService', () => ({
  getFiles: jest.fn().mockResolvedValue([]),
  // Defaults to the all-success 207 shape so existing tests still pass. Individual
  // tests override this to exercise partial-failure and all-failure paths.
  ingestMultipleFiles: jest.fn().mockResolvedValue({
    success: true,
    successCount: 2,
    failureCount: 0,
    results: []
  }),
  retractMultipleFiles: jest.fn().mockResolvedValue({
    success: true,
    successCount: 2,
    failureCount: 0,
    results: []
  }),
  // #1042: batch delete — defaults to the all-success shape so existing
  // tests pass; individual tests override to exercise partial/all-failure.
  deleteMultipleFiles: jest.fn().mockResolvedValue({
    success: true,
    results: []
  })
}));

const mockNotificationSuccess = jest.fn();
const mockNotificationError = jest.fn();
const mockNotificationInfo = jest.fn();

jest.mock('../../services/notificationService', () => ({
  success: mockNotificationSuccess,
  error: mockNotificationError,
  info: mockNotificationInfo
}));

const mockEventBusOn = jest.fn();
const mockEventBusOff = jest.fn();
const mockEventBusEmit = jest.fn();

jest.mock('@/eventBus', () => ({
  eventBus: {
    $on: mockEventBusOn,
    $off: mockEventBusOff,
    $emit: mockEventBusEmit
  }
}));

jest.mock('../../config/oidcConfig', () => ({
  __esModule: true,
  default: {
    authority: 'http://localhost:8080/realms/genie',
    clientId: 'genie-app'
  }
}));

jest.mock('../../config/languageConfig', () => {
  const availableLanguages = [
    { code: 'en', name: 'English' },
    { code: 'fr', name: 'French' }
  ];
  return {
    availableLanguages,
    getAvailableLanguages: () => availableLanguages
  };
});

jest.mock('../../utils/fileUtils', () => ({
  formatFileSize: jest.fn((size) => size + ' B')
}));

jest.mock('../../utils/ThemeManager', () => ({
  themeManager: {
    getCurrentTheme: jest.fn(() => 'light'),
    setTheme: jest.fn()
  }
}));

jest.mock('@lucide/vue', () => ({
  Loader2: { template: '<svg />' }
}));

// ---------------------------------------------------------------------------
// Component import (after mocks)
// ---------------------------------------------------------------------------
const AdminDashboard = require('../../components/AdminDashboard.vue').default;

// ---------------------------------------------------------------------------
// Store factory
// ---------------------------------------------------------------------------

function createAdminStore(stateOverrides = {}) {
  const state = createAuthenticatedState({
    user: {
      iss_sub: 'http://localhost:8080/realms/genie#admin-1',
      sub: 'admin-1',
      iss: 'http://localhost:8080/realms/genie',
      email: 'admin@example.com',
      name: 'Admin User',
      preferred_username: 'admin',
      roles: ['admin', 'user'],
      ...stateOverrides
    }
  });
  return createStore({
    state: () => state,
    getters: {
      currentUser: (s) => s.user,
      isAuthenticated: (s) => s.isAuthenticated,
      isAuthInitialized: (s) => s.isInitialized
    }
  });
}

function createUnauthenticatedStore() {
  const state = createUnauthenticatedState();
  return createStore({
    state: () => state,
    getters: {
      currentUser: () => null,
      isAuthenticated: () => false,
      isAuthInitialized: () => true
    }
  });
}

// ---------------------------------------------------------------------------
// Mount helper
// ---------------------------------------------------------------------------

// Mount the dashboard with an open edit-service form holding `translations`.
// Shared by the save-payload and load-failure-gate suites.
function mountEditingService(translations) {
  const wrapper = createAdminDashboardWrapper();
  const treeMock = require('../../services/serviceTreeService');
  treeMock.updateService.mockClear();
  mockEventBusEmit.mockClear();
  wrapper.vm.hierarchyForm = {
    visible: true,
    mode: 'editService',
    title: 'Edit Service',
    _key: 'svc-1',
    nameEN: 'Tax Filing',
    translations,
    parentId: null
  };
  return { wrapper, treeMock };
}

function createAdminDashboardWrapper(storeOverrides = {}, extraMocks = {}, extraStubs = {}) {
  const store = createAdminStore(storeOverrides);
  return mount(AdminDashboard, {
    global: {
      plugins: [store],
      mocks: {
        $t: (key) => key,
        $te: () => true,
        $i18n: { locale: 'en' },
        ...extraMocks
      },
      stubs: {
        DsButton: {
          template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
          props: ['disabled', 'variant', 'small', 'tag'],
          // The real primitive declares this emit — without it the listener
          // is a fallthrough attr and a click fires the handler TWICE
          // (emit + DOM bubble on the root).
          emits: ['click']
        },
        DsTabs: {
          // UX-1: the stub mirrors the REAL primitive's nav markup (button per
          // tab, scoped #tab slot, update:modelValue) so the rack-navigation
          // tests exercise the same surface the browser renders. Pane content
          // rides the default slot as before.
          template:
            '<div><div class="ds-tabs__nav"><button v-for="(t, i) in tabs" :key="t.value ?? i" ' +
            ":class=\"['ds-tabs__btn', { 'ds-tabs__btn--active': modelValue === (t.value ?? i) }]\" " +
            '@click="$emit(\'update:modelValue\', t.value ?? i)">' +
            '<slot name="tab" :tab="t" :index="i" :active="modelValue === (t.value ?? i)">{{ t.label }}</slot>' +
            '</button></div><div class="ds-tabs__content"><slot /></div></div>',
          props: ['tabs', 'modelValue']
        },
        DsSpinner: true,
        DsStateDisplay: {
          // Mirrors the real primitive: a message prop, the default slot
          // and the #action slot (the sibling components put their Retry
          // button there).
          template:
            '<div><p v-if="message">{{ message }}</p><slot /><div class="ds-state__action"><slot name="action" /></div></div>',
          props: ['type', 'message']
        },
        DsInput: {
          template:
            '<input :value="modelValue" :disabled="disabled" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          props: ['modelValue', 'type', 'placeholder', 'disabled']
        },
        DsSelect: true,
        DsStatusTag: true,
        OperationResultsModal: true,
        LogSearchDialog: true,
        UploadFilesDialog: true,
        AddFromLinkDialog: true,
        FileDetailsDialog: true,
        ConfirmDialog: true,
        Loader2: true,
        ...extraStubs
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AdminDashboard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // -----------------------------------------------------------------------
  // AC4 — Renders without errors
  // -----------------------------------------------------------------------
  describe('AC4 — renders without errors', () => {
    it('mounts successfully and renders dashboard container', () => {
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.find('[data-test-id="admin-dashboard"]').exists()).toBe(true);
    });

    it('the admin route joins the living-intelligence layer (Phase V)', () => {
      // The visual layer gates on .genie-living-intelligence — DashboardView
      // carries it on the welcome/chat route; the admin route must carry it
      // too, or the decorated chrome (brand-ramp title, frost cards, corner
      // network) never renders there. Layer-off stays a no-op by the same
      // html[data-visual] gate the rest of the layer uses.
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.find('.admin-page').classes()).toContain('genie-living-intelligence');
    });

    it('each overview tile carries its hue modifier (Phase V2)', () => {
      // The layer paints per-metric washes off these modifiers (uptime=success,
      // response=info, errors=danger, users=accent). A rename here silently
      // flattens the tile row back to one shared chrome — the pin makes that
      // a red test, not a quiet regression.
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.find('[data-test-id="stat-system-uptime"]').classes()).toContain('stat-card--uptime');
      expect(wrapper.find('[data-test-id="stat-avg-response-time"]').classes()).toContain('stat-card--response');
      expect(wrapper.find('[data-test-id="stat-error-rate"]').classes()).toContain('stat-card--errors');
      expect(wrapper.find('[data-test-id="stat-monthly-active-users"]').classes()).toContain('stat-card--users');
    });

    it('renders the overview tab by default', () => {
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.find('[data-test-id="admin-dashboard"]').exists()).toBe(true);
      expect(wrapper.vm.activeTab).toBe('overview');
    });

    it('calls loadInitialData on mount', () => {
      createAdminDashboardWrapper();
      expect(mockGetSystemHealth).toHaveBeenCalledTimes(1);
    });

    it('initializes all ten admin tabs (OKF Studio next to Document Management; Models LAST)', () => {
      const wrapper = createAdminDashboardWrapper();
      const tabIds = wrapper.vm.tabs.map((t) => t.id);
      // Story 3-7 fix (#977): OKF Studio tab moved to sit immediately after
      // Document Management so the crawler→OKF workflow is a one-step click.
      // Story 8-7 (David 2026-10-20): model configurations — the LAST tab.
      expect(tabIds).toEqual([
        'overview',
        'hierarchy',
        'documents',
        'studio',
        'database',
        'logs',
        'queryInspector',
        'security',
        'users',
        'models'
      ]);
    });

    // UX-1 (#1512, David 2026-11-05): the sidebar nav rail is GONE — its
    // icons moved onto the rack buttons, which are now the ONLY nav surface.
    // The old sidebar-mirror tests (David 2026-10-21 alignment + flag hiding)
    // become rack assertions: the rack navigates to every tab in order and
    // carries each tab's icon.
    // OKF feature flag (2026-10-21): OKF_ENABLED=0 parks the OKF surfaces —
    // the Studio and Models tabs disappear from the rack; Query Inspector
    // is platform tooling and STAYS (David's call).
    it('OKF flag off hides Studio and Models from the rack, keeps Query Inspector', async () => {
      window.APP_CONFIG = { okfEnabled: '0' };
      try {
        const wrapper = createAdminDashboardWrapper(
          {},
          {},
          {
            OkfStudioTab: true,
            OkfModelConfigPanel: true,
            QueryInspector: true
          }
        );
        const tabIds = wrapper.vm.adminTabs.map((t) => t.value);
        expect(tabIds).not.toContain('studio');
        expect(tabIds).not.toContain('models');
        expect(tabIds).toContain('queryInspector'); // platform tooling stays
        expect(tabIds).toHaveLength(8);
        const btnText = wrapper.findAll('.ds-tabs__btn').map((l) => l.text());
        expect(btnText.join(' | ')).not.toContain('OKF Studio');
        expect(btnText.join(' | ')).not.toContain('admin.tabs.models');
        expect(wrapper.findAll('.ds-tabs__btn')).toHaveLength(8);
      } finally {
        delete window.APP_CONFIG;
      }
    });

    it('the rack is the only nav surface: every tab reachable in order, each carries its icon', async () => {
      // The heavy tab panels (Studio fetches repos on mount, Models fetches
      // configs, Inspector mounts its own store calls) are stubbed — this
      // test is about the NAVIGATION surface, not the panels' payloads.
      const wrapper = createAdminDashboardWrapper(
        {},
        {},
        {
          OkfStudioTab: true,
          OkfModelConfigPanel: true,
          QueryInspector: true
        }
      );
      // the rail is really gone
      expect(wrapper.find('.sidebar').exists()).toBe(false);
      expect(wrapper.findAll('.nav-link').length).toBe(0);
      const btns = wrapper.findAll('.ds-tabs__btn');
      expect(btns.length).toBe(wrapper.vm.tabs.length);
      // every rack button carries its icon (the sidebar's icons, relocated)
      for (let i = 0; i < wrapper.vm.tabs.length; i += 1) {
        expect(btns[i].text()).toContain(wrapper.vm.tabs[i].icon);
        await btns[i].trigger('click');
        expect(wrapper.vm.activeTab).toBe(wrapper.vm.tabs[i].id);
      }
      // the preserved spec handle rides the rack's logs tab now
      expect(wrapper.find('[data-test-id="admin-logs-link"]').exists()).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // AC5 — Auth state from Vuex store
  // -----------------------------------------------------------------------
  describe('AC5 — accesses auth state from Vuex store', () => {
    it('reads currentUser from store', () => {
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.vm.currentUser).toBeTruthy();
      expect(wrapper.vm.currentUser.name).toBe('Admin User');
    });

    it('getCurrentUser sets currentUser data from store getters', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.getCurrentUser();
      expect(wrapper.vm.currentUser.email).toBe('admin@example.com');
    });

    it('does not crash when store has no user (unauthenticated)', () => {
      const store = createUnauthenticatedStore();
      const wrapper = mount(AdminDashboard, {
        global: {
          plugins: [store],
          mocks: {
            $t: (key) => key,
            $te: () => true,
            $i18n: { locale: 'en' }
          },
          stubs: {
            DsButton: true,
            DsTabs: true,
            DsSpinner: true,
            DsStateDisplay: true,
            DsInput: true,
            DsSelect: true,
            DsStatusTag: true,
            OperationResultsModal: true,
            LogSearchDialog: true,
            UploadFilesDialog: true,
            AddFromLinkDialog: true,
            FileDetailsDialog: true,
            ConfirmDialog: true,
            Loader2: true
          }
        }
      });
      expect(wrapper.vm.currentUser).toEqual({});
    });
  });

  // -----------------------------------------------------------------------
  // AC6 — Tab navigation switches active tab
  // -----------------------------------------------------------------------
  describe('AC6 — tab navigation', () => {
    it('setActiveTab changes the active tab', async () => {
      const wrapper = createAdminDashboardWrapper();

      wrapper.vm.setActiveTab('users');
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.activeTab).toBe('users');
    });

    it('setActiveTab loads data for the users tab', async () => {
      const wrapper = createAdminDashboardWrapper();
      mockGetUserStats.mockClear();

      wrapper.vm.setActiveTab('users');
      await wrapper.vm.$nextTick();

      expect(mockGetUserStats).toHaveBeenCalled();
    });

    it('setActiveTab loads data for the security tab', async () => {
      const wrapper = createAdminDashboardWrapper();
      mockGetSecurityMetrics.mockClear();

      wrapper.vm.setActiveTab('security');
      await wrapper.vm.$nextTick();

      expect(mockGetSecurityMetrics).toHaveBeenCalled();
    });

    it('adminTabs computed maps each tab to { label, value }', () => {
      const wrapper = createAdminDashboardWrapper();
      const tabs = wrapper.vm.adminTabs;
      expect(tabs.length).toBe(10);
      expect(tabs[0].value).toBe('overview');
      expect(tabs[0].label).toBe('System Health'); // translate() returns the fallback label from tabs data
      expect(tabs.every((t) => typeof t.label === 'string' && typeof t.value === 'string')).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Overview tab renders system health content
  // -----------------------------------------------------------------------
  describe('overview tab renders system health content', () => {
    it('loads system health metrics on mount', async () => {
      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.metrics.systemUptime).toBe(99.98);
      expect(wrapper.vm.metrics.avgResponseTime).toBe(245);
    });

    it('populates healthServices from API response', async () => {
      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.healthServices.length).toBeGreaterThan(0);
    });

    it('populates resourceUsage from API response', async () => {
      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.resourceUsage).toEqual([
        { id: 'cpu', label: expect.any(String), value: 42 },
        { id: 'memory', label: expect.any(String), value: 78 },
        { id: 'storage', label: expect.any(String), value: 92 },
        { id: 'network', label: expect.any(String), value: 35 }
      ]);
    });
  });

  // -----------------------------------------------------------------------
  // Users tab renders user management UI
  // -----------------------------------------------------------------------
  describe('users tab renders user management UI', () => {
    it('loads user stats when users tab is activated', async () => {
      const wrapper = createAdminDashboardWrapper();
      mockGetUserStats.mockClear();

      wrapper.vm.setActiveTab('users');
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.userStats.totalUsers).toBe(150);
      expect(wrapper.vm.userStats.monthlyActiveUsers).toBe(130);
      await wrapper.vm.$nextTick();

      // #146 — the tile is labelled MAU; it must render the MONTHLY count,
      // not the currently-active one wearing a monthly label
      const mauValue = wrapper.find('[data-test-id="stat-users-mau-value"]');
      expect(mauValue.exists()).toBe(true);
      expect(mauValue.text()).toBe('130');
    });

    it('populates userSearchResults from API response', async () => {
      const wrapper = createAdminDashboardWrapper();
      mockGetUserStats.mockClear();

      wrapper.vm.setActiveTab('users');
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.userSearchResults.length).toBeGreaterThan(0);
    });
  });

  // -----------------------------------------------------------------------
  // Loading state during data fetch
  // -----------------------------------------------------------------------
  describe('loading state', () => {
    it('isLoading is set during system health fetch', () => {
      mockGetSystemHealth.mockReturnValueOnce(new Promise(() => {}));
      const wrapper = createAdminDashboardWrapper();
      // loadSystemHealth was called and is still pending
      expect(wrapper.vm.isLoading).toBe(true);
    });

    it('isLoading is false after system health completes', async () => {
      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.isLoading).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Window event listener cleanup
  // -----------------------------------------------------------------------
  describe('lifecycle cleanup', () => {
    it('removes themeChange listener on unmount', () => {
      const wrapper = createAdminDashboardWrapper();
      const removeSpy = jest.spyOn(window, 'removeEventListener');
      wrapper.unmount();

      expect(removeSpy).toHaveBeenCalledWith('themeChange', expect.any(Function));
      removeSpy.mockRestore();
    });
  });

  // -----------------------------------------------------------------------
  // keycloakAdminUrl computed
  // -----------------------------------------------------------------------
  describe('keycloakAdminUrl computed', () => {
    it('builds admin URL from oidcConfig authority', () => {
      const wrapper = createAdminDashboardWrapper();
      const url = wrapper.vm.keycloakAdminUrl;
      expect(url).toContain('/auth/admin/');
      expect(url).toContain('/genie/');
    });
  });

  // -----------------------------------------------------------------------
  // Task 1a: Tab switching — all tabs
  // -----------------------------------------------------------------------
  describe('setActiveTab — all tab data loading', () => {
    it('loads database stats when database tab is activated', async () => {
      const wrapper = createAdminDashboardWrapper();
      const dbMock = require('../../services/databaseOperationsService').getDatabaseStats;
      dbMock.mockClear();

      wrapper.vm.setActiveTab('database');
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.activeTab).toBe('database');
      expect(dbMock).toHaveBeenCalled();
    });

    it('loads logs summary and logs when logs tab is activated', async () => {
      const wrapper = createAdminDashboardWrapper();
      mockGetLogsSummary.mockClear();
      mockGetLogs.mockClear();

      wrapper.vm.setActiveTab('logs');
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.activeTab).toBe('logs');
      expect(mockGetLogsSummary).toHaveBeenCalled();
      expect(mockGetLogs).toHaveBeenCalled();
    });

    it('loads knowledge hierarchy when hierarchy tab is activated with empty data', async () => {
      const wrapper = createAdminDashboardWrapper();
      const treeMock = require('../../services/serviceTreeService').getAdminCategories;
      treeMock.mockClear();

      wrapper.vm.knowledgeHierarchy = [];
      wrapper.vm.setActiveTab('hierarchy');
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.activeTab).toBe('hierarchy');
      expect(treeMock).toHaveBeenCalled();
    });

    it('loads documents when documents tab is activated', async () => {
      const wrapper = createAdminDashboardWrapper();
      const docMock = require('../../services/documentFileService').getFiles;
      docMock.mockClear();

      wrapper.vm.setActiveTab('documents');
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.activeTab).toBe('documents');
      expect(docMock).toHaveBeenCalled();
    });

    it('does not reload hierarchy if data already exists', async () => {
      const wrapper = createAdminDashboardWrapper();
      const treeMock = require('../../services/serviceTreeService').getAdminCategories;
      treeMock.mockClear();
      wrapper.vm.knowledgeHierarchy = [{ _key: 'cat-1', nameEN: 'Existing' }];

      wrapper.vm.setActiveTab('hierarchy');
      await wrapper.vm.$nextTick();

      expect(treeMock).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // The hierarchy panel reads the wire spelling (nameEN) the admin tree
  // publishes, not the localized name.
  // -----------------------------------------------------------------------
  describe('loadKnowledgeHierarchy — nameEN mapping', () => {
    it('maps the payload nameEN onto the editor rows at both levels', async () => {
      const treeMock = require('../../services/serviceTreeService').getAdminCategories;
      treeMock.mockClear();
      treeMock.mockResolvedValueOnce([
        {
          catKey: 'cat-1',
          catCode: 'taxes',
          name: 'Impuestos',
          nameEN: 'Taxes',
          children: [
            {
              _key: 'svc-1',
              name: 'Declaración de impuestos',
              nameEN: 'Tax Filing'
            }
          ]
        }
      ]);

      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.loadKnowledgeHierarchy();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.knowledgeHierarchy).toHaveLength(1);
      // Localized and EN values differ on purpose: the rows must carry the
      // EN spelling the filter wire speaks, and a mapping that picked the
      // localized name would read 'Impuestos' here.
      expect(wrapper.vm.knowledgeHierarchy[0]).toMatchObject({
        _key: 'cat-1',
        nameEN: 'Taxes'
      });
      expect(wrapper.vm.knowledgeHierarchy[0].services).toHaveLength(1);
      expect(wrapper.vm.knowledgeHierarchy[0].services[0]).toMatchObject({
        _key: 'svc-1',
        nameEN: 'Tax Filing'
      });
    });

    it('falls back to the payload name when the tree predates the nameEN field', async () => {
      const treeMock = require('../../services/serviceTreeService').getAdminCategories;
      treeMock.mockClear();
      treeMock.mockResolvedValueOnce([
        {
          catKey: 'cat-1',
          catCode: 'taxes',
          name: 'Taxes',
          children: [{ _key: 'svc-1', name: 'Tax Filing' }]
        }
      ]);

      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.loadKnowledgeHierarchy();
      await wrapper.vm.$nextTick();

      // A tree without the field is a response from a backend older than
      // it: the panel is fetched in English, so the payload's `name` IS
      // the English translation there. Same fallback the mobile collector
      // makes for the same deploy window.
      expect(wrapper.vm.knowledgeHierarchy[0]).toMatchObject({
        _key: 'cat-1',
        nameEN: 'Taxes'
      });
      expect(wrapper.vm.knowledgeHierarchy[0].services[0]).toMatchObject({
        _key: 'svc-1',
        nameEN: 'Tax Filing'
      });
    });
  });

  // -----------------------------------------------------------------------
  // Task 1b: Dirty state protection — isFormDirty computed
  // -----------------------------------------------------------------------
  describe('isFormDirty computed', () => {
    it('returns false when no originalHierarchyFormState', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.originalHierarchyFormState = null;
      expect(wrapper.vm.isFormDirty).toBe(false);
    });

    it('returns false when form matches original state', () => {
      const wrapper = createAdminDashboardWrapper();
      const serialized = JSON.stringify(wrapper.vm.hierarchyForm);
      wrapper.vm.originalHierarchyFormState = serialized;
      expect(wrapper.vm.isFormDirty).toBe(false);
    });

    it('returns true when form differs from original state', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.originalHierarchyFormState = JSON.stringify({ nameEN: 'old' });
      wrapper.vm.hierarchyForm.nameEN = 'changed';
      expect(wrapper.vm.isFormDirty).toBe(true);
    });

    it('setActiveTab shows confirm dialog when hierarchy tab has unsaved changes', async () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.activeTab = 'hierarchy';
      wrapper.vm.originalHierarchyFormState = JSON.stringify({ nameEN: 'old' });
      wrapper.vm.hierarchyForm.nameEN = 'changed';

      wrapper.vm.setActiveTab('users');
      await wrapper.vm.$nextTick();

      // Tab should NOT switch — confirm dialog is shown instead
      expect(wrapper.vm.activeTab).toBe('hierarchy');
      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
    });

    it('confirm dialog onConfirm proceeds with tab switch', async () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.activeTab = 'hierarchy';
      wrapper.vm.originalHierarchyFormState = JSON.stringify({ nameEN: 'old' });
      wrapper.vm.hierarchyForm.nameEN = 'changed';

      wrapper.vm.setActiveTab('users');
      await wrapper.vm.$nextTick();

      // Simulate user confirming the dialog
      await wrapper.vm.confirmDialogState.onConfirm();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.activeTab).toBe('users');
      expect(wrapper.vm.confirmDialogState.visible).toBe(false);
    });

    it('confirm dialog onCancel keeps user on hierarchy tab', async () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.activeTab = 'hierarchy';
      wrapper.vm.originalHierarchyFormState = JSON.stringify({ nameEN: 'old' });
      wrapper.vm.hierarchyForm.nameEN = 'changed';

      wrapper.vm.setActiveTab('users');
      await wrapper.vm.$nextTick();

      await wrapper.vm.confirmDialogState.onCancel();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.activeTab).toBe('hierarchy');
      expect(wrapper.vm.confirmDialogState.visible).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // KH translation save — rows are trimmed/validated in the component and
  // converted to the backend write contract ({languageCode, translation})
  // by serviceTreeService (tested there).
  // -----------------------------------------------------------------------
  describe('saveHierarchyItem payload contract', () => {
    // Mount the dashboard with an open edit-service form holding `translations`.

    // One contract — the rows the form sends are normalized — four shapes of
    // the input that used to reach the backend as-is.
    [
      {
        label: 'passes the rows through',
        rows: [{ lang: 'fr', text: 'Déclaration fiscale' }],
        expected: [{ lang: 'fr', text: 'Déclaration fiscale' }]
      },
      {
        label: 'trims whitespace from lang and text',
        rows: [{ lang: ' fr ', text: '  Déclaration fiscale  ' }],
        expected: [{ lang: 'fr', text: 'Déclaration fiscale' }]
      },
      {
        label: 'drops rows with a null lang or text',
        rows: [
          { lang: null, text: 'orphan' },
          { lang: 'fr', text: 'Nom' }
        ],
        expected: [{ lang: 'fr', text: 'Nom' }]
      },
      {
        label: 'drops rows with a non-string lang or text (legacy numeric docs)',
        rows: [
          { lang: 'fr', text: 123 },
          { lang: 'es', text: 'Nombre' }
        ],
        expected: [{ lang: 'es', text: 'Nombre' }]
      }
    ].forEach(({ label, rows, expected }) => {
      it(`${label} before sending`, async () => {
        const { wrapper, treeMock } = mountEditingService(rows);

        await wrapper.vm.saveHierarchyItem();

        expect(treeMock.updateService).toHaveBeenCalledWith('svc-1', {
          nameEN: 'Tax Filing',
          translations: expected
        });
      });
    });

    it('trims the nameEN field in the payload', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
      wrapper.vm.hierarchyForm.nameEN = '  Tax Filing  ';

      await wrapper.vm.saveHierarchyItem();

      expect(treeMock.updateService).toHaveBeenCalledWith('svc-1', {
        nameEN: 'Tax Filing',
        translations: [{ lang: 'fr', text: 'Nom' }]
      });
    });

    // --- #2226: the delete intent is EXPLICIT ---
    // The form records the language codes its load returned; the save
    // compares them against the submission. A save that keeps every loaded
    // language must NOT ask the backend to replace (the 2026-11-30 loss: a
    // rename re-saved two languages and the backend deleted the other
    // twelve).

    it('a save that keeps every loaded language merges — no replace flag', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
      wrapper.vm.hierarchyLoadedLangCodes = ['FR'];

      await wrapper.vm.saveHierarchyItem();

      expect(treeMock.updateService).toHaveBeenCalledWith('svc-1', {
        nameEN: 'Tax Filing',
        translations: [{ lang: 'fr', text: 'Nom' }]
      });
    });

    it('a save that drops a loaded language replaces — the curator deleted the row', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
      wrapper.vm.hierarchyLoadedLangCodes = ['FR', 'ES'];

      await wrapper.vm.saveHierarchyItem();

      expect(treeMock.updateService).toHaveBeenCalledWith('svc-1', {
        nameEN: 'Tax Filing',
        translations: [{ lang: 'fr', text: 'Nom' }],
        replaceTranslations: true
      });
    });

    it('the loaded/submitted comparison is case-insensitive', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'FR', text: 'Nom' }]);
      wrapper.vm.hierarchyLoadedLangCodes = ['fr'];

      await wrapper.vm.saveHierarchyItem();

      expect(treeMock.updateService.mock.calls[0][1].replaceTranslations).toBeUndefined();
    });

    it('an edit-category save that drops a loaded language replaces too', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
      treeMock.updateCategory.mockClear();
      wrapper.vm.hierarchyForm.mode = 'editCategory';
      wrapper.vm.hierarchyLoadedLangCodes = ['FR', 'ES'];

      await wrapper.vm.saveHierarchyItem();

      expect(treeMock.updateCategory).toHaveBeenCalledWith(
        'svc-1',
        expect.objectContaining({ replaceTranslations: true })
      );
    });

    it('a form that loaded nothing never asks for a replace', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
      // hierarchyLoadedLangCodes stays [] — e.g. the owner had no rows when
      // the form loaded and the curator typed a fresh one. Nothing was
      // loaded, so nothing can have been dropped: the save merges.
      await wrapper.vm.saveHierarchyItem();

      expect(treeMock.updateService.mock.calls[0][1].replaceTranslations).toBeUndefined();
    });

    it('shows an error and saves nothing on an unknown form mode', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
      wrapper.vm.hierarchyForm.mode = 'teleportCategory';

      await wrapper.vm.saveHierarchyItem();

      expect(treeMock.updateService).not.toHaveBeenCalled();
      expect(mockEventBusEmit).toHaveBeenCalledWith('notification:show', expect.objectContaining({ type: 'error' }));
    });

    it('shows the generic save-error toast when the service call rejects', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
      // apiClient rejects with {status, data, message} and toasts the
      // backend reason itself; the component adds its own action-level toast.
      treeMock.updateService.mockRejectedValueOnce({
        status: 400,
        data: { message: 'boom' },
        message: 'boom'
      });

      await wrapper.vm.saveHierarchyItem();

      const emissions = mockEventBusEmit.mock.calls.filter((c) => c[0] === 'notification:show');
      const errorToast = emissions.find(([, p]) => p.type === 'error');
      expect(errorToast).toBeTruthy();
      expect(errorToast[1].message).toBe('Failed to save hierarchy item.');
    });

    it('rejects duplicates that differ only in case ("fr" vs "FR")', async () => {
      const { wrapper, treeMock } = mountEditingService([
        { lang: 'fr', text: 'A' },
        { lang: 'FR', text: 'B' }
      ]);

      await wrapper.vm.saveHierarchyItem();

      expect(treeMock.updateService).not.toHaveBeenCalled();
      expect(mockEventBusEmit).toHaveBeenCalledWith('notification:show', expect.objectContaining({ type: 'error' }));
    });

    it('never reports a save failure when the post-save refresh fails', async () => {
      const { wrapper } = mountEditingService([{ lang: 'fr', text: 'Déclaration fiscale' }]);
      const treeMock = require('../../services/serviceTreeService');
      treeMock.getAdminCategories.mockRejectedValueOnce(new Error('refresh blip'));

      await wrapper.vm.saveHierarchyItem();

      // The save succeeded: the success toast is shown and the misleading
      // save-error toast never appears (the refresh reports its own
      // accurate load-error toast instead).
      const emissions = mockEventBusEmit.mock.calls.filter((c) => c[0] === 'notification:show');
      expect(emissions.some(([, p]) => p.type === 'success')).toBe(true);
      expect(emissions.some(([, p]) => p.message === 'Failed to save hierarchy item.')).toBe(false);
    });

    it('disables the Save button only while the hierarchy save itself runs', async () => {
      const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Déclaration fiscale' }]);
      wrapper.vm.activeTab = 'hierarchy';
      await wrapper.vm.$nextTick();

      // An unrelated admin operation (logs, security scan) holds the
      // dashboard-wide isLoading flag: it must not disable the form's
      // Save button.
      wrapper.vm.isLoading = true;
      await wrapper.vm.$nextTick();

      const saveButton = () =>
        wrapper.findAll('button').filter((b) => b.text() === 'Save' && b.attributes('disabled') !== undefined);
      const enabledSaveButton = () => wrapper.findAll('button').filter((b) => b.text() === 'Save');
      expect(enabledSaveButton().length).toBeGreaterThan(0);
      expect(saveButton().length).toBe(0);

      // While the hierarchy save runs, the button IS disabled.
      let resolveSave;
      treeMock.updateService.mockReturnValue(
        new Promise((resolve) => {
          resolveSave = resolve;
        })
      );
      const saving = wrapper.vm.saveHierarchyItem();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.isSavingHierarchyItem).toBe(true);
      expect(saveButton().length).toBeGreaterThan(0);

      resolveSave({ data: { _key: 'svc-1' } });
      await saving;

      expect(wrapper.vm.isSavingHierarchyItem).toBe(false);
      expect(saveButton().length).toBe(0);
    });
  });

  // -----------------------------------------------------------------------
  // Task 1c: Loading/error states
  // -----------------------------------------------------------------------
  describe('error handling', () => {
    it('loadSystemHealth shows error notification on API failure', async () => {
      mockGetSystemHealth.mockRejectedValueOnce(new Error('Network error'));
      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(mockEventBusEmit).toHaveBeenCalledWith('notification:show', expect.objectContaining({ type: 'error' }));
    });

    it('loadSystemHealth shows error when response lacks metrics', async () => {
      mockGetSystemHealth.mockResolvedValueOnce({ noMetrics: true });
      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(mockEventBusEmit).toHaveBeenCalledWith('notification:show', expect.objectContaining({ type: 'error' }));
    });

    it('loadLogsSummary handles invalid response structure', async () => {
      mockGetLogsSummary.mockResolvedValueOnce({ data: { notAnArray: true } });
      const wrapper = createAdminDashboardWrapper();
      mockEventBusEmit.mockClear();

      await wrapper.vm.loadLogsSummary();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.errorLogsSummary).toEqual([]);
      expect(wrapper.vm.warningLogsSummary).toEqual([]);
      expect(mockEventBusEmit).toHaveBeenCalledWith('notification:show', expect.objectContaining({ type: 'error' }));
    });

    // MR !343 round-2 finding #6b: pin the canonical /admin/logs/summary
    // wire contract — service returns the full axios response (`{ data:
    // { errors, warnings, date } }`); component reads `response.data.errors`.
    // A previous round-1 mismatch (service extracted `response.data` before
    // returning) left the panel silently broken even on the success path.
    it('loadLogsSummary populates error/warning lists via canonical wire', async () => {
      mockGetLogsSummary.mockResolvedValueOnce({
        data: {
          errors: [{ level: 'ERROR', message: 'boom' }],
          warnings: [{ level: 'WARN', message: 'hiss' }],
          date: '2026-05-26'
        }
      });
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadLogsSummary();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.errorLogsSummary).toEqual([{ level: 'ERROR', message: 'boom' }]);
      expect(wrapper.vm.warningLogsSummary).toEqual([{ level: 'WARN', message: 'hiss' }]);
    });

    it('loadLogsSummary handles API error gracefully', async () => {
      mockGetLogsSummary.mockRejectedValueOnce(new Error('Server error'));
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadLogsSummary();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.errorLogsSummary).toEqual([]);
      expect(wrapper.vm.warningLogsSummary).toEqual([]);
    });

    it('loadSecurityMetrics failure surfaces an error state, never a clean bill', async () => {
      // REVIEW H2: the old test pinned the lie — a failed fetch installed the
      // all-zero "Never scanned, no vulnerabilities" shape, which the tab
      // renders as "Your system appears to be secure". A failed fetch is an
      // error state, not a security verdict.
      mockGetSecurityMetrics.mockRejectedValueOnce(new Error('Security API down'));
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadSecurityMetrics();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityMetrics).toBeNull();
      expect(wrapper.vm.securityMetricsError).toBe(true);
    });

    it('loadSecurityDetails failure sets securityDetailsError and nulls the details', async () => {
      // REVIEW H2: the service no longer returns the fabricated all-empty
      // shape on failure (that shape IS the "system appears secure" render);
      // it rejects, and the component surfaces the error state.
      mockGetSecurityDetails.mockRejectedValueOnce(new Error('Scan store down'));
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadSecurityDetails();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityDetails).toBeNull();
      expect(wrapper.vm.securityDetailsError).toBe(true);
    });

    it('boots honest: metrics are null and the tiles render dashes before any load', () => {
      // REVIEW H1: the fabricated boot defaults (99.98% uptime, 245ms,
      // 0.05% error rate) are gone — nothing renders until a measurement
      // lands, and unmeasured renders a dash.
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.vm.metrics.systemUptime).toBeNull();
      expect(wrapper.vm.metrics.avgResponseTime).toBeNull();
      expect(wrapper.vm.metrics.errorRate).toBeNull();
      expect(wrapper.vm.uptimeLabel).toBe('—');
      expect(wrapper.vm.responseTimeLabel).toBe('—');
      expect(wrapper.vm.errorRateLabel).toBe('—');
      // REVIEW round-2 F2: the MAU tile was the last fabricated boot value
      // (hardcoded 1,247) — it renders a dash too until analytics load.
      expect(wrapper.vm.mauLabel).toBe('—');
      expect(wrapper.vm.healthServices).toBeNull();
      expect(wrapper.vm.resourceUsage).toBeNull();
      expect(wrapper.vm.dbStats).toBeNull();
    });

    it('loadSystemHealth failure sets the error state and nulls every surface', async () => {
      // Mount fires loadInitialData → loadSystemHealth against the base
      // success mock; flush it so the Once-rejection below is consumed by
      // THIS test's explicit call, not the mount's.
      const wrapper = createAdminDashboardWrapper();
      await flushPromises();
      mockGetSystemHealth.mockRejectedValueOnce(new Error('Health endpoint down'));

      await wrapper.vm.loadSystemHealth();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.healthLoadError).toBe(true);
      expect(wrapper.vm.healthServices).toBeNull();
      expect(wrapper.vm.resourceUsage).toBeNull();
      expect(wrapper.vm.metrics.systemUptime).toBeNull();
    });

    it('loadSystemHealth restores the surfaces on a later success', async () => {
      const wrapper = createAdminDashboardWrapper();
      await flushPromises(); // mount-time load settles first
      mockGetSystemHealth.mockRejectedValueOnce(new Error('down'));

      await wrapper.vm.loadSystemHealth();
      expect(wrapper.vm.healthLoadError).toBe(true);

      await wrapper.vm.loadSystemHealth(); // the mock's base success resolves again
      expect(wrapper.vm.healthLoadError).toBe(false);
      expect(wrapper.vm.healthServices).toEqual([{ id: 'apiServices', name: 'API Services', status: 'good' }]);
    });

    it('loadDatabaseStats failure sets dbStatsError and nulls the stats', async () => {
      const dbMock = require('../../services/databaseOperationsService').getDatabaseStats;
      dbMock.mockRejectedValueOnce(new Error('Arango down'));
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadDatabaseStats();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.dbStatsError).toBe(true);
      expect(wrapper.vm.dbStats).toBeNull();
    });

    it('loadDatabaseStats treats a figure-less payload as a failure', async () => {
      const dbMock = require('../../services/databaseOperationsService').getDatabaseStats;
      // REVIEW round-2 F6: the `success:false` guard was dead code — the
      // wired backend service either returns real figures or THROWS; a
      // payload without figures is a contract break, not a renderable state.
      dbMock.mockResolvedValueOnce({ data: {} });
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadDatabaseStats();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.dbStatsError).toBe(true);
      expect(wrapper.vm.dbStats).toBeNull();
    });

    it('runSecurityScan updates the real lastSecurityScan key (not the dead lastScan)', async () => {
      // REVIEW H2 (passing fix): the post-scan update wrote `lastScan` while
      // the loader's key is `lastSecurityScan` — the visible value never
      // moved after a scan.
      mockRunSecurityScan.mockResolvedValueOnce({ success: true, data: {} });
      mockGetSecurityDetails.mockResolvedValueOnce({
        lastScan: '2026-11-10T12:00:00Z',
        vulnerabilities: { critical: 1, medium: 0, low: 0 },
        vulnerabilityDetails: { critical: [], medium: [], low: [] },
        failedLoginDetails: [],
        suspiciousDetails: []
      });
      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.loadSecurityMetrics();
      wrapper.vm.securityMetrics.lastSecurityScan = '2 days ago';

      await wrapper.vm.runSecurityScan();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityMetrics.lastSecurityScan).toBe('Just now');
      expect(wrapper.vm.securityMetrics.vulnerabilities).toEqual({ critical: 0, medium: 0, low: 0 });
    });

    it('runSecurityScan surfaces an error state when refreshing the results fails', async () => {
      // REVIEW round-2 F1: the scan ran server-side, but loadSecurityDetails
      // rejected — stamping "Just now" with stale zero counts would be a
      // fabricated clean bill over a failed refresh. The component must
      // enter the error state instead.
      const wrapper = createAdminDashboardWrapper();
      await wrapper.vm.loadSecurityMetrics(); // base mock: a metrics object exists
      mockRunSecurityScan.mockResolvedValueOnce({ success: true, data: {} });
      mockGetSecurityDetails.mockRejectedValueOnce(new Error('Scan store down'));

      await wrapper.vm.runSecurityScan();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityDetailsError).toBe(true);
      expect(wrapper.vm.securityMetricsError).toBe(true);
      expect(wrapper.vm.securityMetrics).toBeNull();
      // No fabricated "Just now" may land anywhere in the stale tiles.
      const toasts = mockEventBusEmit.mock.calls.filter((c) => c[0] === 'notification:show');
      const errorToast = toasts.find(([, p]) => p.type === 'error');
      expect(errorToast).toBeTruthy();
      expect(errorToast[1].message).toContain('refresh');
    });

    it('hides stale findings under the error card when a later metrics load fails', async () => {
      // REVIEW pass-3 (altitude): the findings section carried its own v-if
      // that ignored the error flags — after a healthy tab visit, a failed
      // metrics reload rendered STALE findings beneath the fresh error card.
      const wrapper = createAdminDashboardWrapper();
      await flushPromises(); // mount-time load settles against base mocks

      // A healthy security load populates metrics AND details.
      mockGetSecurityMetrics.mockResolvedValueOnce({
        data: {
          failedLoginAttempts: 5,
          suspiciousActivities: 2,
          lastSecurityScan: 'Yesterday',
          vulnerabilities: { critical: 1, medium: 2, low: 3 }
        }
      });
      mockGetSecurityDetails.mockResolvedValueOnce({
        lastScan: '2026-11-10T10:00:00Z',
        vulnerabilities: { critical: 1, medium: 2, low: 3 },
        vulnerabilityDetails: {
          critical: [{ type: 'xss', severity: 'critical', description: 'd', recommendation: 'r' }],
          medium: [],
          low: []
        },
        failedLoginDetails: [],
        suspiciousDetails: [],
        patternMatches: []
      });
      await wrapper.vm.loadSecurityMetrics();
      wrapper.vm.activeTab = 'security'; // the watcher fires no loads for this tab
      await wrapper.vm.$nextTick();
      expect(wrapper.find('.security-findings-section').exists()).toBe(true);

      // The metrics reload fails; the stale details stay in state untouched.
      mockGetSecurityMetrics.mockRejectedValueOnce(new Error('metrics down'));
      await wrapper.vm.loadSecurityMetrics();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityUnavailable).toBe(true);
      expect(wrapper.vm.securityDetails).not.toBeNull();
      expect(wrapper.find('[data-test-id="security-error"]').exists()).toBe(true);
      expect(wrapper.find('.security-findings-section').exists()).toBe(false);
    });

    it('treats a data-less metrics envelope as a failure, not a blank card', async () => {
      // REVIEW pass-3 (altitude): the sibling loaders treat a shape-break as
      // a failure; here the raw {success:false} body (no data) silently
      // no-op'd — a blank card with neither error nor retry.
      const wrapper = createAdminDashboardWrapper();
      await flushPromises();
      mockGetSecurityMetrics.mockResolvedValueOnce({ success: false, message: 'VL down' });
      wrapper.vm.activeTab = 'security';

      await wrapper.vm.loadSecurityMetrics();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityMetricsError).toBe(true);
      expect(wrapper.vm.securityMetrics).toBeNull();
      expect(wrapper.find('[data-test-id="security-error"]').exists()).toBe(true);
      expect(wrapper.find('[data-test-id="security-retry"]').exists()).toBe(true);
    });

    it('retrySecurity retries only the fetch that actually fired', async () => {
      // REVIEW round-4 coverage: the two-branch dispatch had no test — a
      // refactor flipping it (a redundant metrics round-trip on a
      // details-only failure) passed the whole suite silently.
      const wrapper = createAdminDashboardWrapper();
      await flushPromises();
      const metricsSpy = jest.spyOn(wrapper.vm, 'loadSecurityMetrics').mockImplementation(() => {});
      const detailsSpy = jest.spyOn(wrapper.vm, 'loadSecurityDetails').mockImplementation(() => {});

      wrapper.vm.securityMetricsError = true;
      wrapper.vm.securityDetailsError = false;
      await wrapper.vm.retrySecurity();
      expect(metricsSpy).toHaveBeenCalledTimes(1);
      expect(detailsSpy).not.toHaveBeenCalled();

      metricsSpy.mockClear();
      wrapper.vm.securityMetricsError = false;
      wrapper.vm.securityDetailsError = true;
      await wrapper.vm.retrySecurity();
      expect(metricsSpy).not.toHaveBeenCalled();
      expect(detailsSpy).toHaveBeenCalledTimes(1);
      metricsSpy.mockRestore();
      detailsSpy.mockRestore();
    });

    it('renders the security loading state while the security load is in flight', async () => {
      // REVIEW round-4 coverage: the security-loading tri-state render was
      // unpinned — the F4 loading card could vanish without a red test.
      const wrapper = createAdminDashboardWrapper();
      await flushPromises();
      wrapper.vm.activeTab = 'security';
      wrapper.vm.securityLoading = true;
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test-id="security-loading"]').exists()).toBe(true);
      expect(wrapper.find('[data-test-id="security-error"]').exists()).toBe(false);
    });

    it('renders the health, usage and db-stats error cards with their retry buttons', async () => {
      // REVIEW round-4 coverage: health-error / usage-error / db-stats-error
      // had no render assertions.
      const dbMock = require('../../services/databaseOperationsService').getDatabaseStats;
      const wrapper = createAdminDashboardWrapper();
      await flushPromises();
      mockGetSystemHealth.mockRejectedValueOnce(new Error('health down'));
      dbMock.mockRejectedValueOnce(new Error('arango down'));

      await wrapper.vm.loadSystemHealth();
      await wrapper.vm.loadDatabaseStats();
      await wrapper.vm.$nextTick();

      // The health/usage cards live on the overview tab; the db-stats card
      // on the database tab.
      expect(wrapper.find('[data-test-id="health-error"]').exists()).toBe(true);
      expect(wrapper.find('[data-test-id="usage-error"]').exists()).toBe(true);
      wrapper.vm.activeTab = 'database';
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test-id="db-stats-error"]').exists()).toBe(true);
      expect(wrapper.vm.healthLoadError).toBe(true);
      expect(wrapper.vm.dbStatsError).toBe(true);
    });

    it('shows the Measuring fallback on boot, before any measurement lands', () => {
      // REVIEW round-4 coverage: the boot state renders "Measuring…", never
      // a fabricated figure. REVIEW T2: pinned on the loading panel's own
      // handle (the wrapper carries test-id through to the primitive).
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.find('[data-test-id="health-measuring"]').exists()).toBe(true);
      expect(wrapper.find('[data-test-id="usage-measuring"]').exists()).toBe(true);
    });

    it('renders an ISO scan stamp localized and passes human strings through', () => {
      // REVIEW round-4: the /admin/security-metrics route stamps the tile
      // with a raw ISO string; the tile must not render it verbatim.
      const wrapper = createAdminDashboardWrapper();
      const stamped = wrapper.vm.formatScanStamp('2026-11-09T14:03:12.482Z');
      expect(stamped).toContain('2026'); // the same moment, rendered
      expect(stamped).not.toMatch(/^\d{4}-\d{2}-\d{2}T/); // not the raw ISO form
      expect(wrapper.vm.formatScanStamp('Never')).toBe('Never');
      expect(wrapper.vm.formatScanStamp('Just now')).toBe('Just now');
      expect(wrapper.vm.formatScanStamp('')).toBe('');
    });

    it('does not render the clean bill above a suspicious-activity table', async () => {
      // REVIEW round-4: the clean-bill conjunction ignored suspiciousDetails
      // — zero vulnerabilities + zero failed logins + 5 suspicious rows read
      // as "Your system appears to be secure" under a suspicious-activity
      // table. The exact false-verdict shape this wave kills.
      const wrapper = createAdminDashboardWrapper();
      await flushPromises();
      mockGetSecurityMetrics.mockResolvedValueOnce({
        data: {
          failedLoginAttempts: 0,
          suspiciousActivities: 5,
          lastSecurityScan: 'Yesterday',
          vulnerabilities: { critical: 0, medium: 0, low: 0 }
        }
      });
      mockGetSecurityDetails.mockResolvedValueOnce({
        lastScan: '2026-11-10T10:00:00Z',
        vulnerabilities: { critical: 0, medium: 0, low: 0 },
        vulnerabilityDetails: { critical: [], medium: [], low: [] },
        failedLoginDetails: [],
        suspiciousDetails: [{ timestamp: '2026-11-10T09:00:00Z', type: 'ERROR', message: 'suspicious login pattern' }],
        patternMatches: []
      });

      await wrapper.vm.loadSecurityMetrics();
      wrapper.vm.activeTab = 'security';
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test-id="security-error"]').exists()).toBe(false);
      expect(wrapper.text()).toContain('suspicious login pattern');
      expect(wrapper.text()).not.toContain('appears to be secure');
    });

    it('loadSecurityDetails maps patternMatches out of the severity buckets', async () => {
      // The backend stopped calling a bare substring a vulnerability.
      // The panel must show the term, the count and the real log line —
      // and none of it may reach the critical/medium/low lists.
      mockGetSecurityDetails.mockReset();
      mockGetSecurityDetails.mockResolvedValue({
        lastScan: '2026-09-28T18:00:00Z',
        vulnerabilities: { critical: 0, medium: 1, low: 0 },
        vulnerabilityDetails: { critical: [], medium: [], low: [] },
        patternMatches: [
          {
            type: 'attack_attempt',
            pattern: 'CSRF',
            occurrences: 2,
            sample:
              'logger=settings t=2026-09-25T08:13:01.983348506Z level=info ' +
              'var="GF_SECURITY_CSRF_TRUSTED_ORIGINS=https://localhost:8443"',
            sampleTimestamp: '2026-09-25T08:13:01.983348506Z',
            service: 'grafana',
            lastSeen: '2026-09-25T08:13:01.983348506Z'
          }
        ],
        failedLoginDetails: [],
        suspiciousDetails: []
      });
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadSecurityDetails();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityDetails.vulnerabilityDetails.critical).toEqual([]);
      expect(wrapper.vm.securityDetails.patternMatches).toHaveLength(1);
      expect(wrapper.vm.securityDetails.patternMatches[0]).toEqual({
        type: 'attack_attempt',
        pattern: 'CSRF',
        occurrences: 2,
        sample:
          'logger=settings t=2026-09-25T08:13:01.983348506Z level=info ' +
          'var="GF_SECURITY_CSRF_TRUSTED_ORIGINS=https://localhost:8443"',
        sampleTimestamp: '2026-09-25T08:13:01.983348506Z',
        service: 'grafana',
        lastSeen: '2026-09-25T08:13:01.983348506Z'
      });
    });

    it('marks the pattern-match section with a neutral dot, not a severity colour', async () => {
      // Every other section in the panel opens with a severity dot. This
      // one must still have a dot or it reads as a rendering fault, but it
      // must not borrow a severity colour — the backend withdrew the
      // severity claim.
      mockGetSecurityDetails.mockReset();
      mockGetSecurityDetails.mockResolvedValue({
        lastScan: 'Never',
        patternMatches: [
          {
            type: 'attack_attempt',
            pattern: 'CSRF',
            occurrences: 1,
            sample: 'x',
            service: 'grafana'
          }
        ]
      });
      const wrapper = createAdminDashboardWrapper();

      // The section only renders once the security tab is active.
      wrapper.vm.setActiveTab('security');
      await wrapper.vm.loadSecurityDetails();
      await wrapper.vm.$nextTick();

      const section = wrapper.find('.pattern-match-section');
      expect(section.exists()).toBe(true);
      const dot = section.find('.severity-indicator');
      expect(dot.exists()).toBe(true);
      expect(dot.classes()).toContain('neutral');
      for (const severityClass of ['critical', 'medium', 'low', 'warning', 'info']) {
        expect(dot.classes()).not.toContain(severityClass);
      }
    });

    it('loadSecurityDetails defaults patternMatches to an empty list when absent', async () => {
      // A scan result cached before this field existed must not break
      // the panel.
      mockGetSecurityDetails.mockReset();
      mockGetSecurityDetails.mockResolvedValue({ lastScan: 'Never' });
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadSecurityDetails();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityDetails.patternMatches).toEqual([]);
    });

    it('loadSecurityDetails populates failedLoginDetails with backend log.level (caller-path for parseLogMessage)', async () => {
      // Backend `security-scan-service.js` produces { timestamp, level, message };
      // the AdminDashboard mapper must propagate `level` to the UI table — not
      // collapse every entry to UNKNOWN via parseLogMessage(plainString).
      // Use mockResolvedValue (persistent) rather than Once to bypass any stale
      // once-queues left over from earlier tests in this suite.
      mockGetSecurityDetails.mockReset();
      mockGetSecurityDetails.mockResolvedValue({
        lastScan: '2026-09-08T10:00:00Z',
        vulnerabilities: { critical: 0, medium: 0, low: 0 },
        failedLoginDetails: [
          {
            timestamp: '2026-09-08T10:00:00Z',
            level: 'ERROR',
            message: 'Invalid credentials'
          },
          {
            timestamp: '2026-09-08T10:01:00Z',
            level: 'WARN',
            message: 'Repeated failures'
          }
        ],
        suspiciousDetails: [
          {
            timestamp: '2026-09-08T10:02:00Z',
            level: 'WARNING',
            message: 'Anomalous IP'
          }
        ]
      });
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadSecurityDetails();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityDetails.failedLoginDetails).toEqual([
        {
          timestamp: '2026-09-08T10:00:00Z',
          type: 'ERROR',
          message: 'Invalid credentials'
        },
        {
          timestamp: '2026-09-08T10:01:00Z',
          type: 'WARN',
          message: 'Repeated failures'
        }
      ]);
      expect(wrapper.vm.securityDetails.suspiciousDetails).toEqual([
        {
          timestamp: '2026-09-08T10:02:00Z',
          type: 'WARNING',
          message: 'Anomalous IP'
        }
      ]);
    });

    it('loadSecurityDetails falls back to parseLogMessage when log.level is missing (legacy/printf path)', async () => {
      // Pairs with the previous test: when a backend row lacks `level`, the mapper
      // must feed `log.message` (a JSON-encoded string) through parseLogMessage.
      // Pins the fallback branch of mapAndParseLogDetail.
      mockGetSecurityDetails.mockReset();
      mockGetSecurityDetails.mockResolvedValue({
        lastScan: '2026-09-08T11:00:00Z',
        vulnerabilities: { critical: 0, medium: 0, low: 0 },
        failedLoginDetails: [
          {
            timestamp: '2026-09-08T11:00:00Z',
            message: JSON.stringify({
              level: 'ERROR',
              message: 'Legacy failure'
            })
          }
        ],
        suspiciousDetails: []
      });
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadSecurityDetails();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityDetails.failedLoginDetails).toEqual([
        {
          timestamp: '2026-09-08T11:00:00Z',
          type: 'ERROR',
          message: 'Legacy failure'
        }
      ]);
    });

    it('loadSecurityDetails does not propagate literal "null" timestamp when log row is missing fields', async () => {
      // Regression guard: mapAndParseLogDetail must coalesce a missing timestamp
      // to an empty string rather than propagating JS null through to the UI table.
      mockGetSecurityDetails.mockReset();
      mockGetSecurityDetails.mockResolvedValue({
        lastScan: '2026-09-08T12:00:00Z',
        vulnerabilities: { critical: 0, medium: 0, low: 0 },
        failedLoginDetails: [{ level: 'ERROR', message: 'no timestamp here' }],
        suspiciousDetails: []
      });
      const wrapper = createAdminDashboardWrapper();

      await wrapper.vm.loadSecurityDetails();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.securityDetails.failedLoginDetails[0]).toEqual({
        timestamp: '',
        type: 'ERROR',
        message: 'no timestamp here'
      });
    });
  });

  // -----------------------------------------------------------------------
  // Task 1d: Multi-column sorting
  // -----------------------------------------------------------------------
  describe('sortBy — multi-column sort with toggle', () => {
    it('toggles order when clicking same column', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.sortKey = 'file_name';
      wrapper.vm.sortOrders.file_name = 'asc';

      wrapper.vm.sortBy('file_name');
      expect(wrapper.vm.sortOrders.file_name).toBe('desc');
    });

    it('sets new sort key when clicking different column', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.sortKey = 'file_name';

      wrapper.vm.sortBy('upload_date');
      expect(wrapper.vm.sortKey).toBe('upload_date');
    });

    it('sortedAndFilteredDocuments sorts ascending by default', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', file_name: 'beta', dataprep: { status: 'ready' } },
        { _key: 'b', file_name: 'alpha', dataprep: { status: 'ready' } }
      ];
      wrapper.vm.sortKey = 'file_name';
      wrapper.vm.sortOrders.file_name = 'asc';

      const sorted = wrapper.vm.sortedAndFilteredDocuments;
      expect(sorted[0].file_name).toBe('alpha');
      expect(sorted[1].file_name).toBe('beta');
    });

    it('sortedAndFilteredDocuments sorts descending', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', file_name: 'alpha', dataprep: { status: 'ready' } },
        { _key: 'b', file_name: 'beta', dataprep: { status: 'ready' } }
      ];
      wrapper.vm.sortKey = 'file_name';
      wrapper.vm.sortOrders.file_name = 'desc';

      const sorted = wrapper.vm.sortedAndFilteredDocuments;
      expect(sorted[0].file_name).toBe('beta');
      expect(sorted[1].file_name).toBe('alpha');
    });

    it('sortedAndFilteredDocuments handles nested sort keys', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', file_name: 'a', dataprep: { status: 'ready' } },
        { _key: 'b', file_name: 'b', dataprep: { status: 'ingested' } }
      ];
      wrapper.vm.sortKey = 'dataprep.status';
      wrapper.vm.sortOrders['dataprep.status'] = 'asc';

      const sorted = wrapper.vm.sortedAndFilteredDocuments;
      expect(sorted[0]._key).toBe('b');
      expect(sorted[1]._key).toBe('a');
    });

    it('filteredDocuments returns empty when documents is empty', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [];
      expect(wrapper.vm.filteredDocuments).toEqual([]);
    });

    it('filteredDocuments filters by status', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', dataprep: { status: 'ready' } },
        { _key: 'b', dataprep: { status: 'processing' } }
      ];
      wrapper.vm.documentFilters.status = 'ready';

      expect(wrapper.vm.filteredDocuments).toHaveLength(1);
      expect(wrapper.vm.filteredDocuments[0]._key).toBe('a');
    });

    it('filteredDocuments returns all when status is "all"', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', dataprep: { status: 'ready' } },
        { _key: 'b', dataprep: { status: 'processing' } }
      ];
      wrapper.vm.documentFilters.status = 'all';

      expect(wrapper.vm.filteredDocuments).toHaveLength(2);
    });

    it('filteredDocuments matches status case-insensitively (dataprep persists Title Case)', () => {
      // Regression for #832: dataprep persists status capitalized ('Ingested',
      // 'Pending', 'Retracted') but the filter option values are lowercase.
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', dataprep: { status: 'Ingested' } },
        { _key: 'b', dataprep: { status: 'Pending' } },
        { _key: 'c', dataprep: { status: 'Retracted' } }
      ];
      wrapper.vm.documentFilters.status = 'ingested';

      const result = wrapper.vm.filteredDocuments;
      expect(result).toHaveLength(1);
      expect(result[0]._key).toBe('a');
    });

    it('filtering by "Ingested" does not hide degraded documents silently', () => {
      // A degraded phase lands the document as "Ingested with Warnings", not
      // "Ingested". That is the whole point: the badge must not lie. But it
      // means the exact-status filter drops those documents, so the dropdown
      // needs its own option or the operator can never isolate them.
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', dataprep: { status: 'Ingested' } },
        { _key: 'b', dataprep: { status: 'Ingested with Warnings' } }
      ];

      // DsSelect is stubbed as an auto-stub in this suite, so its <option>
      // children never reach the DOM. Assert the option exists in the component
      // source instead — otherwise the filter below would be reachable only by
      // assignment, which is exactly the silent gap this guards.
      const fs = require('fs');
      const path = require('path');
      const source = fs.readFileSync(path.resolve(__dirname, '../../components/AdminDashboard.vue'), 'utf-8');
      expect(source).toContain('<option value="ingested with warnings">');
      expect(source).toContain("translate('admin.documents.statusWarning'");

      wrapper.vm.documentFilters.status = 'ingested with warnings';
      const degraded = wrapper.vm.filteredDocuments;
      expect(degraded).toHaveLength(1);
      expect(degraded[0]._key).toBe('b');
    });

    it('getStatusVariant renders a degraded document as a warning badge', () => {
      const wrapper = createAdminDashboardWrapper();
      expect(
        wrapper.vm.getStatusVariant({
          dataprep: { status: 'Ingested with Warnings' }
        })
      ).toBe('warning');
      // And a clean one is still the success badge, so the state means something.
      expect(wrapper.vm.getStatusVariant({ dataprep: { status: 'Ingested' } })).toBe('success');
    });

    it('a degraded document can still be re-ingested', () => {
      // The remedy for a degraded document is to raise the budget and ingest
      // again, so the Ingest button must stay available for it. This is the one
      // place where "not exactly 'Ingested'" is the correct behaviour, and it
      // is load-bearing: widening that comparison to include the warning state
      // would hide the remedy.
      const wrapper = createAdminDashboardWrapper();
      // selectedDocuments holds file_ids — showIngestButton resolves them back
      // through `documents`, so a document with only a _key matches nothing and
      // the assertion would pass for the wrong reason.
      wrapper.vm.documents = [{ file_id: 'b', dataprep: { status: 'Ingested with Warnings' } }];
      wrapper.vm.selectedDocuments = ['b'];
      expect(wrapper.vm.showIngestButton).toBe(true);

      wrapper.vm.documents = [{ file_id: 'a', dataprep: { status: 'Ingested' } }];
      wrapper.vm.selectedDocuments = ['a'];
      expect(wrapper.vm.showIngestButton).toBe(false);
    });

    it('filteredDocuments matches Retracted/Pending status case-insensitively', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', dataprep: { status: 'Ingested' } },
        { _key: 'b', dataprep: { status: 'Pending' } },
        { _key: 'c', dataprep: { status: 'Retracted' } }
      ];
      wrapper.vm.documentFilters.status = 'retracted';

      const result = wrapper.vm.filteredDocuments;
      expect(result).toHaveLength(1);
      expect(result[0]._key).toBe('c');
    });
  });

  // -----------------------------------------------------------------------
  // Task 1e: showIngestButton computed
  // -----------------------------------------------------------------------
  describe('showIngestButton computed', () => {
    it('returns false when no documents are selected', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.selectedDocuments = [];
      expect(wrapper.vm.showIngestButton).toBe(false);
    });

    it('returns false when selected documents contain ingested status', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'ingested' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8'];

      expect(wrapper.vm.showIngestButton).toBe(false);
    });

    it('returns true when selected documents are not ingested', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'ready' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8'];

      expect(wrapper.vm.showIngestButton).toBe(true);
    });

    it('returns false when any selected document has ingested status', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'ready' }
        },
        {
          _key: '39933120',
          file_id: '1774620171830_9589f57b',
          dataprep: { status: 'ingested' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8', '1774620171830_9589f57b'];

      expect(wrapper.vm.showIngestButton).toBe(false);
    });

    it('returns false when selected document has Title-Case ingested status (#832)', () => {
      // Regression for #832: dataprep.status persisted as 'Ingested' (Title Case).
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'Ingested' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8'];

      expect(wrapper.vm.showIngestButton).toBe(false);
    });

    it('regression: filter must look up by file_id, NOT ArangoDB _key (cross-key shape)', () => {
      // Real-world shape: _key (ArangoDB internal) != file_id (semantic).
      // Pre-fix the filter used doc._key, but selectedDocuments carries file_ids,
      // so the lookup silently fails and the button stays visible for an
      // already-ingested file. This test would have caught that secondary bug.
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'Ingested' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8'];

      expect(wrapper.vm.showIngestButton).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Task 1f: Confirm dialog
  // -----------------------------------------------------------------------
  describe('showConfirmDialog / resetConfirmDialog', () => {
    it('showConfirmDialog sets visible state with custom options', () => {
      const wrapper = createAdminDashboardWrapper();
      const onConfirm = jest.fn();
      const onCancel = jest.fn();

      wrapper.vm.showConfirmDialog({
        title: 'Delete Item?',
        message: 'This cannot be undone.',
        confirmText: 'Delete',
        cancelText: 'Keep',
        onConfirm,
        onCancel
      });

      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      expect(wrapper.vm.confirmDialogState.title).toBe('Delete Item?');
      expect(wrapper.vm.confirmDialogState.message).toBe('This cannot be undone.');
      expect(wrapper.vm.confirmDialogState.confirmText).toBe('Delete');
      expect(wrapper.vm.confirmDialogState.cancelText).toBe('Keep');
    });

    it('showConfirmDialog uses default text when not provided', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.showConfirmDialog({});

      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      expect(wrapper.vm.confirmDialogState.title).toBeTruthy();
      expect(wrapper.vm.confirmDialogState.message).toBeTruthy();
    });

    it('resetConfirmDialog resets all state to defaults', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.showConfirmDialog({ title: 'Test', message: 'Test' });
      expect(wrapper.vm.confirmDialogState.visible).toBe(true);

      wrapper.vm.resetConfirmDialog();
      expect(wrapper.vm.confirmDialogState.visible).toBe(false);
      expect(wrapper.vm.confirmDialogState.title).toBe('');
      expect(wrapper.vm.confirmDialogState.message).toBe('');
    });

    it('confirm dialog onConfirm callback is called and dialog resets', async () => {
      const wrapper = createAdminDashboardWrapper();
      const onConfirm = jest.fn();

      wrapper.vm.showConfirmDialog({ title: 'Test', onConfirm });
      await wrapper.vm.confirmDialogState.onConfirm();

      expect(onConfirm).toHaveBeenCalled();
      expect(wrapper.vm.confirmDialogState.visible).toBe(false);
    });

    it('confirm dialog onCancel callback is called and dialog resets', async () => {
      const wrapper = createAdminDashboardWrapper();
      const onCancel = jest.fn();

      wrapper.vm.showConfirmDialog({ title: 'Test', onCancel });
      await wrapper.vm.confirmDialogState.onCancel();

      expect(onCancel).toHaveBeenCalled();
      expect(wrapper.vm.confirmDialogState.visible).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Additional computed and method coverage
  // -----------------------------------------------------------------------
  describe('displayedUsers computed', () => {
    it('returns search results when available', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.userSearchResults = [{ _key: 'user-1', loginName: 'search-result' }];
      expect(wrapper.vm.displayedUsers).toEqual([{ _key: 'user-1', loginName: 'search-result' }]);
    });

    it('returns empty array when searching with no results yet', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.isSearchingUsers = true;
      wrapper.vm.userSearchResults = null;
      expect(wrapper.vm.displayedUsers).toEqual([]);
    });

    it('returns userStats.users when no search active', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.userSearchResults = null;
      wrapper.vm.isSearchingUsers = false;
      wrapper.vm.userStats.users = [{ _key: 'user-1' }];
      expect(wrapper.vm.displayedUsers).toEqual([{ _key: 'user-1' }]);
    });
  });

  describe('getUsageLevel', () => {
    it('returns "low" for values below 50', () => {
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.vm.getUsageLevel(30)).toBe('low');
    });

    it('returns "medium" for values between 50 and 79', () => {
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.vm.getUsageLevel(65)).toBe('medium');
    });

    it('returns "high" for values 80 and above', () => {
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.vm.getUsageLevel(90)).toBe('high');
    });
  });

  describe('getUserManageUrl', () => {
    it('builds URL with user sub when available', () => {
      const wrapper = createAdminDashboardWrapper();
      const url = wrapper.vm.getUserManageUrl({ sub: 'user-456' });
      expect(url).toContain('/user-456/settings');
    });

    it('falls back to base admin URL when no sub', () => {
      const wrapper = createAdminDashboardWrapper();
      const url = wrapper.vm.getUserManageUrl({});
      expect(url).toBe(wrapper.vm.keycloakAdminUrl);
    });
  });

  describe('handleSearchResults', () => {
    it('shows info notification for empty results', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.handleSearchResults([]);
      expect(mockEventBusEmit).toHaveBeenCalledWith('notification:show', expect.objectContaining({ type: 'info' }));
    });

    it('shows an error toast (not success/info) when the search itself failed', async () => {
      // REVIEW round-2 F3: the dialog now reports its own failure via the
      // second emit argument. An error payload must not fall through the
      // empty-array branch and toast "no results" — that reads as a clean
      // search that merely found nothing.
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.activeTab = 'logs';
      mockEventBusEmit.mockClear();
      wrapper.vm.handleSearchResults([], 'VictoriaLogs unreachable');

      expect(wrapper.vm.searchResults).toEqual([]);
      const toasts = mockEventBusEmit.mock.calls.filter((c) => c[0] === 'notification:show');
      const errorToast = toasts.find(([, p]) => p.type === 'error');
      expect(errorToast).toBeTruthy();
      expect(errorToast[1].message).toContain('VictoriaLogs unreachable');
      expect(toasts.some(([, p]) => p.type === 'success' || p.type === 'info')).toBe(false);
    });

    it('stores search results and shows success notification', () => {
      const wrapper = createAdminDashboardWrapper();
      const results = [
        {
          id: 'log-1',
          message: 'test',
          level: 'INFO',
          time: '12:00',
          service: 'api'
        }
      ];
      wrapper.vm.activeTab = 'logs';
      wrapper.vm.handleSearchResults(results);

      expect(wrapper.vm.searchResults).toEqual(results);
      expect(mockEventBusEmit).toHaveBeenCalledWith('notification:show', expect.objectContaining({ type: 'success' }));
    });

    it('calls setActiveTab("logs") when not already on logs tab', () => {
      const wrapper = createAdminDashboardWrapper();
      const setActiveTabSpy = jest.spyOn(wrapper.vm, 'setActiveTab').mockImplementation(() => {});
      wrapper.vm.activeTab = 'overview';
      wrapper.vm.handleSearchResults([{ id: 'log-1', level: 'INFO' }]);

      expect(setActiveTabSpy).toHaveBeenCalledWith('logs');
      setActiveTabSpy.mockRestore();
    });
  });

  // ---------------------------------------------------------------------------
  // parseLogMessage method
  // ---------------------------------------------------------------------------
  describe('parseLogMessage', () => {
    it('returns UNKNOWN for non-string input (number)', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.parseLogMessage(123);
      expect(result).toEqual({ type: 'UNKNOWN', message: '123' });
    });

    it('returns UNKNOWN for null input', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.parseLogMessage(null);
      expect(result).toEqual({ type: 'UNKNOWN', message: 'null' });
    });

    it('extracts ERROR type from JSON-encoded log entry', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.parseLogMessage(JSON.stringify({ level: 'ERROR', message: 'something went wrong' }));
      expect(result).toEqual({
        type: 'ERROR',
        message: 'something went wrong'
      });
    });

    it('extracts INFO type from JSON-encoded log entry', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.parseLogMessage(JSON.stringify({ level: 'INFO', message: 'status update' }));
      expect(result).toEqual({ type: 'INFO', message: 'status update' });
    });

    it('returns UNKNOWN for plain string without JSON parseable shape', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.parseLogMessage('plain log message');
      expect(result).toEqual({ type: 'UNKNOWN', message: 'plain log message' });
    });

    it('extracts WARNING type from JSON-encoded log entry', () => {
      const wrapper = createAdminDashboardWrapper();
      // Feed lowercase 'warn' so the assertion exercises parsed.level.toUpperCase() — not just an already-upper value.
      const result = wrapper.vm.parseLogMessage(JSON.stringify({ level: 'warn', message: 'this is a warning' }));
      expect(result).toEqual({ type: 'WARN', message: 'this is a warning' });
    });

    it('parses JSON-encoded log entries that carry extra fields', () => {
      // The actual JSON.parse-discrimination proof is the next test (malformed JSON -> UNKNOWN).
      // This test pins the JSON input shape: { level, message } plus any extra fields are tolerated.
      const wrapper = createAdminDashboardWrapper();
      const json = JSON.stringify({
        level: 'ERROR',
        message: 'parsed',
        trace_id: 'abc123',
        span_id: 'def456'
      });
      const result = wrapper.vm.parseLogMessage(json);
      expect(result.type).toBe('ERROR');
      expect(result.message).toBe('parsed');
    });

    it('falls back to UNKNOWN on malformed JSON input', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.parseLogMessage('{not valid json');
      expect(result).toEqual({ type: 'UNKNOWN', message: '{not valid json' });
    });
  });

  // ---------------------------------------------------------------------------
  // getStatusVariant method
  // ---------------------------------------------------------------------------
  describe('getStatusVariant', () => {
    it('returns "info" for crawling status', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawlJob: { status: 'crawling' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('info');
    });

    it('returns "error" for failed crawl status', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawlJob: { status: 'failed' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('error');
    });

    it('returns "error" for killed crawl status', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawl_job: { status: 'killed' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('error');
    });

    it('returns "success" for ingested dataprep', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { dataprep: { status: 'ingested' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('success');
    });

    it('returns "info" for ingesting dataprep', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { dataprep: { status: 'ingesting' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('info');
    });

    it('returns "warning" for "ingested with warnings"', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { dataprep: { status: 'ingested with warnings' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('warning');
    });

    it('returns "error" for "ingestion error"', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { dataprep: { status: 'ingestion error' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('error');
    });

    it('returns "pending" for pending dataprep', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { dataprep: { status: 'pending' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('pending');
    });

    it('returns "info" for retracted', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { dataprep: { status: 'retracted' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('info');
    });

    it('returns "info" as default fallback', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { dataprep: { status: 'unknown status' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('info');
    });

    it('handles crawl_job as array', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawl_job: [{ status: 'crawling' }] };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('info');
    });

    it('handles empty crawl_job array', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawl_job: [], dataprep: { status: 'ingested' } };
      expect(wrapper.vm.getStatusVariant(doc)).toBe('success');
    });
  });

  // ---------------------------------------------------------------------------
  // getDisplayStatus method
  // ---------------------------------------------------------------------------
  describe('getDisplayStatus', () => {
    it('returns "Crawling" for crawling status', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawlJob: { status: 'crawling' } };
      expect(wrapper.vm.getDisplayStatus(doc)).toBe('Crawling');
    });

    it('returns "Crawl Failed" for failed status', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawlJob: { status: 'failed' } };
      expect(wrapper.vm.getDisplayStatus(doc)).toBe('Crawl Failed');
    });

    it('returns "Crawl Killed" for killed status', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawl_job: { status: 'killed' } };
      expect(wrapper.vm.getDisplayStatus(doc)).toBe('Crawl Killed');
    });

    it('returns "Crawl Scheduled" for pending crawl', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawlJob: { status: 'pending' } };
      expect(wrapper.vm.getDisplayStatus(doc)).toBe('Crawl Scheduled');
    });

    it('translates dataprep.status when no crawl job', () => {
      // Translated, not passed through: the filter on this same screen offers a
      // TRANSLATED option for each of these values, so an English badge put two
      // languages side by side. Only the LABEL is translated — the badge colour
      // comes from getStatusVariant(doc), which reads doc.dataprep.status
      // directly, so this cannot change how a status is styled.
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.vm.getDisplayStatus({ dataprep: { status: 'ingested' } })).toBe('Ingested');
      expect(wrapper.vm.getDisplayStatus({ dataprep: { status: 'Ingested' } })).toBe('Ingested');
      expect(
        wrapper.vm.getDisplayStatus({
          dataprep: { status: 'Ingested with Warnings' }
        })
      ).toBe('Ingested with Warnings');
      expect(
        wrapper.vm.getDisplayStatus({
          dataprep: { status: 'ingested with warnings' }
        })
      ).toBe('Ingested with Warnings');
    });

    it('resolves each dataprep status through the real en catalogue', () => {
      // The test above proves the badge is TRANSLATED, and this one proves the
      // translation it asks for is the right one. Those are different claims,
      // and only the first was covered: the suite-wide `$t: (key) => key` mock
      // makes `translate()` treat every key as missing and return its fallback,
      // so pointing a status at ANOTHER status's key left all of them green —
      // while a real build resolved that key to the other label and badged a
      // degraded document as a clean one. That is the visibility this MR added,
      // disappearing silently.
      //
      // So: resolve against the catalogue the app ships, the way vue-i18n does,
      // and assert the badge the user would actually see.
      const en = require('../../i18n/locales/en.js').default;
      const lookup = (key) => key.split('.').reduce((node, part) => (node == null ? undefined : node[part]), en);
      const wrapper = createAdminDashboardWrapper(
        {},
        {
          $i18n: {
            locale: 'en',
            t: (key) => {
              const found = lookup(key);
              return found === undefined ? key : found;
            }
          }
        }
      );

      // Every dataprep status getDisplayStatus maps, and the badge a user sees
      // for it once the catalogue — not the fallback — has answered.
      const expected = {
        pending: 'Pending',
        ingesting: 'Ingesting',
        ingested: 'Ingested',
        'ingested with warnings': 'Ingested with Warnings',
        retracted: 'Retracted',
        'ingestion error': 'Ingestion Error'
      };

      for (const [status, label] of Object.entries(expected)) {
        expect(wrapper.vm.getDisplayStatus({ dataprep: { status } })).toBe(label);
        // Case-insensitively too: the stored status is title-cased by dataprep
        // while the filter option is lower-case, and both reach this function.
        expect(
          wrapper.vm.getDisplayStatus({
            dataprep: { status: status.toUpperCase() }
          })
        ).toBe(label);
      }
    });

    it('interpolates the fallback and passes only the named params to t()', () => {
      // vue-i18n v10+ dropped the legacy t(key, locale, ...) locale-string
      // overloads, and in BOTH API modes a bare object second argument is
      // parsed as named params. translate() targets the ACTIVE locale
      // (currentLocale is synced from $i18n.locale by the watcher), so the
      // explicit locale argument was redundant: pass only the named dict.
      // And when the key is missing, the fallback stands in for the
      // translation and must go through the same interpolation, not render
      // literal braces.
      const calls = [];
      const wrapper = createAdminDashboardWrapper(
        {},
        {
          $i18n: {
            locale: 'en',
            t: (key, named) => {
              calls.push([key, named]);
              return key;
            }
          }
        }
      );
      expect(
        wrapper.vm.translate('admin.queryInspector.pageInfo', 'Page {current} of {total}', { current: 2, total: 5 })
      ).toBe('Page 2 of 5');
      // The template's own renders also pass through; assert OUR call's shape,
      // not the first one recorded.
      const mine = calls.find(([key]) => key === 'admin.queryInspector.pageInfo');
      expect(mine).toEqual(['admin.queryInspector.pageInfo', { current: 2, total: 5 }]);
      // No named params: the fallback renders as-is (no interpolation pass).
      expect(wrapper.vm.translate('admin.queryInspector.search', 'Search')).toBe('Search');
    });

    it('resolves and interpolates through a real vue-i18n instance and the shipped en catalogue', () => {
      // The mock above pins the call SHAPE; this one pins the SEMANTICS:
      // translate() against the vue-i18n build the app actually installs,
      // with the en.js catalogue it actually ships, must interpolate named
      // params — not render them empty (the #1130 regression). The real
      // instance + $i18n delegation come from the shared realI18nMock
      // helper (round 26, #83614 — this rig and the servingWarn pin below
      // used to be verbatim twins that drifted independently).
      const wrapper = createAdminDashboardWrapper({}, { $i18n: realI18nMock() });
      expect(
        wrapper.vm.translate('admin.queryInspector.pageInfo', 'Page {current} of {total} ({count} total)', {
          current: 2,
          total: 5,
          count: 48
        })
      ).toBe('Page 2 of 5 (48 total)');
      expect(wrapper.vm.translate('admin.queryInspector.search', 'Search')).toBe('Search');
    });

    it('interpolates the fallback on every miss path, including a throwing $i18n', () => {
      // Every branch that misses the catalogue must come back interpolated —
      // a literal `{current}` brace on screen is the regression. A throwing
      // $i18n lands in the catch branch; an empty named dict falls back to
      // the raw string, and an empty fallback falls back to the key.
      const wrapper = createAdminDashboardWrapper(
        {},
        {
          $i18n: {
            locale: 'en',
            t: () => {
              throw new Error('boom');
            }
          }
        }
      );
      expect(wrapper.vm.translate('admin.queryInspector.pageInfo', 'Page {current}', { current: 3 })).toBe('Page 3');
      expect(wrapper.vm.translate('admin.queryInspector.search', 'Search')).toBe('Search');
      expect(wrapper.vm.translate('admin.queryInspector.search', '', { n: 1 })).toBe('admin.queryInspector.search');
    });

    it('passes an unrecognised dataprep status through unchanged', () => {
      // The translation table is not a gate: a status this build has never
      // heard of must still render, because swallowing it would show "Unknown"
      // for a document that is in fact indexed.
      const wrapper = createAdminDashboardWrapper();
      expect(wrapper.vm.getDisplayStatus({ dataprep: { status: 'Quarantined' } })).toBe('Quarantined');
    });

    it('returns "Unknown" when no dataprep and no crawl job', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = {};
      expect(wrapper.vm.getDisplayStatus(doc)).toBe('Unknown');
    });

    it('handles crawl_job as array', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawl_job: [{ status: 'crawling' }] };
      expect(wrapper.vm.getDisplayStatus(doc)).toBe('Crawling');
    });

    it('handles empty crawl_job array', () => {
      const wrapper = createAdminDashboardWrapper();
      const doc = { crawl_job: [], dataprep: { status: 'processing' } };
      expect(wrapper.vm.getDisplayStatus(doc)).toBe('processing');
    });
  });

  // ---------------------------------------------------------------------------
  // getResourceLabel method
  // ---------------------------------------------------------------------------
  describe('getResourceLabel', () => {
    it('returns default label for "cpu"', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.getResourceLabel('cpu');
      expect(result).toBe('CPU Usage');
    });

    it('returns default label for "memory"', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.getResourceLabel('memory');
      expect(result).toBe('Memory Usage');
    });

    it('returns default label for "storage"', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.getResourceLabel('storage');
      expect(result).toBe('Storage Usage');
    });

    it('returns default label for "network"', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.getResourceLabel('network');
      expect(result).toBe('Network Bandwidth');
    });

    it('returns raw resourceId for unknown resource', () => {
      const wrapper = createAdminDashboardWrapper();
      const result = wrapper.vm.getResourceLabel('unknown');
      expect(result).toBe('unknown');
    });
  });

  // ---------------------------------------------------------------------------
  // viewDocumentDetails, uploadFiles, addFromLink, refreshDocuments methods
  // ---------------------------------------------------------------------------
  describe('viewDocumentDetails', () => {
    it('sets selectedFileId and showDetailsDialog to true', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.viewDocumentDetails('doc-123');
      expect(wrapper.vm.selectedFileId).toBe('doc-123');
      expect(wrapper.vm.showDetailsDialog).toBe(true);
    });
  });

  describe('uploadFiles', () => {
    it('sets showUploadDialog to true', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.uploadFiles();
      expect(wrapper.vm.showUploadDialog).toBe(true);
    });
  });

  describe('addFromLink', () => {
    it('sets showLinkDialog to true', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.addFromLink();
      expect(wrapper.vm.showLinkDialog).toBe(true);
    });
  });

  describe('refreshDocuments', () => {
    it('calls loadDocuments method', () => {
      const wrapper = createAdminDashboardWrapper();
      const loadDocumentsSpy = jest.spyOn(wrapper.vm, 'loadDocuments').mockImplementation(() => {});
      wrapper.vm.refreshDocuments();
      expect(loadDocumentsSpy).toHaveBeenCalled();
      loadDocumentsSpy.mockRestore();
    });
  });

  // -----------------------------------------------------------------------
  // loadDocuments — response ordering
  // -----------------------------------------------------------------------
  describe('loadDocuments — response ordering', () => {
    it('a slow earlier response does not overwrite the newer search result', async () => {
      const documentFileService = require('../../services/documentFileService');
      const wrapper = createAdminDashboardWrapper();

      const deferred = (value) => {
        let resolve;
        const promise = new Promise((r) => (resolve = r));
        return { promise, resolve: () => resolve(value) };
      };
      const stale = deferred({
        data: [{ id: 'stale', file_name: 'test-document.md' }],
        pagination: { totalFiles: 1, currentPage: 1 }
      });
      const fresh = deferred({ data: [], pagination: { totalFiles: 0, currentPage: 1 } });
      documentFileService.getFiles.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);

      // Two loads overlap — an earlier one (a navigation load, a refresh)
      // still in flight when a later one fires. The later one resolves
      // first; the earlier one lands after it.
      const staleLoad = wrapper.vm.loadDocuments();
      const freshLoad = wrapper.vm.loadDocuments();

      fresh.resolve();
      await freshLoad;
      expect(wrapper.vm.documents).toEqual([]);

      stale.resolve();
      await staleLoad;
      // The superseded rows must NOT come back: the table would show
      // documents the newer load says are not there.
      expect(wrapper.vm.documents).toEqual([]);
      expect(wrapper.vm.isDocumentsLoading).toBe(false);
      wrapper.unmount();
    });

    it('the loading flag belongs to the newest call while an earlier one lands', async () => {
      const documentFileService = require('../../services/documentFileService');
      const wrapper = createAdminDashboardWrapper();
      const deferred = () => {
        let resolve;
        const promise = new Promise((r) => (resolve = r));
        return { promise, resolve };
      };
      const stale = deferred();
      const fresh = deferred();
      documentFileService.getFiles.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);

      const staleLoad = wrapper.vm.loadDocuments();
      const freshLoad = wrapper.vm.loadDocuments();

      // The superseded response lands while the newest call is still in
      // flight: the spinner must stay up — it belongs to the newest call.
      stale.resolve({ data: [{ id: 'stale' }], pagination: { totalFiles: 1, currentPage: 1 } });
      await staleLoad;
      expect(wrapper.vm.isDocumentsLoading).toBe(true);

      fresh.resolve({ data: [], pagination: { totalFiles: 0, currentPage: 1 } });
      await freshLoad;
      expect(wrapper.vm.isDocumentsLoading).toBe(false);
      wrapper.unmount();
    });

    it('a superseded error neither blanks the table nor raises the load error', async () => {
      const documentFileService = require('../../services/documentFileService');
      const wrapper = createAdminDashboardWrapper();
      const notify = jest.spyOn(wrapper.vm, 'showNotification').mockImplementation(() => {});
      const stale = Promise.reject(new Error('the superseded load failed'));
      stale.catch(() => {}); // awaited below through loadDocuments(); this keeps Node quiet meanwhile
      const fresh = Promise.resolve({
        data: [{ id: 'fresh', file_name: 'test-document.md' }],
        pagination: { totalFiles: 1, currentPage: 1 }
      });
      documentFileService.getFiles.mockReturnValueOnce(stale).mockReturnValueOnce(fresh);

      const staleLoad = wrapper.vm.loadDocuments();
      const freshLoad = wrapper.vm.loadDocuments();

      await freshLoad;
      await staleLoad;
      // The newer load filled the table; the older call's failure belongs
      // to a request nobody is waiting for.
      expect(wrapper.vm.documents).toEqual([{ id: 'fresh', file_name: 'test-document.md' }]);
      expect(notify).not.toHaveBeenCalled();
      wrapper.unmount();
    });
  });

  // -----------------------------------------------------------------------
  // selectAllDocuments
  // -----------------------------------------------------------------------
  describe('selectAllDocuments', () => {
    it('selects all filtered documents when checked', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'doc-1', file_id: 'doc-1', dataprep: { status: 'ready' } },
        { _key: 'doc-2', file_id: 'doc-2', dataprep: { status: 'pending' } }
      ];
      wrapper.vm.selectAllDocuments({ target: { checked: true } });
      expect(wrapper.vm.selectedDocuments).toEqual(['doc-1', 'doc-2']);
    });

    it('clears selection when unchecked', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.selectedDocuments = ['doc-1'];
      wrapper.vm.selectAllDocuments({ target: { checked: false } });
      expect(wrapper.vm.selectedDocuments).toEqual([]);
    });
  });

  // -----------------------------------------------------------------------
  // handleDocumentPagination
  // -----------------------------------------------------------------------
  describe('handleDocumentPagination', () => {
    it('updates page and reloads documents for valid page', async () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documentPagination.total = 30;
      wrapper.vm.documentPagination.limit = 15;
      const loadSpy = jest.spyOn(wrapper.vm, 'loadDocuments').mockImplementation(() => {});

      wrapper.vm.handleDocumentPagination(2);

      expect(wrapper.vm.documentPagination.page).toBe(2);
      expect(loadSpy).toHaveBeenCalled();
      loadSpy.mockRestore();
    });

    it('rejects page <= 0', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documentPagination.page = 1;
      wrapper.vm.handleDocumentPagination(0);
      expect(wrapper.vm.documentPagination.page).toBe(1);
    });

    it('rejects page exceeding total pages', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documentPagination.total = 15;
      wrapper.vm.documentPagination.limit = 15;
      wrapper.vm.documentPagination.page = 1;
      wrapper.vm.handleDocumentPagination(3);
      expect(wrapper.vm.documentPagination.page).toBe(1);
    });
  });

  // -----------------------------------------------------------------------
  // cancelHierarchyForm
  // -----------------------------------------------------------------------
  describe('cancelHierarchyForm', () => {
    it('closes form immediately when no unsaved changes', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.hierarchyForm.visible = true;
      wrapper.vm.originalHierarchyFormState = null;

      wrapper.vm.cancelHierarchyForm();

      expect(wrapper.vm.hierarchyForm.visible).toBe(false);
    });

    it('shows confirm dialog when there are unsaved changes', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.hierarchyForm.visible = true;
      wrapper.vm.originalHierarchyFormState = JSON.stringify({ nameEN: 'old' });
      wrapper.vm.hierarchyForm.nameEN = 'changed';

      wrapper.vm.cancelHierarchyForm();

      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Regression: batch ingest/retract must send file_id (not ArangoDB _key)
  // -----------------------------------------------------------------------
  describe('handleBatchAction sends file_id (not _key) to the API', () => {
    const documentFileService = require('../../services/documentFileService');

    it('ingest: passes file_id values to documentFileService.ingestMultipleFiles', async () => {
      const wrapper = createAdminDashboardWrapper();
      // Real-world shape: ArangoDB _key + semantic file_id are different.
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'retracted' }
        },
        {
          _key: '39933120',
          file_id: '1774620171830_9589f57b',
          dataprep: { status: 'retracted' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8', '1774620171830_9589f57b'];

      await wrapper.vm.handleBatchAction('ingest');

      // Auto-confirm the dialog
      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      await wrapper.vm.confirmDialogState.onConfirm();
      // Drain microtasks + finally
      await new Promise((r) => setTimeout(r, 0));

      expect(documentFileService.ingestMultipleFiles).toHaveBeenCalledWith([
        '1774623200119_e9887fa8',
        '1774620171830_9589f57b'
      ]);
    });

    it('ingest: the aggregate toast names the already-in-flight duplicates (#1261)', async () => {
      // The backend counts a duplicate (409 already-running) as a QUEUED row
      // with `duplicate: true` — so with 2 new files and 1 duplicate the old
      // toast read "3 file(s) have been queued", telling the operator an
      // ingest started for a file whose ingest was already running.
      // REAL vue-i18n + the shipped en catalogue: the default wrapper's
      // $i18n mock has no .t, so translate() falls into its fallback path
      // and this toast rendered numbers there while the real app — whose
      // catalogue keys use the escaped-brace form vue-i18n answers as
      // literal tokens — would have shown raw '{count}'. This rig pins the
      // path the user actually sees.
      const wrapper = createAdminDashboardWrapper({}, { $i18n: realI18nMock() });
      wrapper.vm.documents = [
        { _key: 'k1', file_id: 'file-a', dataprep: { status: 'retracted' } },
        { _key: 'k2', file_id: 'file-b', dataprep: { status: 'retracted' } },
        { _key: 'k3', file_id: 'file-c', dataprep: { status: 'Ingesting' } }
      ];
      wrapper.vm.selectedDocuments = ['file-a', 'file-b', 'file-c'];
      documentFileService.ingestMultipleFiles.mockResolvedValueOnce({
        success: true,
        successCount: 3, // the backend counts the duplicate as queued
        failureCount: 0,
        results: [
          { fileId: 'file-a', success: true },
          { fileId: 'file-b', success: true },
          { fileId: 'file-c', success: true, duplicate: true, message: 'An ingest for this file is already running.' }
        ]
      });

      await wrapper.vm.handleBatchAction('ingest');
      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      const toasts = mockEventBusEmit.mock.calls.filter((c) => c[0] === 'notification:show');
      const successToast = toasts.find(([, p]) => p.type === 'success');
      expect(successToast).toBeTruthy();
      // The aggregate must distinguish the two facts — 2 newly queued, 1
      // already in flight — and no raw placeholder may survive either. Each
      // number is anchored to ITS slot: a bare contains('2')/contains('1')
      // passes on the inverted message ("1 queued; 2 in flight").
      expect(successToast[1].message).toMatch(/^2 file\(s\) queued/);
      expect(successToast[1].message).toMatch(/; 1 already in flight\.$/);
      expect(successToast[1].message).not.toMatch(/\{count\}|\{duplicates\}/);
    });

    it('ingest: a batch whose every file is already in flight is NOT a green success', async () => {
      // queued === 0: the batch did not queue anything — a green success
      // toast reading "0 file(s) queued" frames a no-op as an accomplishment.
      // The facts stay (0 queued, N in flight); the SEVERITY drops to info.
      const wrapper = createAdminDashboardWrapper({}, { $i18n: realI18nMock() });
      wrapper.vm.documents = [
        { _key: 'k1', file_id: 'file-a', dataprep: { status: 'Ingesting' } },
        { _key: 'k2', file_id: 'file-b', dataprep: { status: 'Ingesting' } }
      ];
      wrapper.vm.selectedDocuments = ['file-a', 'file-b'];
      documentFileService.ingestMultipleFiles.mockResolvedValueOnce({
        success: true,
        successCount: 2, // every selected file is a duplicate
        failureCount: 0,
        results: [
          { fileId: 'file-a', success: true, duplicate: true, message: 'An ingest for this file is already running.' },
          { fileId: 'file-b', success: true, duplicate: true, message: 'An ingest for this file is already running.' }
        ]
      });

      await wrapper.vm.handleBatchAction('ingest');
      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      const toasts = mockEventBusEmit.mock.calls.filter((c) => c[0] === 'notification:show');
      const infoToast = toasts.find(([, p]) => p.type === 'info');
      expect(infoToast).toBeTruthy();
      expect(infoToast[1].message).toMatch(/^0 file\(s\) queued/);
      expect(infoToast[1].message).toMatch(/; 2 already in flight\.$/);
      expect(toasts.find(([, p]) => p.type === 'success')).toBeUndefined();
    });

    it('retract: passes file_id values to documentFileService.retractMultipleFiles', async () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'Ingested' }
        },
        {
          _key: '39933120',
          file_id: '1774620171830_9589f57b',
          dataprep: { status: 'Ingested' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8', '1774620171830_9589f57b'];

      await wrapper.vm.handleBatchAction('retract');

      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      expect(documentFileService.retractMultipleFiles).toHaveBeenCalledWith([
        '1774623200119_e9887fa8',
        '1774620171830_9589f57b'
      ]);
    });

    // #1042 BATCH DELETE — the Delete Selected button (Document Management).
    it('delete: passes file_id values to documentFileService.deleteMultipleFiles', async () => {
      const documentFileService = require('../../services/documentFileService');
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', file_id: 'a-1', dataprep: { status: 'pending' } },
        { _key: 'b', file_id: 'b-1', dataprep: { status: 'retracted' } }
      ];
      wrapper.vm.selectedDocuments = ['a-1', 'b-1'];

      await wrapper.vm.handleBatchAction('delete');
      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      expect(documentFileService.deleteMultipleFiles).toHaveBeenCalledWith(['a-1', 'b-1']);
      // All-success default: selection clears, success toast fires.
      const ok = mockEventBusEmit.mock.calls.find((c) => c[0] === 'notification:show' && c[1].type === 'success');
      expect(ok).toBeTruthy();
      expect(ok[1].message).toMatch(/deleted/i);
      expect(wrapper.vm.selectedDocuments).toEqual([]);
    });

    it('delete: disabled with hover title when any selected file is ingested', async () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', file_id: 'a-1', dataprep: { status: 'pending' } },
        { _key: 'b', file_id: 'b-1', dataprep: { status: 'ingested' } }
      ];
      wrapper.vm.selectedDocuments = ['a-1', 'b-1'];

      expect(wrapper.vm.showDeleteButton).toBe(true);
      expect(wrapper.vm.deleteRefuseReason).toMatch(/ingested/i);
      expect(wrapper.vm.deleteRefuseReason).toMatch(/1/);

      // Pure PENDING selection — button enabled, no refuse reason.
      wrapper.vm.documents = [{ _key: 'a', file_id: 'a-1', dataprep: { status: 'pending' } }];
      wrapper.vm.selectedDocuments = ['a-1'];
      expect(wrapper.vm.deleteRefuseReason).toBeNull();
    });

    // 2026-10-10 (live: David selected pending rows to clean up, ONE row had
    // gone Ingesting, the whole batch silently refused via a tooltip-only
    // disabled button — read as "it failed"): a MIXED selection deletes the
    // clean subset and reports the skipped rows instead of refusing.
    it('delete: a mixed selection deletes only the deletable rows and keeps the blocked selected', async () => {
      const documentFileService = require('../../services/documentFileService');
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { _key: 'a', file_id: 'a-1', dataprep: { status: 'pending' } },
        { _key: 'b', file_id: 'b-1', dataprep: { status: 'pending' } },
        { _key: 'c', file_id: 'c-1', dataprep: { status: 'ingesting' } }
      ];
      wrapper.vm.selectedDocuments = ['a-1', 'b-1', 'c-1'];
      expect(wrapper.vm.deletableSelection).toEqual(['a-1', 'b-1']);
      expect(wrapper.vm.blockedSelection.map((d) => d.file_id)).toEqual(['c-1']);
      expect(wrapper.vm.deleteRefuseReason).toMatch(/1/);

      await wrapper.vm.handleBatchAction('delete');
      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      // The confirm names what will be skipped.
      expect(wrapper.vm.confirmDialogState.message).toMatch(/SKIPPED/i);
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      expect(documentFileService.deleteMultipleFiles).toHaveBeenCalledWith(['a-1', 'b-1']);
      // Blocked row STAYS selected (it was not deleted); the deleted rows
      // drop out.
      expect(wrapper.vm.selectedDocuments).toEqual(['c-1']);
      const ok = mockEventBusEmit.mock.calls.find((c) => c[0] === 'notification:show' && c[1].type === 'success');
      expect(ok).toBeTruthy();
    });

    it('delete: all-blocked still refuses outright', async () => {
      const documentFileService = require('../../services/documentFileService');
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [{ _key: 'c', file_id: 'c-1', dataprep: { status: 'ingested' } }];
      wrapper.vm.selectedDocuments = ['c-1'];
      await wrapper.vm.handleBatchAction('delete');
      expect(wrapper.vm.confirmDialogState.visible).toBe(false);
      expect(documentFileService.deleteMultipleFiles).not.toHaveBeenCalled();
      const err = mockEventBusEmit.mock.calls.find((c) => c[0] === 'notification:show' && c[1].type === 'error');
      expect(err).toBeTruthy();
    });

    it('delete: 403 BUNDLE_PROTECTED surfaces the verbatim backend message', async () => {
      const documentFileService = require('../../services/documentFileService');
      // apiClient rejects with the PARSED envelope {status, statusText,
      // data, message} — there is no `.response` on it (round 16, #80118).
      // The old mock used the axios shape and so exercised a dead branch.
      documentFileService.deleteMultipleFiles.mockRejectedValueOnce({
        status: 403,
        statusText: 'Forbidden',
        data: {
          success: false,
          code: 'BUNDLE_PROTECTED',
          error: 'Bundle zips are managed by the OKF lifecycle and cannot be deleted from document management',
          message: 'Bundle zip "x-1" is owned by the OKF repository lifecycle.'
        },
        message: 'Bundle zip "x-1" is owned by the OKF repository lifecycle.'
      });
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [{ _key: 'x', file_id: 'x-1', dataprep: { status: 'pending' } }];
      wrapper.vm.selectedDocuments = ['x-1'];

      await wrapper.vm.handleBatchAction('delete');
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      const err = mockEventBusEmit.mock.calls.find((c) => c[0] === 'notification:show' && c[1].type === 'error');
      expect(err).toBeTruthy();
      // Verbatim backend message — not the generic deleteQueuedError
      expect(err[1].message).toMatch(/OKF repository lifecycle/);
    });

    it('delete: a non-bundle envelope rejection falls back to the generic error', async () => {
      const documentFileService = require('../../services/documentFileService');
      documentFileService.deleteMultipleFiles.mockRejectedValueOnce({
        status: 500,
        statusText: 'Internal Server Error',
        data: { success: false, code: 'INTERNAL', message: 'boom' },
        message: 'boom'
      });
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [{ _key: 'y', file_id: 'y-1', dataprep: { status: 'pending' } }];
      wrapper.vm.selectedDocuments = ['y-1'];

      await wrapper.vm.handleBatchAction('delete');
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      const err = mockEventBusEmit.mock.calls.find((c) => c[0] === 'notification:show' && c[1].type === 'error');
      expect(err).toBeTruthy();
      // code !== BUNDLE_PROTECTED → the generic branch, never the raw 'boom'
      expect(err[1].message).toMatch(/error occurred during the batch deletion/i);
    });

    it('ingest all-failure: keeps failed selections, error toast, real failureCount', async () => {
      const documentFileService = require('../../services/documentFileService');
      documentFileService.ingestMultipleFiles.mockResolvedValueOnce({
        success: false,
        successCount: 0,
        failureCount: 2,
        results: [
          {
            fileId: '1774623200119_e9887fa8',
            success: false,
            error: 'File metadata not found'
          },
          {
            fileId: '1774620171830_9589f57b',
            success: false,
            error: 'File metadata not found'
          }
        ]
      });

      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'retracted' }
        },
        {
          _key: '39933120',
          file_id: '1774620171830_9589f57b',
          dataprep: { status: 'retracted' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8', '1774620171830_9589f57b'];

      await wrapper.vm.handleBatchAction('ingest');
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      expect(wrapper.vm.selectedDocuments).toEqual(['1774623200119_e9887fa8', '1774620171830_9589f57b']);
      // showNotification emits via eventBus with {message, type, duration}
      const errEvent = mockEventBusEmit.mock.calls.find((c) => c[0] === 'notification:show' && c[1].type === 'error');
      expect(errEvent).toBeTruthy();
      expect(errEvent[1].message).toMatch(/failed/i);
    });

    it('ingest partial-failure: keeps only failed selections, warning toast', async () => {
      const documentFileService = require('../../services/documentFileService');
      documentFileService.ingestMultipleFiles.mockResolvedValueOnce({
        success: true,
        successCount: 1,
        failureCount: 1,
        results: [
          { fileId: '1774623200119_e9887fa8', success: true },
          {
            fileId: '1774620171830_9589f57b',
            success: false,
            error: 'File has already been ingested'
          }
        ]
      });

      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'retracted' }
        },
        {
          _key: '39933120',
          file_id: '1774620171830_9589f57b',
          dataprep: { status: 'Ingested' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8', '1774620171830_9589f57b'];

      await wrapper.vm.handleBatchAction('ingest');
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      expect(wrapper.vm.selectedDocuments).toEqual(['1774620171830_9589f57b']);
      const warnEvent = mockEventBusEmit.mock.calls.find(
        (c) => c[0] === 'notification:show' && c[1].type === 'warning'
      );
      expect(warnEvent).toBeTruthy();
    });

    it('ingest partial-failure with duplicates: the toast counts NEWLY queued, names the in-flight ones', async () => {
      // A batch MIXING duplicates and real failures falls into the partial
      // branch, whose toast read "{successCount} of {count} ingested" with
      // successCount INCLUDING the duplicate rows (#1261's carve-out) — the
      // operator read one queued file that was never queued by this batch,
      // and the duplicate went unnamed. Same defect the all-success branch
      // fixed, in the branch that fix did not touch.
      const wrapper = createAdminDashboardWrapper({}, { $i18n: realI18nMock() });
      wrapper.vm.documents = [
        { _key: 'k1', file_id: 'file-a', dataprep: { status: 'retracted' } },
        { _key: 'k2', file_id: 'file-b', dataprep: { status: 'Ingesting' } },
        { _key: 'k3', file_id: 'file-c', dataprep: { status: 'retracted' } }
      ];
      wrapper.vm.selectedDocuments = ['file-a', 'file-b', 'file-c'];
      documentFileService.ingestMultipleFiles.mockResolvedValueOnce({
        success: true,
        successCount: 2, // the backend counts the duplicate as queued
        failureCount: 1,
        results: [
          { fileId: 'file-a', success: true },
          { fileId: 'file-b', success: true, duplicate: true, message: 'An ingest for this file is already running.' },
          { fileId: 'file-c', success: false, error: 'dataprep unreachable' }
        ]
      });

      await wrapper.vm.handleBatchAction('ingest');
      expect(wrapper.vm.confirmDialogState.visible).toBe(true);
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      const toasts = mockEventBusEmit.mock.calls.filter((c) => c[0] === 'notification:show');
      const warnToast = toasts.find(([, p]) => p.type === 'warning');
      expect(warnToast).toBeTruthy();
      // 1 newly queued of the 3 selected; the duplicate named; the real
      // failure kept for retry. Each number anchored to ITS slot.
      expect(warnToast[1].message).toMatch(/^1 of 3 file\(s\) queued for ingestion/);
      expect(warnToast[1].message).toMatch(/; 1 already in flight\. Failed: /);
      expect(warnToast[1].message).toContain('dataprep unreachable');
      expect(warnToast[1].message).not.toMatch(/\{queued\}|\{count\}|\{duplicates\}|\{detail\}/);
      expect(wrapper.vm.selectedDocuments).toEqual(['file-c']);
    });

    it('ingest all-success: clears selection, success toast', async () => {
      const documentFileService = require('../../services/documentFileService');
      documentFileService.ingestMultipleFiles.mockResolvedValueOnce({
        success: true,
        successCount: 2,
        failureCount: 0,
        results: [
          { fileId: '1774623200119_e9887fa8', success: true },
          { fileId: '1774620171830_9589f57b', success: true }
        ]
      });

      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'retracted' }
        },
        {
          _key: '39933120',
          file_id: '1774620171830_9589f57b',
          dataprep: { status: 'retracted' }
        }
      ];
      wrapper.vm.selectedDocuments = ['1774623200119_e9887fa8', '1774620171830_9589f57b'];

      await wrapper.vm.handleBatchAction('ingest');
      await wrapper.vm.confirmDialogState.onConfirm();
      await new Promise((r) => setTimeout(r, 0));

      expect(wrapper.vm.selectedDocuments).toEqual([]);
      const okEvent = mockEventBusEmit.mock.calls.find((c) => c[0] === 'notification:show' && c[1].type === 'success');
      expect(okEvent).toBeTruthy();
      expect(okEvent[1].message).toMatch(/2/);
    });
  });

  // -----------------------------------------------------------------------
  // Source-level regression: checkbox :value must be file_id, NOT _key
  // Verifies the actual template binding by string-matching the source.
  // A DOM-level test is brittle here because the AdminDashboard multi-tab
  // layout requires activeTab init + loadDocuments() to render the table.
  // -----------------------------------------------------------------------
  describe('checkbox :value binding (source-level)', () => {
    it('checkbox template binds to doc.file_id, not doc._key', () => {
      const fs = require('fs');
      const path = require('path');
      const source = fs.readFileSync(path.resolve(__dirname, '../../components/AdminDashboard.vue'), 'utf8');
      // Find the row-level checkbox v-model + value binding.
      // Asserts the file_id binding is present and the _key binding is gone.
      const checkboxLineRegex = /<input[^>]*v-model="selectedDocuments"[^>]*>/;
      const match = source.match(checkboxLineRegex);
      expect(match).toBeTruthy();
      expect(match[0]).toMatch(/:value="doc\.file_id"/);
      expect(match[0]).not.toMatch(/:value="doc\._key"/);
    });
  });

  describe('selectAllDocuments uses file_id', () => {
    it('populates selectedDocuments with file_id (not _key) on select-all', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        {
          _key: '39933124',
          file_id: '1774623200119_e9887fa8',
          dataprep: { status: 'retracted' }
        },
        {
          _key: '39933120',
          file_id: '1774620171830_9589f57b',
          dataprep: { status: 'Ingested' }
        }
      ];

      wrapper.vm.selectAllDocuments({ target: { checked: true } });

      expect(wrapper.vm.selectedDocuments).toEqual(['1774623200119_e9887fa8', '1774620171830_9589f57b']);
    });
  });

  describe('showRetractButton computed', () => {
    it('returns false when no documents are selected', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.selectedDocuments = [];
      expect(wrapper.vm.showRetractButton).toBe(false);
    });

    it('returns false when selected documents contain retracted status', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [{ file_id: 'f1', dataprep: { status: 'retracted' } }];
      wrapper.vm.selectedDocuments = ['f1'];
      expect(wrapper.vm.showRetractButton).toBe(false);
    });

    it('returns false when selected documents contain Title-Case Retracted status', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [{ file_id: 'f1', dataprep: { status: 'Retracted' } }];
      wrapper.vm.selectedDocuments = ['f1'];
      expect(wrapper.vm.showRetractButton).toBe(false);
    });

    it('returns true when selected documents are all ingested', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [{ file_id: 'f1', dataprep: { status: 'Ingested' } }];
      wrapper.vm.selectedDocuments = ['f1'];
      expect(wrapper.vm.showRetractButton).toBe(true);
    });

    it('returns false when ANY selected document is retracted', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.documents = [
        { file_id: 'f1', dataprep: { status: 'Ingested' } },
        { file_id: 'f2', dataprep: { status: 'retracted' } }
      ];
      wrapper.vm.selectedDocuments = ['f1', 'f2'];
      expect(wrapper.vm.showRetractButton).toBe(false);
    });
  });

  // okfRepoGate — Story 7.7 amendment: documents still serving the free-form
  // corpus are ALLOWED into a new OKF repository (import succeeds; the new
  // repo's own ingest is gated until they are retracted). Only empty
  // selections and documents already sourced by ANOTHER OKF repo refuse.
  // -----------------------------------------------------------------------
  describe('okfRepoGate (Story 7.7 amendment)', () => {
    // Real documents carry a numeric-ish Arango _key DISTINCT from file_id —
    // the selection holds file_id's (checkbox :value), so the gate must match
    // on file_id. The distinct _key is deliberate: it turns a regression back
    // to _key-matching red (review !622 wave 2, #78639).
    const doc = (fileId, status, okf_repo_id = null) => ({
      _key: 'arango-' + fileId,
      file_id: fileId,
      okf_repo_id,
      dataprep: { status }
    });

    async function gateWith(docs, selected) {
      const wrapper = createAdminDashboardWrapper();
      await wrapper.setData({ documents: docs, selectedDocuments: selected });
      return wrapper.vm.okfRepoGate;
    }

    it('refuses an empty selection', async () => {
      const gate = await gateWith([doc('f1', 'Pending')], []);
      expect(gate).toMatchObject({
        visible: false,
        reasonKey: 'okf.docs.gate.emptySelection',
        warnKey: null
      });
    });

    it('refuses documents already sourced by another OKF repository', async () => {
      const gate = await gateWith([doc('f1', 'Pending', 'r-other')], ['f1']);
      expect(gate).toMatchObject({
        visible: false,
        reasonKey: 'okf.docs.gate.alreadyInOkf',
        warnKey: null
      });
    });

    it('ALLOWS ingested documents — visible with servingWarn and the count', async () => {
      const gate = await gateWith(
        [doc('f1', 'Ingested'), doc('f2', 'Ingested with Warnings'), doc('f3', 'Ingesting')],
        ['f1', 'f2', 'f3']
      );
      expect(gate).toMatchObject({
        visible: true,
        reasonKey: null,
        warnKey: 'okf.docs.gate.servingWarn',
        servingCount: 3
      });
    });

    it('clean (not serving) selection → visible without a warning', async () => {
      const gate = await gateWith(
        [doc('f1', 'Pending'), doc('f2', 'Retracted'), doc('f3', 'Ingestion Error')],
        ['f1', 'f2', 'f3']
      );
      expect(gate).toMatchObject({
        visible: true,
        reasonKey: null,
        warnKey: null,
        servingCount: 0
      });
    });

    it('gate title renders the servingWarn count through a real vue-i18n instance (escaped leaf, .replace regime)', async () => {
      // ROUND 25 CORRECTION (review 83379/83383): the previous pin stubbed
      // translate with its own template + its own .replace — it mirrored
      // NEITHER real path and could not see the round-23 regression. The
      // real regime: the GATE leaf okf.docs.gate.servingWarn is stored
      // BRACE-ESCAPED in the shipped catalogue (pinned by
      // localeConsistency's DYNAMIC_COMPILED_KEYS), so the compiled path
      // renders the LITERAL text {n} and the component's .replace fills it.
      // Drive the REAL vue-i18n + REAL en.js leaf — the shared realI18nMock
      // helper, the one rig this file's real-i18n pins mount through — and
      // assert the rendered title. A named-param call would leak a literal
      // "{n}" and fail this test, as it did in the shipped regression.
      const wrapper = createAdminDashboardWrapper({}, { $i18n: realI18nMock() });
      await wrapper.setData({
        documents: [doc('f1', 'Ingested')],
        selectedDocuments: ['f1']
      });
      const title = wrapper.vm.okfGateTitle;
      expect(title).toContain('1 selected document(s) still serve');
      expect(title).not.toContain('{n}');
    });

    it('onCreateOkfRepoFromSelection maps the pick by file_id, never the Arango _key (#78640)', async () => {
      const wrapper = createAdminDashboardWrapper();
      await wrapper.setData({
        documents: [
          {
            _key: '101',
            file_id: 'f-101',
            file_name: 'a.pdf',
            dataprep: { status: 'Pending' }
          },
          {
            _key: '102',
            file_id: 'f-102',
            file_name: 'b.pdf',
            dataprep: { status: 'Pending' }
          }
        ],
        selectedDocuments: ['f-101']
      });
      // Spy on the REAL store — replacing $store would break the studio tab's
      // mounted() dispatch when the tab flip mounts it. The slim test store
      // has no okf module; register a stub so StudioDashboard's mounted()
      // fetchRepos resolves instead of throwing.
      wrapper.vm.$store.registerModule('okf', {
        namespaced: true,
        actions: { fetchRepos: () => Promise.resolve({ ok: true }) }
      });
      const commit = jest.spyOn(wrapper.vm.$store, 'commit');
      await wrapper.vm.onCreateOkfRepoFromSelection();
      expect(commit).toHaveBeenCalledWith('okf/setSelection', {
        documents: [{ file_id: 'f-101', file_name: 'a.pdf' }]
      });
    });

    it('?tab=studio cannot bypass a parked OKF flag; legitimate tabs still deep-link (#78641)', async () => {
      window.APP_CONFIG = { okfEnabled: '0' };
      try {
        const wrapper = createAdminDashboardWrapper({}, {}, { QueryInspector: true });
        await wrapper.vm.applyRouteQuery({ tab: 'studio' });
        expect(wrapper.vm.activeTab).not.toBe('studio');
        await wrapper.vm.applyRouteQuery({ tab: 'documents' });
        expect(wrapper.vm.activeTab).toBe('documents');
      } finally {
        delete window.APP_CONFIG;
      }
    });
  });

  // -----------------------------------------------------------------------
  // Story 7.7 deep link — one-shot: opens the FileDetailsDialog on click-
  // navigation, then scrubs ?file= so a REFRESH does not re-open it.
  // -----------------------------------------------------------------------
  describe('applyRouteQuery deep link (one-shot)', () => {
    it('opens the dialog and scrubs ?file= from the URL', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.$router = { replace: jest.fn().mockResolvedValue(undefined) };
      wrapper.vm.applyRouteQuery({ tab: 'documents', file: 'f-9', keep: 'x' });
      expect(wrapper.vm.showDetailsDialog).toBe(true);
      expect(wrapper.vm.selectedFileId).toBe('f-9');
      expect(wrapper.vm.$router.replace).toHaveBeenCalledWith({
        query: { tab: 'documents', keep: 'x' }
      });
    });

    it('tolerates a missing router (unit contexts) without crashing', () => {
      const wrapper = createAdminDashboardWrapper();
      wrapper.vm.applyRouteQuery({ tab: 'documents', file: 'f-9' });
      expect(wrapper.vm.showDetailsDialog).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Stat tile trends
// ---------------------------------------------------------------------------
// All four tiles used to hardcode their trend — "↑ 0.01%", "↑ 0.2%",
// "↓ 12%", "↑ 15%" — so every operator read the same constant whatever the
// data said. They now render `trends.*` from the /admin/system-health
// payload, and disappear entirely when the backend could not compute one.
describe('stat tile trends come from the payload, not from the template', () => {
  const trendFor = (trends, key, higherIsBetter) => {
    const wrapper = createAdminDashboardWrapper();
    wrapper.vm.trends = trends;
    return wrapper.vm.trend(key, higherIsBetter);
  };

  it('returns null when the trend was not computed — no fabricated number', () => {
    expect(trendFor({ uptime: null }, 'uptime', true)).toBeNull();
  });

  it('a rising metric reads as an upward arrow', () => {
    const t = trendFor({ uptime: 2.5 }, 'uptime', true);
    expect(t.arrow).toBe('↑');
    expect(t.value).toBe('2.50%');
  });

  it('a falling metric reads as a downward arrow', () => {
    expect(trendFor({ responseTime: -12 }, 'responseTime', false).arrow).toBe('↓');
  });

  it('a flat metric is neither up nor down', () => {
    const t = trendFor({ uptime: 0 }, 'uptime', true);
    expect(t.arrow).toBe('→');
    expect(t.className).toBe('trend-up');
  });

  it('colours by whether the direction is good news', () => {
    // Uptime up and MAU up: good news.
    expect(trendFor({ uptime: 1 }, 'uptime', true).className).toBe('trend-up');
    expect(trendFor({ activeUsers: 15 }, 'activeUsers', true).className).toBe('trend-up');
    // Error rate up and response time up: bad news.
    expect(trendFor({ errorRate: 1 }, 'errorRate', false).className).toBe('trend-down');
    expect(trendFor({ responseTime: 12 }, 'responseTime', false).className).toBe('trend-down');
  });

  it('colours a falling error rate and response time as good news', () => {
    expect(trendFor({ errorRate: -1 }, 'errorRate', false).className).toBe('trend-up');
    expect(trendFor({ responseTime: -12 }, 'responseTime', false).className).toBe('trend-up');
  });

  it('strips the sign from the displayed value — the arrow carries it', () => {
    expect(trendFor({ errorRate: -3.456 }, 'errorRate', false).value).toBe('3.46%');
  });

  it('treats a non-numeric payload value as not computed', () => {
    expect(trendFor({ uptime: 'n/a' }, 'uptime', true)).toBeNull();
  });
});

// ─── OKF hand-off relay + deep links (coverage: the must-increase rule) ────
// ─── OKF hand-off relay + deep links (coverage: the must-increase rule) ────
describe('AdminDashboard — crawl→OKF relay and route deep links', () => {
  // StudioDashboard's mounted() needs the okf store module; these tests only
  // exercise the dashboard's own tab switch + event relay, so stub it out.
  const STUBS = { OkfStudioTab: true };

  it('a ?tab=documents&file=<id> deep link opens the details dialog and scrubs the URL once', async () => {
    const replace = jest.fn(() => Promise.resolve());
    const wrapper = createAdminDashboardWrapper({}, { $router: { replace } }, STUBS);
    await wrapper.vm.$nextTick();
    wrapper.vm.applyRouteQuery({ tab: 'documents', file: 'f-42' });
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.activeTab).toBe('documents');
    expect(wrapper.vm.showDetailsDialog).toBe(true);
    expect(wrapper.vm.selectedFileId).toBe('f-42');
    // One-shot: the file param leaves the query so a refresh does not reopen
    expect(replace).toHaveBeenCalledWith({ query: { tab: 'documents' } });
    wrapper.unmount();
  });

  it('?tab=studio cannot reopen a flag-parked OKF pane (#78641)', async () => {
    const prevConfig = window.APP_CONFIG;
    window.APP_CONFIG = { okfEnabled: '0' }; // flag parked — the pane must stay closed
    let wrapper;
    try {
      wrapper = createAdminDashboardWrapper({}, {}, STUBS);
      await wrapper.vm.$nextTick();
      const before = wrapper.vm.activeTab;
      wrapper.vm.applyRouteQuery({ tab: 'studio' });
      expect(wrapper.vm.activeTab).toBe(before); // adminTabs has no studio → ignored
      expect(wrapper.vm.showDetailsDialog).toBe(false);
      // falsy q is a full no-op
      wrapper.vm.applyRouteQuery(null);
      expect(wrapper.vm.activeTab).toBe(before);
    } finally {
      wrapper.unmount();
      window.APP_CONFIG = prevConfig;
    }
  });

  it('relayCreateFromCrawl switches to studio and re-dispatches flagged so it never re-catches itself', async () => {
    const wrapper = createAdminDashboardWrapper({}, {}, STUBS);
    await wrapper.vm.$nextTick();
    const dispatch = jest.spyOn(window, 'dispatchEvent').mockImplementation(() => true);
    await wrapper.vm.relayCreateFromCrawl({
      __wantsStudio: true, // explicit hand-off intent (round 17, #80354)
      detail: { repo_id: 'r1', file_id: 'f1' }
    });
    expect(wrapper.vm.activeTab).toBe('studio');
    // Round 18 (#80478): the dispatch is DEFERRED until OkfStudioTab emits
    // studio-ready (the async chunk may still be loading on first
    // activation — a single $nextTick fired with zero listeners). The stub
    // never emits, so drain the queue the way the real component's
    // 'studio-ready' handler would.
    wrapper.vm.flushPendingStudioEvents();
    const relayed = dispatch.mock.calls[0][0];
    expect(relayed.type).toBe('okf:create-from-crawl');
    expect(relayed.__okfRelayed).toBe(true);
    expect(relayed.detail).toEqual({ repo_id: 'r1', file_id: 'f1' });
    // its own relay is ignored outright
    dispatch.mockClear();
    await wrapper.vm.relayCreateFromCrawl({ __okfRelayed: true, detail: {} });
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockRestore();
    wrapper.unmount();
  });

  it('the relay IGNORES the legacy unmarked seed event — no tab teleport on a plain crawl (round 17, #80354)', async () => {
    const wrapper = createAdminDashboardWrapper({}, {}, STUBS);
    await wrapper.vm.$nextTick();
    wrapper.vm.activeTab = 'documents';
    const dispatch = jest.spyOn(window, 'dispatchEvent').mockImplementation(() => true);
    // AddFromLinkDialog's seeding event carries detail but NO marker: it
    // exists to pre-fill an ALREADY-OPEN wizard, not to switch tabs.
    await wrapper.vm.relayCreateFromCrawl({ detail: { file_id: 'f9', url: 'https://x' } });
    expect(wrapper.vm.activeTab).toBe('documents'); // stayed put
    expect(dispatch).not.toHaveBeenCalled(); // nothing re-dispatched
    dispatch.mockRestore();
    wrapper.unmount();
  });
});

// ---------------------------------------------------------------------------
// Round 18 — Studio hand-off handshake (#80478), honest delete counts
// (#80486), mount-time theme persistence (#80483)
// ---------------------------------------------------------------------------
describe('round 18 — studio hand-off + selection + theme', () => {
  const STUBS = { OkfStudioTab: true, OkfModelConfigPanel: true, QueryInspector: true };

  afterEach(() => {
    window.APP_CONFIG = { okfEnabled: '0' };
  });

  // #80478: OkfStudioTab is a defineAsyncComponent — on the FIRST activation
  // the chunk is not cached and one $nextTick resolves before it mounts, so
  // the hand-off events fired with zero listeners. Dispatches must QUEUE
  // until the component emits studio-ready, then drain.
  it('hand-off dispatches queue while the async Studio chunk has not mounted, then drain', async () => {
    window.APP_CONFIG = { okfEnabled: '1' };
    const wrapper = createAdminDashboardWrapper({}, {}, STUBS);
    await wrapper.vm.$nextTick();
    const dispatch = jest.spyOn(window, 'dispatchEvent').mockImplementation(() => true);
    await wrapper.vm.relayCreateFromCrawl({ __wantsStudio: true, detail: { file_id: 'f1' } });
    expect(wrapper.vm.activeTab).toBe('studio');
    // The stubbed OkfStudioTab never emits studio-ready → still queued.
    expect(dispatch).not.toHaveBeenCalled();
    expect(wrapper.vm.pendingStudioEvents).toHaveLength(1);
    // The component mounts and signals readiness → the queue drains.
    wrapper.vm.flushPendingStudioEvents();
    expect(dispatch).toHaveBeenCalledTimes(1);
    const evt = dispatch.mock.calls[0][0];
    expect(evt.type).toBe('okf:create-from-crawl');
    expect(evt.__okfRelayed).toBe(true);
    expect(wrapper.vm.pendingStudioEvents).toHaveLength(0);
    dispatch.mockRestore();
    wrapper.unmount();
  });

  it('a dispatch with the Studio tab already mounted fires immediately (no queue)', async () => {
    window.APP_CONFIG = { okfEnabled: '1' };
    // A TEMPLATE stub (not `true`) so the ref binding materialises once the
    // v-if pane renders — $refs itself is not assignable from outside.
    const wrapper = createAdminDashboardWrapper(
      {},
      {},
      { ...STUBS, OkfStudioTab: { template: '<div class="studio-stub" />' } }
    );
    await wrapper.vm.$nextTick();
    wrapper.vm.activeTab = 'studio';
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.$refs.okfStudioTab).toBeTruthy(); // mounted = listeners live
    const fired = [];
    wrapper.vm.dispatchWhenStudioReady(() => fired.push(1));
    expect(fired).toHaveLength(1);
    expect(wrapper.vm.pendingStudioEvents).toHaveLength(0);
    wrapper.unmount();
  });

  // #80486: blockedSelection only sees LOADED rows — a blocked row hidden by
  // the active filter (or a stale id) must not be promised deletable.
  it('deletableSelection counts only ids present in the loaded documents list', async () => {
    const wrapper = createAdminDashboardWrapper({}, {}, STUBS);
    await wrapper.vm.$nextTick();
    wrapper.vm.documents = [
      { file_id: 'ok', file_name: 'a.md', dataprep: { status: 'parsed' } },
      // serving → blocked (present in the list)
      { file_id: 'blocked', file_name: 'b.md', dataprep: { status: 'ingested' } },
      // blocked but NOT in the loaded list (hidden by the search filter)
      { file_id: 'hidden-blocked', file_name: 'c.md', dataprep: { status: 'ingested' } }
    ];
    wrapper.vm.selectedDocuments = ['ok', 'blocked', 'hidden-blocked', 'stale-id'];
    // Hide c.md from the loaded list (the filter case): remove it.
    wrapper.vm.documents = wrapper.vm.documents.filter((d) => d.file_id !== 'hidden-blocked');
    expect(wrapper.vm.blockedSelection.map((d) => d.file_id)).toEqual(['blocked']);
    expect(wrapper.vm.deletableSelection).toEqual(['ok']);
    wrapper.unmount();
  });

  // #80483: localStorage 'theme' has exactly one writer — applyTheme. The old
  // same-theme early return (the echo guard) also skipped the MOUNT-time
  // call, so a boot with the DOM indicator set but storage empty never
  // persisted and the NEXT boot reverted to light.
  it('mount persists the DOM-indicated theme to localStorage', async () => {
    window.APP_CONFIG = { okfEnabled: '0' };
    localStorage.clear();
    document.documentElement.setAttribute('data-theme', 'dark');
    const wrapper = createAdminDashboardWrapper({}, {}, STUBS);
    await wrapper.vm.$nextTick();
    expect(localStorage.getItem('theme')).toBe('dark');
    document.documentElement.removeAttribute('data-theme');
    wrapper.unmount();
  });

  it('the echo of an applied theme is dropped (no setTheme recursion)', async () => {
    window.APP_CONFIG = { okfEnabled: '0' };
    localStorage.clear();
    const wrapper = createAdminDashboardWrapper({}, {}, STUBS);
    await wrapper.vm.$nextTick();
    const before = localStorage.getItem('theme');
    const setItem = jest.spyOn(Storage.prototype, 'setItem');
    // themeManager.setTheme re-dispatches 'themeChange' with the theme it
    // just applied — the echo must be dropped, not re-applied.
    window.dispatchEvent(new CustomEvent('themeChange', { detail: { theme: before } }));
    await wrapper.vm.$nextTick();
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
    wrapper.unmount();
  });
});

// -----------------------------------------------------------------------
// #1318 — a FAILED translation load must never reach the backend as
// `translations: []`: the update path treats [] as clear-all, so the
// next save would silently wipe every existing translation.
// -----------------------------------------------------------------------
describe('translation load-failure gate', () => {
  it('saveHierarchyItem refuses to save an edit whose translations failed to load', async () => {
    const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
    wrapper.vm.translationsLoadFailed = true;

    await wrapper.vm.saveHierarchyItem();

    expect(treeMock.updateService).not.toHaveBeenCalled();
    const emissions = mockEventBusEmit.mock.calls.filter((c) => c[0] === 'notification:show');
    const errorToast = emissions.find(([, p]) => p.type === 'error');
    expect(errorToast).toBeTruthy();
    expect(errorToast[1].message).toBe('Translations not loaded — reload before saving.');
  });

  it('the gate applies to both edit modes', async () => {
    const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
    wrapper.vm.hierarchyForm.mode = 'editCategory';
    wrapper.vm.translationsLoadFailed = true;

    await wrapper.vm.saveHierarchyItem();

    expect(treeMock.updateCategory).not.toHaveBeenCalled();
  });

  it('a create is never gated (nothing exists to wipe)', async () => {
    const { wrapper, treeMock } = mountEditingService([{ lang: 'fr', text: 'Nom' }]);
    treeMock.createService.mockClear();
    wrapper.vm.hierarchyForm.mode = 'createService';
    wrapper.vm.hierarchyForm.parentId = 'cat-1';
    wrapper.vm.translationsLoadFailed = true;

    await wrapper.vm.saveHierarchyItem();

    expect(treeMock.createService).toHaveBeenCalledWith('cat-1', {
      nameEN: 'Tax Filing',
      translations: [{ lang: 'fr', text: 'Nom' }]
    });
  });

  it('showEditForm sets the flag when the load rejects and clears it on success', async () => {
    const treeMock = require('../../services/serviceTreeService');
    const wrapper = createAdminDashboardWrapper();

    treeMock.getServiceTranslations.mockRejectedValueOnce(new Error('load blip'));
    await wrapper.vm.showEditForm({ _key: 'svc-1', nameEN: 'Tax Filing' }, { _key: 'cat-1', nameEN: 'Taxes' });
    expect(wrapper.vm.translationsLoadFailed).toBe(true);

    treeMock.getServiceTranslations.mockResolvedValueOnce([{ lang: 'fr', text: 'Déclaration' }]);
    await wrapper.vm.showEditForm({ _key: 'svc-1', nameEN: 'Tax Filing' }, { _key: 'cat-1', nameEN: 'Taxes' });
    expect(wrapper.vm.translationsLoadFailed).toBe(false);

    wrapper.unmount();
  });

  it('the Save button is disabled while the failed-load flag holds', async () => {
    const { wrapper } = mountEditingService([]);
    wrapper.vm.activeTab = 'hierarchy';
    wrapper.vm.translationsLoadFailed = true;
    await wrapper.vm.$nextTick();

    const saveButton = wrapper.findAll('button').find((b) => b.text().trim() === 'Save');
    expect(saveButton).toBeTruthy();
    expect(saveButton.attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('a failed edit does not disable Save on a create form opened afterwards', async () => {
    const treeMock = require('../../services/serviceTreeService');
    treeMock.createCategory.mockClear();
    const wrapper = createAdminDashboardWrapper();
    treeMock.getServiceTranslations.mockRejectedValueOnce(new Error('blip'));

    await wrapper.vm.showEditForm({ _key: 'svc-1', nameEN: 'X' }, { _key: 'cat-1', nameEN: 'C' });
    expect(wrapper.vm.translationsLoadFailed).toBe(true);

    wrapper.vm.showAddCategoryForm();
    expect(wrapper.vm.translationsLoadFailed).toBe(false);

    await wrapper.vm.saveHierarchyItem();
    expect(treeMock.createCategory).toHaveBeenCalled();
    wrapper.unmount();
  });

  it('a superseded slow fetch neither populates nor blocks the newer edit', async () => {
    const treeMock = require('../../services/serviceTreeService');
    const wrapper = createAdminDashboardWrapper();

    let rejectA;
    treeMock.getCategoryTranslations.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          rejectA = reject;
        })
    );
    const editA = wrapper.vm.showEditForm({ _key: 'cat-a', nameEN: 'A' });

    treeMock.getCategoryTranslations.mockResolvedValueOnce([{ lang: 'fr', text: 'B-nom' }]);
    await wrapper.vm.showEditForm({ _key: 'cat-b', nameEN: 'B' });

    // B answered: its rows are in, nothing is blocked.
    expect(wrapper.vm.hierarchyForm._key).toBe('cat-b');
    expect(wrapper.vm.hierarchyForm.translations).toEqual([{ lang: 'fr', text: 'B-nom' }]);
    expect(wrapper.vm.translationsLoadFailed).toBe(false);
    expect(wrapper.vm.isTranslationsLoading).toBe(false);

    // A's fetch fails late: it must not block or repopulate B's form.
    rejectA(new Error('late blip'));
    await editA;
    expect(wrapper.vm.translationsLoadFailed).toBe(false);
    expect(wrapper.vm.hierarchyForm.translations).toEqual([{ lang: 'fr', text: 'B-nom' }]);
    wrapper.unmount();
  });

  it('an in-flight edit fetch cannot leak into a create form opened meanwhile', async () => {
    const treeMock = require('../../services/serviceTreeService');
    treeMock.createCategory.mockClear();
    const wrapper = createAdminDashboardWrapper();

    let rejectA;
    treeMock.getCategoryTranslations.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          rejectA = reject;
        })
    );
    const editA = wrapper.vm.showEditForm({ _key: 'cat-a', nameEN: 'A' });

    // Admin gives up on the edit and opens a create form while A is in flight.
    wrapper.vm.showAddCategoryForm();
    expect(wrapper.vm.hierarchyForm.mode).toBe('createCategory');
    expect(wrapper.vm.translationsLoadFailed).toBe(false);

    rejectA(new Error('late blip'));
    await editA;

    // A's failure belongs to the dead edit generation: the create form
    // stays savable and its rows are untouched.
    expect(wrapper.vm.translationsLoadFailed).toBe(false);
    expect(wrapper.vm.hierarchyForm.translations).toEqual([{ lang: '', text: '' }]);
    await wrapper.vm.saveHierarchyItem();
    expect(treeMock.createCategory).toHaveBeenCalled();
    wrapper.unmount();
  });

  it('closing the form invalidates the in-flight fetch (no late flag on nothing)', async () => {
    const treeMock = require('../../services/serviceTreeService');
    const wrapper = createAdminDashboardWrapper();

    let rejectA;
    treeMock.getCategoryTranslations.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          rejectA = reject;
        })
    );
    const editA = wrapper.vm.showEditForm({ _key: 'cat-a', nameEN: 'A' });

    wrapper.vm.closeHierarchyForm();
    rejectA(new Error('late blip'));
    await editA;

    expect(wrapper.vm.translationsLoadFailed).toBe(false);
    wrapper.unmount();
  });

  it('a failed-load form still warns about typed edits on Cancel (dirty snapshot set on failure)', async () => {
    const treeMock = require('../../services/serviceTreeService');
    const wrapper = createAdminDashboardWrapper();
    treeMock.getServiceTranslations.mockRejectedValueOnce(new Error('blip'));

    await wrapper.vm.showEditForm({ _key: 'svc-1', nameEN: 'X' }, { _key: 'cat-1', nameEN: 'C' });
    expect(wrapper.vm.translationsLoadFailed).toBe(true);

    wrapper.vm.hierarchyForm.nameEN = 'Edited while unsavable';
    expect(wrapper.vm.isFormDirty).toBe(true);
    wrapper.unmount();
  });

  it('a superseded slow fetch that succeeds late does not repopulate the newer edit', async () => {
    const treeMock = require('../../services/serviceTreeService');
    const wrapper = createAdminDashboardWrapper();

    let resolveA;
    treeMock.getCategoryTranslations.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveA = resolve;
        })
    );
    const editA = wrapper.vm.showEditForm({ _key: 'cat-a', nameEN: 'A' });

    treeMock.getCategoryTranslations.mockResolvedValueOnce([{ lang: 'fr', text: 'B-nom' }]);
    await wrapper.vm.showEditForm({ _key: 'cat-b', nameEN: 'B' });

    resolveA([{ lang: 'fr', text: 'A-nom' }]);
    await editA;
    // A's late rows must not land in B's already-answered form.
    expect(wrapper.vm.hierarchyForm.translations).toEqual([{ lang: 'fr', text: 'B-nom' }]);
    expect(wrapper.vm.hierarchyForm._key).toBe('cat-b');
    wrapper.unmount();
  });

  // -----------------------------------------------------------------------
  // #1400 — a FAILED translation load must not leave an editable dead-end:
  // while the failure holds, the translation inputs and row buttons are
  // disabled, a persistent inline notice explains why, and a Retry action
  // re-invokes the load.
  // -----------------------------------------------------------------------
  describe('translation load-failure dead-end UI', () => {
    // Stubs that render the disabled state the real primitives support.
    const editableStubs = {
      DsSelect: {
        template: '<select :disabled="disabled"><slot /></select>',
        props: ['modelValue', 'placeholder', 'disabled']
      }
    };

    async function mountFailedEdit() {
      const treeMock = require('../../services/serviceTreeService');
      // Deterministic queue: mockClear (beforeEach) does not drain
      // once-implementations, so reset and re-arm the base before queueing.
      treeMock.getServiceTranslations.mockReset();
      treeMock.getServiceTranslations.mockResolvedValue([]);
      treeMock.getServiceTranslations.mockRejectedValueOnce(new Error('load blip'));
      const wrapper = createAdminDashboardWrapper({}, {}, editableStubs);
      await wrapper.vm.showEditForm({ _key: 'svc-1', nameEN: 'Tax Filing' }, { _key: 'cat-1', nameEN: 'Taxes' });
      expect(wrapper.vm.translationsLoadFailed).toBe(true);
      wrapper.vm.activeTab = 'hierarchy';
      await wrapper.vm.$nextTick();
      return { wrapper, treeMock };
    }

    it('a failed load disables the translation inputs and the add/remove row buttons', async () => {
      const { wrapper } = await mountFailedEdit();

      const selects = wrapper.findAll('.translation-lang-select');
      expect(selects.length).toBeGreaterThan(0);
      for (const select of selects) {
        expect(select.attributes('disabled')).toBeDefined();
      }
      for (const input of wrapper.findAll('.translation-text-input')) {
        expect(input.attributes('disabled')).toBeDefined();
      }
      for (const removeBtn of wrapper.findAll('.translation-delete-btn')) {
        expect(removeBtn.attributes('disabled')).toBeDefined();
      }
      const addBtn = wrapper.findAll('button').find((b) => b.text().trim() === '+ Add Translation');
      expect(addBtn).toBeTruthy();
      expect(addBtn.attributes('disabled')).toBeDefined();
      wrapper.unmount();
    });

    it('an editable form without a failure keeps the rows enabled and shows no notice', async () => {
      const wrapper = createAdminDashboardWrapper({}, {}, editableStubs);
      wrapper.vm.hierarchyForm = {
        visible: true,
        mode: 'editService',
        title: 'Edit Service',
        _key: 'svc-1',
        nameEN: 'Tax Filing',
        translations: [{ lang: 'fr', text: 'Déclaration' }],
        parentId: null
      };
      wrapper.vm.activeTab = 'hierarchy';
      await wrapper.vm.$nextTick();

      for (const select of wrapper.findAll('.translation-lang-select')) {
        expect(select.attributes('disabled')).toBeUndefined();
      }
      for (const input of wrapper.findAll('.translation-text-input')) {
        expect(input.attributes('disabled')).toBeUndefined();
      }
      const addBtn = wrapper.findAll('button').find((b) => b.text().trim() === '+ Add Translation');
      expect(addBtn.attributes('disabled')).toBeUndefined();
      expect(wrapper.find('[data-test-id="hierarchy-translations-load-failed"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('a failed load shows a persistent inline notice with a Retry action', async () => {
      const { wrapper } = await mountFailedEdit();

      const notice = wrapper.find('[data-test-id="hierarchy-translations-load-failed"]');
      expect(notice.exists()).toBe(true);
      expect(notice.text()).toContain('Translations could not be loaded');
      const retryBtn = wrapper.find('[data-test-id="hierarchy-translations-retry"]');
      expect(retryBtn).toBeTruthy();
      wrapper.unmount();
    });

    it('Retry re-invokes the translation load and re-enables the form on success', async () => {
      const { wrapper, treeMock } = await mountFailedEdit();
      treeMock.getServiceTranslations.mockClear();
      treeMock.getServiceTranslations.mockResolvedValueOnce([{ lang: 'fr', text: 'Déclaration' }]);

      const retryBtn = wrapper.find('[data-test-id="hierarchy-translations-retry"]');
      await retryBtn.trigger('click');
      await flushPromises();

      expect(treeMock.getServiceTranslations).toHaveBeenCalledWith('svc-1');
      expect(wrapper.vm.hierarchyForm.translations).toEqual([{ lang: 'fr', text: 'Déclaration' }]);
      expect(wrapper.find('[data-test-id="hierarchy-translations-load-failed"]').exists()).toBe(false);
      for (const select of wrapper.findAll('.translation-lang-select')) {
        expect(select.attributes('disabled')).toBeUndefined();
      }
      wrapper.unmount();
    });

    it('an empty successful retry resets the rows to exactly one placeholder', async () => {
      const { wrapper, treeMock } = await mountFailedEdit();
      // The failed load already pushed one placeholder row; a successful
      // fetch with no non-EN translations must not append a second one.
      treeMock.getServiceTranslations.mockClear();
      treeMock.getServiceTranslations.mockResolvedValueOnce([]);

      const retryBtn = wrapper.find('[data-test-id="hierarchy-translations-retry"]');
      await retryBtn.trigger('click');
      await flushPromises();

      expect(wrapper.vm.hierarchyForm.translations).toEqual([{ lang: '', text: '' }]);
      wrapper.unmount();
    });

    it('a failed retry keeps the form disabled and the notice up', async () => {
      const { wrapper, treeMock } = await mountFailedEdit();
      treeMock.getServiceTranslations.mockClear();
      treeMock.getServiceTranslations.mockRejectedValueOnce(new Error('still down'));

      const retryBtn = wrapper.find('[data-test-id="hierarchy-translations-retry"]');
      await retryBtn.trigger('click');
      await flushPromises();

      expect(wrapper.find('[data-test-id="hierarchy-translations-load-failed"]').exists()).toBe(true);
      for (const select of wrapper.findAll('.translation-lang-select')) {
        expect(select.attributes('disabled')).toBeDefined();
      }
      wrapper.unmount();
    });
  });
});

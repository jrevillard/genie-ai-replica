// The usage trend chart's self-fetch path (externalData=false): the chart asks
// the analytics service for the query series itself.
//
// The service is the REAL one and only the HTTP adapter is mocked, so the test
// fails when the chart calls a method the service does not expose instead of
// being papered over by a service mock that answers anything.
import { shallowMount, flushPromises } from '@vue/test-utils';
import UsageTrendChart from '@/components/charts/UsageTrendChart.vue';

const mockRead = jest.fn();

jest.mock('@/adapters/http', () => ({
  read: (...args) => mockRead(...args),
  create: jest.fn(),
  replace: jest.fn(),
  amend: jest.fn(),
  remove: jest.fn(),
  urlFor: (path) => '/api' + path
}));

// d3 is ESM and outside the transform allow-list; this spec exercises the
// fetch path, not the drawing, so the two chain calls the component makes are
// stubbed.
jest.mock('d3', () => ({
  select: () => ({ selectAll: () => ({ remove: () => {} }) }),
  selectAll: () => ({ remove: () => {} })
}));

jest.mock('@/composables/useChartTheme', () => ({
  useChartTheme: () => ({
    theme: 'light',
    isDarkMode: false,
    getResolvedTheme: () => ({
      isDarkMode: false,
      textColor: '#111',
      backgroundColor: '#fff',
      borderColor: '#333',
      gridColor: '#ccc',
      accentColor: '#1f6feb',
      mutedColor: '#888',
      brandColor: '#1f6feb',
      statusColors: {},
      chartColors: ['#1f6feb', '#22c55e', '#f59e0b']
    })
  })
}));

const mountChart = (props = {}) =>
  shallowMount(UsageTrendChart, {
    propsData: {
      externalData: false,
      period: 'weekly',
      selectedDate: '2026-05-19',
      ...props
    },
    global: {
      mocks: {
        $t: (key) => key,
        $i18n: { locale: 'en' }
      }
    }
  });

describe('UsageTrendChart self-fetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reads the query series through the analytics service for the selected period', async () => {
    mockRead.mockResolvedValue({
      data: [{ timestamp: '2026-05-19T00:00:00.000Z', value: 3, userCount: 1 }]
    });

    const wrapper = mountChart();
    await flushPromises();

    expect(mockRead).toHaveBeenCalledWith('analytics/timeseries/queries', {
      params: {
        interval: 'daily',
        startDate: '2026-05-13',
        endDate: '2026-05-19',
        locale: 'en'
      }
    });
    expect(wrapper.vm.error).toBeNull();
    expect(wrapper.vm.chartData).toHaveLength(1);
  });
});

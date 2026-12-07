// Unit test of the Open-Meteo weather-provider adapter with axios mocked: the
// adapter's contract is "build the point URL, return the payload body".
const mockGet = jest.fn();
jest.mock('axios', () => ({ get: mockGet }));

describe('adapters/open-meteo weather-provider', () => {
  let Provider;

  beforeEach(() => {
    jest.resetModules();
    mockGet.mockReset();
    Provider = require('../../src/adapters/open-meteo/weather-provider');
  });

  it('requests the point with the current and daily fields and returns the body', async () => {
    const body = { current: { temperature_2m: 20 }, daily: { time: ['2026-12-07'] } };
    mockGet.mockResolvedValue({ data: body });

    await expect(Provider.fetchForecast(13.7942, -89.2244)).resolves.toBe(body);

    const [url, options] = mockGet.mock.calls[0];
    expect(url).toBe(
      'https://api.open-meteo.com/v1/forecast?latitude=13.7942&longitude=-89.2244' +
        '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m' +
        '&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto&forecast_days=4'
    );
    expect(options).toEqual({ timeout: 4000 });
  });

  it('propagates an upstream failure to the caller', async () => {
    mockGet.mockRejectedValue(new Error('ETIMEDOUT'));
    await expect(Provider.fetchForecast(1, 2)).rejects.toThrow('ETIMEDOUT');
  });

  it('returns undefined when the response carries no body', async () => {
    mockGet.mockResolvedValue({ status: 204 });
    await expect(Provider.fetchForecast(1, 2)).resolves.toBeUndefined();
  });
});

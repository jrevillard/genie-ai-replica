// The weather capability: current conditions and a short forecast for a point.
//
// @typedef {Object} WeatherProvider
// @property {(latitude: number, longitude: number) => Promise<Object>} fetchForecast
//   Resolves the upstream payload (current + daily fields for the point).
//   Rejects on any upstream failure; the caller classifies the outage.
//
// Implemented by the open-meteo connector; injected by its caller (today the
// weather service's constructor, later the host composition root).
const PORT_MEMBERS = Object.freeze(['fetchForecast']);

module.exports = { PORT_MEMBERS };

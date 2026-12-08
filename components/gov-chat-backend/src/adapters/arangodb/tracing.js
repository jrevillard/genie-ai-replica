const { SpanStatusCode, trace } = require('@opentelemetry/api');

// The tracer comes from the GLOBAL provider the host registered (src/host/tracing.js
// initializes the SDK): the adapter never imports the host. With no provider
// (tests, observability off) the API returns a no-op tracer, which is exactly
// the previous behaviour.
const TRACER_NAME = 'genie-backend';

function traceQuery(queryFn, { collection, operation }) {
  const tracer = trace.getTracer(TRACER_NAME);
  const span = tracer.startSpan(`db.${operation} ${collection}`);
  span.setAttribute('db.system', 'arangodb');
  span.setAttribute('db.name', process.env.ARANGO_DB || 'genie_db');
  span.setAttribute('db.collection', collection);
  span.setAttribute('db.operation', operation);

  return queryFn()
    .then((result) => {
      span.end();
      return result;
    })
    .catch((err) => {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      span.recordException(err);
      span.end();
      throw err;
    });
}

module.exports = { traceQuery };

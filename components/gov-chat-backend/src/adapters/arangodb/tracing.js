const { SpanStatusCode } = require('@opentelemetry/api');

// The tracer is injected by the caller; the lazy default reaches the SDK's
// facade through its historical path (the same module the host initialized).
let injectedTracer = null;

function setTracer(tracer) {
  injectedTracer = tracer;
}

function resolveTracer() {
  if (injectedTracer) return injectedTracer;
  const { getTracer } = require('../../../tracing');
  return getTracer();
}

function traceQuery(queryFn, { collection, operation }) {
  const tracer = resolveTracer();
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

module.exports = { traceQuery, setTracer };

import 'dart:async';

import 'package:http/http.dart' as http;

/// Bounds time-to-response-HEADERS on every send through the client chain.
///
/// The generated openapi client carries no timeout of its own, so before
/// this wrapper a slow or unresponsive backend hung the app's loading
/// spinner indefinitely (#380). The bound applies ONLY to the wait for the
/// response headers: once headers arrive, [send] resolves and the body
/// stream is never cut — an SSE chat response that streams for minutes is
/// safe under a 30-second header bound.
///
/// Caveat (inherent to Dart's `Future.timeout`, accepted here as
/// `okf_translation_service.dart` documents for its own bound): the timed-out
/// request is NOT cancelled — an unresponsive backend that accepts TCP leaves
/// one abandoned in-flight connection per timed-out call until the transport
/// gives up, and a response that lands just after the timer fired is dropped.
/// The wrapper fixes the user-visible hang, not the socket accounting.
///
/// The 30s default caps EVERY rider’s header wait on a transport — a root
/// that carries a caller needing longer passes its own [timeout]. Residual
/// (inherent to headers-only): once headers arrive, a body that stalls still
/// hangs the caller unless it carries its own whole-operation bound — the
/// generated client’s riders do via call-site bounds where needed.
///
/// What the caller observes: raw sends (the chat SSE path) see [TimeoutException]
/// verbatim; the generated openapi client catches any exception and re-wraps it
/// as an ApiException (HTTP 400 code, with this as the inner error) — callers of
/// the generated APIs see ApiException, not TimeoutException.
class TimeoutClient extends http.BaseClient {
  final http.Client _inner;
  final Duration _timeout;

  TimeoutClient({
    required http.Client inner,
    Duration timeout = const Duration(seconds: 30),
  }) : _inner = inner,
       _timeout = timeout;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      _inner.send(request).timeout(_timeout);

  @override
  void close() => _inner.close();
}

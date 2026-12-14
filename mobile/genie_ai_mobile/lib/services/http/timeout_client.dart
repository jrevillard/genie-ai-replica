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
/// A timeout surfaces as [TimeoutException] from send(); the generated
/// client propagates it to the caller's existing error handling.
class TimeoutClient extends http.BaseClient {
  final http.Client _inner;
  final Duration timeout;

  TimeoutClient({
    required http.Client inner,
    this.timeout = const Duration(seconds: 30),
  }) : _inner = inner;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      _inner.send(request).timeout(timeout);

  @override
  void close() => _inner.close();
}

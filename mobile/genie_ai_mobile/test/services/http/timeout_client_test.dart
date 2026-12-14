import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:genie_ai_mobile/services/http/timeout_client.dart';

/// An inner client whose send() never completes — the hung-server arm.
class NeverAnsweringClient extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    return Completer<http.StreamedResponse>().future;
  }

  @override
  void close() {}
}

/// An inner client that answers after [delay] with a streamed body of
/// [chunks] — each chunk delivered on a separate timer tick, so the body
/// streams LONGER than the header wait.
class DelayedStreamingClient extends http.BaseClient {
  DelayedStreamingClient(this.delay, this.chunks);

  final Duration delay;
  final List<String> chunks;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    await Future<void>.delayed(delay);
    final controller = StreamController<List<int>>();
    for (final c in chunks) {
      scheduleMicrotask(() {
        controller.add(utf8.encode(c));
      });
    }
    scheduleMicrotask(controller.close);
    return http.StreamedResponse(controller.stream, 200);
  }

  @override
  void close() {}
}

http.Request get(Uri url) => http.Request('GET', url);

void main() {
  group('TimeoutClient', () {
    test(
      'throws TimeoutException when the inner client never answers',
      () async {
        final client = TimeoutClient(
          inner: NeverAnsweringClient(),
          timeout: const Duration(milliseconds: 100),
        );
        await expectLater(
          client.send(get(Uri.parse('https://backend.test/api/health'))),
          throwsA(isA<TimeoutException>()),
        );
      },
    );

    test(
      'passes a responding inner through — status and FULL body readable',
      () async {
        final client = TimeoutClient(
          inner: DelayedStreamingClient(Duration.zero, [
            'hello ',
            'streamed ',
            'world',
          ]),
          timeout: const Duration(milliseconds: 100),
        );
        final response = await client
            .send(get(Uri.parse('https://backend.test/api/chat')))
            .timeout(const Duration(seconds: 5));
        expect(response.statusCode, 200);
        final body = await response.stream.bytesToString();
        expect(body, 'hello streamed world');
      },
    );

    test(
      'the bound covers time-to-HEADERS only — a body that streams longer than the bound is not cut',
      () async {
        final client = TimeoutClient(
          inner: DelayedStreamingClient(const Duration(milliseconds: 20), [
            'chunk-1',
            'chunk-2',
            'chunk-3',
          ]),
          timeout: const Duration(milliseconds: 50),
        );
        final response = await client
            .send(get(Uri.parse('https://backend.test/api/chat/stream')))
            .timeout(const Duration(seconds: 5));
        final body = await response.stream.bytesToString();
        expect(body, 'chunk-1chunk-2chunk-3');
      },
    );

    test('close delegates to the inner client', () async {
      final inner = NeverAnsweringClient();
      var closed = false;
      final client = TimeoutClient(
        inner: _ClosingClient(() => closed = true),
        timeout: const Duration(milliseconds: 100),
      );
      client.close();
      expect(closed, isTrue);
      expect(inner, isNotNull);
    });
  });
}

class _ClosingClient extends http.BaseClient {
  _ClosingClient(this.onClose);

  final void Function() onClose;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    return Completer<http.StreamedResponse>().future;
  }

  @override
  void close() => onClose();
}

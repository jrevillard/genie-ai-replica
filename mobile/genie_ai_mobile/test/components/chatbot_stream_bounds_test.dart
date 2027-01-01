import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown/flutter_markdown.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chatbot_component.dart';
import 'package:genie_ai_mobile/utils/theme_manager.dart';
import 'package:http/http.dart' as http;

import '../helpers/chatbot_harness.dart';

// The turn stream's bounds and terminal surfaces: the stream is bounded in
// BOTH phases (opening and silence between frames), a timed-out send aborts
// the underlying request, and a server error frame leaves an ERRORED turn
// instead of a successful "No response".

Uint8List _frames(List<Map<String, dynamic>> frames) => Uint8List.fromList(
  utf8.encode(frames.map((f) => 'data: ${jsonEncode(f)}\n\n').join()),
);

/// Answers the turn-stream route with an OPEN stream the test drives, and
/// keeps the request that opened it (the abort trigger it carried).
class _StreamMockClient extends QuickHelpTreeMockClient {
  _StreamMockClient(super.tree, this.controller);

  final StreamController<Uint8List> controller;
  http.BaseRequest? lastStreamRequest;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      lastStreamRequest = request;
      return http.StreamedResponse(
        controller.stream,
        200,
        headers: {'content-type': 'text/event-stream'},
      );
    }
    return super.send(request);
  }
}

/// The stream send that never answers: the opener's bound must fail it,
/// and the abort trigger it passed must fire.
class _HangingStreamMockClient extends QuickHelpTreeMockClient {
  _HangingStreamMockClient(super.tree);

  Future<void>? abortTrigger;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    if (request.url.path.endsWith('/api/queries/stream')) {
      abortTrigger = (request as http.Abortable).abortTrigger;
      return Completer<http.StreamedResponse>().future;
    }
    return super.send(request);
  }
}

void main() {
  final tree = quickHelpTreeFixture();

  late Uint8List config;
  setUpAll(() async {
    config = await chatbotConfigBytesWithButtons(const [
      {
        'id': 'births-card-id',
        'title': {'en': 'Births Card'},
        'category': '2',
        'serviceLabels': ['Births'],
      },
    ]);
  });

  setUp(resetChatbotTestState);
  tearDown(resetChatbotTestState);

  /// Mounts the chatbot and sends one scoped question over the streaming
  /// path, leaving the turn open.
  Future<void> mountAndSend(
    WidgetTester tester,
    http.BaseClient client, {
    GlobalKey<ChatBotComponentState>? chatKey,
  }) async {
    usePhoneSurface(tester);
    mockChatbotConfigAsset(tester, config);
    await pumpChatBot(
      tester,
      client,
      chatKey: chatKey,
      httpClient: client,
      streamBaseUrl: 'http://mock',
    );
    await tester.tap(find.text('Births Card'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).first, 'permit question');
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();
  }

  testWidgets('a silent turn stream times out and leaves the thinking state', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final client = _StreamMockClient(tree, controller);

    await mountAndSend(tester, client);
    expect(find.byKey(const ValueKey('streaming-indicator')), findsOneWidget);

    await tester.pump(const Duration(seconds: 301));
    await tester.pump();

    expect(
      find.text('The assistant is not responding — the request timed out.'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('streaming-indicator')), findsNothing);
    await controller.close();
  });

  testWidgets('a frame inside the budget re-arms the silence watch', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final client = _StreamMockClient(tree, controller);

    await mountAndSend(tester, client);
    await tester.pump(const Duration(seconds: 200));

    controller.add(
      _frames([
        {'type': 'chunk', 'content': 'partial'},
      ]),
    );
    await tester.pump();
    await tester.pump(const Duration(seconds: 200));

    expect(
      find.text('The assistant is not responding — the request timed out.'),
      findsNothing,
    );

    await tester.pump(const Duration(seconds: 101));
    await tester.pump();

    expect(
      find.text('The assistant is not responding — the request timed out.'),
      findsOneWidget,
    );
    await controller.close();
  });

  testWidgets('a timed-out turn-stream send aborts its request', (
    tester,
  ) async {
    final client = _HangingStreamMockClient(tree);

    await mountAndSend(tester, client);
    expect(client.abortTrigger, isNotNull);

    bool aborted = false;
    unawaited(client.abortTrigger!.then((_) => aborted = true));

    await tester.pump(const Duration(seconds: 301));
    await tester.pump();

    expect(aborted, isTrue);
    // The failed turn reads as errored, not as a normal answer.
    final body = tester.widget<MarkdownBody>(find.byType(MarkdownBody).last);
    expect(body.styleSheet?.p?.color, ThemeManager().tokens.danger);
  });

  testWidgets('leaving the chat aborts the opening request', (tester) async {
    final client = _HangingStreamMockClient(tree);

    await mountAndSend(tester, client);
    bool aborted = false;
    unawaited(client.abortTrigger!.then((_) => aborted = true));

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();

    expect(aborted, isTrue);
    // Drain the opener's own timeout so no timer outlives the test.
    await tester.pump(const Duration(seconds: 301));
  });

  testWidgets('a chat reset abandons the opener silently', (tester) async {
    final client = _HangingStreamMockClient(tree);
    final chatKey = GlobalKey<ChatBotComponentState>();

    await mountAndSend(tester, client, chatKey: chatKey);
    bool aborted = false;
    unawaited(client.abortTrigger!.then((_) => aborted = true));

    // Discard the chat while the opener is still pending.
    await tester.tap(find.byIcon(Icons.add_circle_outline));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Discard & New'));
    await tester.pump();

    expect(aborted, isTrue);
    // Let the opener's own timeout fire: the abandoned request must not
    // report a turn failure in the fresh chat.
    await tester.pump(const Duration(seconds: 301));
    await tester.pump();

    // No failed answer was added to the fresh chat.
    expect(
      chatKey.currentState!.messages.where(
        (message) =>
            message['role'] == 'assistant' && message['isError'] == true,
      ),
      isEmpty,
    );
  });

  testWidgets('a done frame finalizes the turn and aborts the request', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final client = _StreamMockClient(tree, controller);

    await mountAndSend(tester, client);
    bool aborted = false;
    unawaited(
      (client.lastStreamRequest! as http.Abortable).abortTrigger!.then(
        (_) => aborted = true,
      ),
    );
    controller.add(
      _frames([
        {'type': 'done', 'queryId': 'q-done'},
      ]),
    );
    await tester.pump();

    expect(aborted, isTrue);
    // A frame after done (a proxy flushing a late error) cannot flip the
    // completed turn: the per-event terminal ignores it.
    controller.add(
      _frames([
        {'type': 'error', 'message': 'Late failure', 'code': 'AGENT_ERROR'},
      ]),
    );
    await tester.pump();

    await tester.pump(const Duration(seconds: 301));
    await tester.pump();

    expect(
      find.text('The assistant is not responding — the request timed out.'),
      findsNothing,
    );
    expect(find.text('Late failure'), findsNothing);
    // `done` is terminal: the turn is finalized, not left spinning.
    expect(find.byKey(const ValueKey('streaming-indicator')), findsNothing);
    await controller.close();
  });

  testWidgets(
    'a server error frame ends the turn errored with the server prose',
    (tester) async {
      final controller = StreamController<Uint8List>();
      final client = _StreamMockClient(tree, controller);

      await mountAndSend(tester, client);
      bool aborted = false;
      unawaited(
        (client.lastStreamRequest! as http.Abortable).abortTrigger!.then(
          (_) => aborted = true,
        ),
      );
      controller.add(
        _frames([
          {
            'type': 'error',
            'message': 'Agent run failed',
            'code': 'AGENT_ERROR',
          },
        ]),
      );
      await tester.pump();

      expect(aborted, isTrue);
      expect(find.text('Agent run failed'), findsOneWidget);
      expect(find.text('No response received.'), findsNothing);
      await controller.close();
    },
  );

  testWidgets('a server error frame without prose shows the generic caption', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final client = _StreamMockClient(tree, controller);

    await mountAndSend(tester, client);
    controller.add(
      _frames([
        {'type': 'error', 'message': '', 'code': 'AGENT_ERROR'},
      ]),
    );
    await tester.pump();

    expect(find.text('Error processing your request.'), findsOneWidget);
    expect(find.text('No response received.'), findsNothing);
    await controller.close();
  });

  testWidgets('a server error frame keeps the partial answer', (tester) async {
    final controller = StreamController<Uint8List>();
    final client = _StreamMockClient(tree, controller);

    await mountAndSend(tester, client);
    controller.add(
      _frames([
        {'type': 'chunk', 'content': 'Partial answer'},
        {'type': 'error', 'message': 'Agent run failed', 'code': 'AGENT_ERROR'},
      ]),
    );
    await tester.pump();

    expect(find.text('Partial answer'), findsOneWidget);
    await controller.close();
  });

  testWidgets('a buffered error frame at the stream flush is not a success', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final client = _StreamMockClient(tree, controller);

    await mountAndSend(tester, client);
    // No trailing blank line: the frame stays in the parser's buffer until
    // the stream ends, so it surfaces through the end-of-stream flush.
    controller.add(
      Uint8List.fromList(
        utf8.encode(
          'data: ${jsonEncode({'type': 'error', 'message': 'Late failure'})}',
        ),
      ),
    );
    await tester.pump();
    await controller.close();
    await tester.pump();

    expect(find.text('Late failure'), findsOneWidget);
    expect(find.text('No response received.'), findsNothing);
  });
}

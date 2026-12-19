import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chatbot_component.dart';
import 'package:http/http.dart' as http;

import '../helpers/chatbot_harness.dart';

// #2857: a truncated agent answer persists with the backend's
// `answer_interrupted` honesty marker and must never read as a normal
// final bubble on mobile. Both arms that receive the marker stamp the
// existing errored render — the live finalize (the metadata frame rides
// the stream) and the conversation load (the persisted metadata verbatim).
// Mark-only posture: the web arm (!1565) reuses a retry card mobile never
// built, so the marker shows the interrupted state without a retry
// affordance; the caption deliberately carries no "try again".
void main() {
  final tree = quickHelpTreeFixture();

  late Uint8List config;
  setUpAll(() async {
    config = await chatbotConfigBytesWithButtons(const [
      {
        'title': {'en': 'Births Card'},
        'category': '2',
        'serviceLabels': ['Births'],
      },
    ]);
  });

  setUp(resetChatbotTestState);
  tearDown(resetChatbotTestState);

  const interruptedCaption =
      'This response was interrupted and may be incomplete.';
  const partialAnswer = 'The partial answer the stream delivered.';

  testWidgets('a restored truncated answer renders the interrupted state', (
    tester,
  ) async {
    final mock = ChatbotMockClient(
      tree,
      conversationMessages: const [
        {'role': 'user', 'content': 'permit question'},
        {
          'role': 'assistant',
          'content': partialAnswer,
          'metadata': {'answer_interrupted': true, 'confidence_score': 0.5},
        },
      ],
    );
    final chatKey = GlobalKey<ChatBotComponentState>();
    mockChatbotConfigAsset(tester, config);
    await pumpChatBot(tester, mock, chatKey: chatKey);

    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    // The partial answer stays readable, and the interrupted caption with
    // the errored icon names it — never a silent normal final bubble.
    expect(find.text(partialAnswer), findsOneWidget);
    expect(find.text(interruptedCaption), findsOneWidget);
    expect(find.byIcon(Icons.error_outline), findsOneWidget);
  });

  testWidgets('a restored complete answer keeps the normal render', (
    tester,
  ) async {
    final mock = ChatbotMockClient(
      tree,
      conversationMessages: const [
        {'role': 'user', 'content': 'permit question'},
        {
          'role': 'assistant',
          'content': 'A complete answer.',
          'metadata': {'confidence_score': 0.9},
        },
      ],
    );
    final chatKey = GlobalKey<ChatBotComponentState>();
    mockChatbotConfigAsset(tester, config);
    await pumpChatBot(tester, mock, chatKey: chatKey);

    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    // The marker is the only interrupted input: without it the answer is
    // a normal bubble — no errored caption, no error icon.
    expect(find.text('A complete answer.'), findsOneWidget);
    expect(find.text(interruptedCaption), findsNothing);
    expect(find.byIcon(Icons.error_outline), findsNothing);
  });

  Uint8List frames(List<Map<String, dynamic>> list) => Uint8List.fromList(
    utf8.encode(list.map((f) => 'data: ${jsonEncode(f)}\n\n').join()),
  );

  testWidgets(
    'a live turn that ends interrupted renders the interrupted state',
    (tester) async {
      final controller = StreamController<Uint8List>();
      final mock = _StreamMockClient(tree, controller);
      final chatKey = GlobalKey<ChatBotComponentState>();
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        httpClient: mock,
        streamBaseUrl: 'http://mock',
      );
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, 'permit question');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pump();

      // The truncated turn's frames: answer text, the metadata frame that
      // honestly carries the marker, then the done frame that settles the
      // turn as COMPLETE (the marker, not an error frame, says truncated).
      controller.add(
        frames([
          {'type': 'chunk', 'content': partialAnswer},
          {
            'type': 'metadata',
            'source_documents': <dynamic>[],
            'confidence_score': 0.5,
            'is_grounded': true,
            'answer_interrupted': true,
          },
          {'type': 'done', 'queryId': 'q-1'},
        ]),
      );
      await controller.close();
      await tester.pumpAndSettle();

      expect(find.text(partialAnswer), findsOneWidget);
      expect(find.text(interruptedCaption), findsOneWidget);
      expect(find.byIcon(Icons.error_outline), findsOneWidget);
    },
  );

  testWidgets('a live turn that ends normally keeps the normal render', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final mock = _StreamMockClient(tree, controller);
    final chatKey = GlobalKey<ChatBotComponentState>();
    usePhoneSurface(tester);
    mockChatbotConfigAsset(tester, config);
    await pumpChatBot(
      tester,
      mock,
      chatKey: chatKey,
      httpClient: mock,
      streamBaseUrl: 'http://mock',
    );
    await tester.tap(find.text('Births Card'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).first, 'permit question');
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();

    controller.add(
      frames([
        {'type': 'chunk', 'content': 'A complete answer.'},
        {
          'type': 'metadata',
          'source_documents': <dynamic>[],
          'confidence_score': 0.9,
          'is_grounded': true,
        },
        {'type': 'done', 'queryId': 'q-1'},
      ]),
    );
    await controller.close();
    await tester.pumpAndSettle();

    expect(find.text('A complete answer.'), findsOneWidget);
    expect(find.text(interruptedCaption), findsNothing);
    expect(find.byIcon(Icons.error_outline), findsNothing);
  });
}

/// Answers the turn-stream route with an open stream the test drives —
/// the chatbot_stream_bounds_test's mock shape, kept local to this file's
/// two live scenarios.
class _StreamMockClient extends QuickHelpTreeMockClient {
  _StreamMockClient(super.tree, this.controller);

  final StreamController<Uint8List> controller;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return http.StreamedResponse(
        controller.stream,
        200,
        headers: {'content-type': 'text/event-stream'},
      );
    }
    return super.send(request);
  }
}

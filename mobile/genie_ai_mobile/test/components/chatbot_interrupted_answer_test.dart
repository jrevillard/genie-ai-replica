import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chatbot_component.dart';
import 'package:http/http.dart' as http;
import 'package:openapi/api.dart';

import '../helpers/chatbot_harness.dart';

// #2857: a truncated agent answer persists with the backend's
// `answer_interrupted` honesty marker and must never read as a normal
// final bubble on mobile. Both arms that receive the marker stamp the
// existing errored render — the live finalize (the metadata frame rides
// the stream) and the conversation load (the persisted metadata verbatim).
// Mark-plus-retry posture (#2961): the marker shows the interrupted state,
// and the answer-level Retry affordance rides it — its own behavior lives
// in chatbot_answer_retry_test.dart; this file stays on the marker's
// stamping itself.
const interruptedCaption =
    'This response was interrupted and may be incomplete.';
const partialAnswer = 'The partial answer the stream delivered.';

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

  /// Mounts the chatbot and sends one scoped question over the streaming
  /// path, leaving the turn open with no frames played — the live
  /// scenarios' shared preamble; each test keeps only its frames and its
  /// assertions. The controller is created by the test (the mock takes it
  /// in its constructor), never here.
  Future<GlobalKey<ChatBotComponentState>> startLiveTurn(
    WidgetTester tester,
    http.BaseClient mock,
  ) async {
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
    return chatKey;
  }

  testWidgets(
    'a live turn that ends interrupted renders the interrupted state',
    (tester) async {
      final controller = StreamController<Uint8List>();
      await startLiveTurn(tester, _StreamMockClient(tree, controller));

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
    await startLiveTurn(tester, _StreamMockClient(tree, controller));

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

  testWidgets('a saved conversation keeps the truncated answer it carried', (
    tester,
  ) async {
    // The save loop refuses errored turns (the web's isStorableTurn twin:
    // saving one used to reload as a normal answer). An INTERRUPTED turn
    // is the exception since #2857: it carries the marker, the restore
    // derives the interrupted state from it, and on a mobile-created
    // conversation this loop is the answer's ONLY persistence path — the
    // query that carried it named no conversation yet. Skipping it loses
    // the partial answer and the question restores alone.
    final controller = StreamController<Uint8List>();
    final mock = _SaveCaptureMockClient(tree, controller);
    final chatKey = await startLiveTurn(tester, mock);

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
        {'type': 'done', 'queryId': 'q-save-1'},
      ]),
    );
    await controller.close();
    await tester.pumpAndSettle();

    await chatKey.currentState!.saveConversation();
    await tester.pump();

    final assistantPosts = mock.savedMessages
        .where((m) => m['sender'] == 'assistant')
        .toList();
    expect(assistantPosts, hasLength(1));
    expect(assistantPosts.single['content'], partialAnswer);
    final metadata = assistantPosts.single['metadata'] as Map<String, dynamic>;
    expect(metadata['answer_interrupted'], isTrue);
    // The interrupted pair still saves with its question: the
    // non-interrupted failure marking never applies to it.
    final userPosts = mock.savedMessages
        .where((m) => m['sender'] == 'user')
        .toList();
    expect(userPosts, hasLength(1));
    expect(userPosts.single['content'], 'permit question');
  });

  testWidgets(
    'a non-streaming interrupted answer renders the interrupted state',
    (tester) async {
      // The non-streaming response keeps the backend's metadata map
      // verbatim — the third arm the marker reaches, beside the streamed
      // finalize and the restored record. The shared stamp must fire here
      // too: the fallback's answer carries the same honesty the stream's
      // does.
      final mock = _NonStreamingMockClient(tree);
      final chatKey = GlobalKey<ChatBotComponentState>();
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        queriesApi: QueriesApi(ApiClient()..client = mock),
      );
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, 'permit question');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pumpAndSettle();

      expect(find.text(partialAnswer), findsOneWidget);
      expect(find.text(interruptedCaption), findsOneWidget);
      expect(find.byIcon(Icons.error_outline), findsOneWidget);
    },
  );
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

/// The save-path capture mock: the turn-stream route answers open (the
/// [_StreamMockClient] base), the conversation create POST answers 201,
/// and every message POST is captured in arrival order for the test's
/// assertions.
class _SaveCaptureMockClient extends _StreamMockClient {
  _SaveCaptureMockClient(super.tree, super.controller);

  final List<Map<String, dynamic>> savedMessages = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'POST' && request.url.path.contains('/messages')) {
      savedMessages.add(
        jsonDecode((request as http.Request).body) as Map<String, dynamic>,
      );
      return httpResponseJson(<String, dynamic>{'_id': 'm-saved'}, 201);
    }
    if (request.method == 'POST' &&
        request.url.path.contains('/api/chat/conversations')) {
      return httpResponseJson(<String, dynamic>{'_key': 'conv-new'}, 201);
    }
    return super.send(request);
  }
}

/// The non-streaming queries mock: the POST /api/queries route answers a
/// complete JSON response whose metadata carries the truncated-stream
/// marker — the fallback lane's shape.
class _NonStreamingMockClient extends QuickHelpTreeMockClient {
  _NonStreamingMockClient(super.tree);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries')) {
      return httpResponseJson(<String, dynamic>{
        'queryId': 'q-ns-1',
        'response': partialAnswer,
        'metadata': <String, dynamic>{
          'sources': <dynamic>[],
          'confidence_score': 0.5,
          'is_grounded': true,
          'answer_interrupted': true,
        },
      }, 201);
    }
    return super.send(request);
  }
}

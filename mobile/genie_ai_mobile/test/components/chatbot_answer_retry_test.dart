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

// #2961: the web's answer-level Retry affordance (!1565, #2830) has its
// mobile twin. A failed or interrupted bot answer offers a re-ask that
// re-sends the turn's user question through the existing send path —
// the failed pair (question + answer) is REPLACED, not stacked under a
// second attempt. A quick-help card's failed turn re-asks the hidden
// prompt on the wire while the new bubble shows the visible text again
// (the 2-prompt split the send path already carries).

/// Answers the turn-stream route with the test's queued open streams,
/// in arrival order, capturing every stream request's body — the
/// wire a re-ask assertion reads the re-sent question off.
class _RetryStreamMockClient extends QuickHelpTreeMockClient {
  _RetryStreamMockClient(super.tree, this.controllers);

  final List<StreamController<Uint8List>> controllers;
  final List<String> streamBodies = [];
  final List<String> messageBodies = [];
  int conversationPosts = 0;

  /// How many conversation-create POSTs arrived.
  int createdConversations = 0;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      streamBodies.add((request as http.Request).body);
      final controller = controllers.removeAt(0);
      return http.StreamedResponse(
        controller.stream,
        200,
        headers: {'content-type': 'text/event-stream'},
      );
    }
    // The messages route first: its path also contains the conversations
    // prefix.
    if (request.method == 'POST' && request.url.path.contains('/messages')) {
      messageBodies.add((request as http.Request).body);
      return httpResponseJson(<String, dynamic>{'_id': 'm-saved'}, 201);
    }
    if (request.method == 'POST' &&
        request.url.path.contains('/api/chat/conversations')) {
      conversationPosts++;
      createdConversations++;
      return httpResponseJson(<String, dynamic>{
        '_key': 'conv-new',
        '_id': 'conversations/conv-new',
      }, 201);
    }
    return super.send(request);
  }
}

/// The language-refusal mock: the turn-stream route answers the
/// backend's 400 refusal body, which the send path maps to a
/// LanguageRefusal and an errored answer carrying the unsupported-
/// language caption.
class _LanguageRefusalStreamMockClient extends QuickHelpTreeMockClient {
  _LanguageRefusalStreamMockClient(super.tree);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return httpResponseJson(<String, dynamic>{
        'error': 'UNSUPPORTED_LANGUAGE',
        'message': 'Unsupported target language',
      }, 400);
    }
    return super.send(request);
  }
}

/// The restore-and-retry mock: the harness's own restore mock (the
/// saved-conversation GET shape lands ONCE there) plus the turn-stream
/// capture and the message POST the retry's re-ask rides.
/// [conversationTags] arms the restored-scope resolution — a tag naming
/// a card whose declared label has left the tree marks the scope broken
/// at restore (the scope-refusal scenario's input); [conversationMessages]
/// carries the interrupted pair the transcript restores.
class _RestoredRetryMockClient extends ChatbotMockClient {
  _RestoredRetryMockClient(
    super.tree, {
    required this.controllers,
    super.conversationTags,
    super.conversationMessages,
  });

  final List<StreamController<Uint8List>> controllers;
  final List<String> streamBodies = [];
  final List<String> messageBodies = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      streamBodies.add((request as http.Request).body);
      final controller = controllers.removeAt(0);
      return http.StreamedResponse(
        controller.stream,
        200,
        headers: {'content-type': 'text/event-stream'},
      );
    }
    if (request.method == 'POST' && request.url.path.contains('/messages')) {
      messageBodies.add((request as http.Request).body);
      return httpResponseJson(<String, dynamic>{'_id': 'm-saved'}, 201);
    }
    return super.send(request);
  }
}

/// The restore mock whose hierarchy fetch is held until [treeGate]
/// completes — the pending-tree window the restore ordering pins.
class _HeldTreeRestoreMockClient extends _RestoredRetryMockClient {
  _HeldTreeRestoreMockClient(
    super.tree, {
    required super.controllers,
    super.conversationTags,
    super.conversationMessages,
    required this.treeGate,
  });

  final Completer<void> treeGate;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.contains('/api/service-categories/categories')) {
      await treeGate.future;
    }
    return super.send(request);
  }
}

/// Captures the saved-half deletes a retry chains: the restored mock's
/// conversation plus the DELETE route, answering [failFirstDelete]
/// requests with a 500 (a half whose delete fails must not stop the
/// other).
class _RestoredDeletingMockClient extends _RestoredRetryMockClient {
  _RestoredDeletingMockClient(
    super.tree, {
    required super.controllers,
    super.conversationTags,
    super.conversationMessages,
    this.failFirstDelete = 0,
    this.holdFirstDelete,
    this.decisionFrames,
  });

  final int failFirstDelete;

  /// Holds the FIRST delete open until completed: a parallel delete chain
  /// would issue the second one while it waits, a sequential one cannot.
  final Completer<void>? holdFirstDelete;
  final List<Map<String, dynamic>>? decisionFrames;
  final List<String> deletedPaths = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'POST' &&
        decisionFrames != null &&
        RegExp(
          r'^/api/queries/[^/]+/agent-pause/[^/]+/decision$',
        ).hasMatch(request.url.path)) {
      return http.StreamedResponse(
        http.ByteStream.fromBytes(
          Uint8List.fromList(
            utf8.encode(
              decisionFrames!.map((f) => 'data: ${jsonEncode(f)}\n\n').join(),
            ),
          ),
        ),
        200,
        headers: {'content-type': 'text/event-stream'},
      );
    }
    if (request.method == 'DELETE' && request.url.path.contains('/messages/')) {
      deletedPaths.add(request.url.path);
      if (deletedPaths.length == 1 && holdFirstDelete != null) {
        await holdFirstDelete!.future;
      }
      if (deletedPaths.length <= failFirstDelete) {
        return httpResponseJson(<String, dynamic>{'message': 'boom'}, 500);
      }
      return httpResponseJson(<String, dynamic>{'deleted': true}, 200);
    }
    return super.send(request);
  }
}

/// The non-streaming send mock: answers POST /api/queries with a configurable
/// status/body and captures DELETE + message POST calls.
class _RestoredNonStreamingFailingMockClient extends ChatbotMockClient {
  _RestoredNonStreamingFailingMockClient(
    super.tree, {
    super.conversationMessages,
    this.status = 500,
    this.body = const <String, dynamic>{'message': 'boom'},
  });

  final int status;
  final Map<String, dynamic> body;
  final List<String> messageBodies = [];
  final List<String> deletedPaths = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'POST' && request.url.path.endsWith('/api/queries')) {
      return httpResponseJson(body, status);
    }
    if (request.method == 'DELETE' && request.url.path.contains('/messages/')) {
      deletedPaths.add(request.url.path);
      return httpResponseJson(<String, dynamic>{'deleted': true}, 200);
    }
    if (request.method == 'POST' && request.url.path.contains('/messages')) {
      messageBodies.add((request as http.Request).body);
      return httpResponseJson(<String, dynamic>{'_id': 'm-saved'}, 201);
    }
    return super.send(request);
  }
}

class _RetryDeletingMockClient extends _RetryStreamMockClient {
  _RetryDeletingMockClient(super.tree, super.controllers);

  final List<String> deletedPaths = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'DELETE' && request.url.path.contains('/messages/')) {
      deletedPaths.add(request.url.path);
      return httpResponseJson(<String, dynamic>{'deleted': true}, 200);
    }
    return super.send(request);
  }
}

/// The non-streaming queries mock: the harness's restore mock plus a
/// configurable /api/queries answer (a backend failure by default) — the
/// fallback lane's request, captured so the re-ask's wire is asserted.
class _NonStreamingQueryMockClient extends ChatbotMockClient {
  _NonStreamingQueryMockClient(
    super.tree, {
    super.conversationMessages,
    this.status = 500,
    this.body = const <String, dynamic>{'message': 'boom'},
  });

  final int status;
  final Map<String, dynamic> body;
  final List<String> queryBodies = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'POST' && request.url.path.endsWith('/api/queries')) {
      queryBodies.add((request as http.Request).body);
      return httpResponseJson(body, status);
    }
    return super.send(request);
  }
}

/// Holds a non-streaming request open until the test releases it, then
/// answers [onRelease] — the in-flight window a transcript reset can
/// happen inside.
class _HeldNonStreamingMockClient extends QuickHelpTreeMockClient {
  _HeldNonStreamingMockClient(super.tree, {required this.onRelease});

  final http.StreamedResponse Function() onRelease;
  final Completer<void> requestSeen = Completer<void>();
  final Completer<void> release = Completer<void>();

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'POST' && request.url.path.endsWith('/api/queries')) {
      if (!requestSeen.isCompleted) requestSeen.complete();
      await release.future;
      return onRelease();
    }
    return super.send(request);
  }
}

/// The saved interrupted pair the deletion scenarios load: the question
/// and the partial answer carrying the #2857 marker, with the server keys
/// a retry deletes by.
const List<Map<String, dynamic>> _savedInterruptedPair = [
  {'_key': 'u-1', 'sender': 'user', 'content': 'permit question'},
  {
    '_key': 'a-1',
    'sender': 'assistant',
    'content': 'partial answer',
    'metadata': {'answer_interrupted': true},
  },
];

/// The interrupted pair the restore scenarios load — the question and
/// the partial answer carrying the #2857 marker.
const List<Map<String, dynamic>> _restoredInterruptedPair = [
  {'sender': 'user', 'content': 'permit question'},
  {
    'sender': 'assistant',
    'content': 'The partial answer the stream delivered.',
    'metadata': {'answer_interrupted': true, 'confidence_score': 0.5},
  },
];

/// The interrupted pair WITH server keys: a retry of it collects real
/// saved halves, so the replacement question carries _staleHalves — the
/// shape the wire-history exemption must hold for.
const List<Map<String, dynamic>> _restoredSavedPair = [
  {'sender': 'user', 'content': 'permit question', '_key': 'u-1'},
  {
    'sender': 'assistant',
    'content': 'The partial answer the stream delivered.',
    '_key': 'a-1',
    'metadata': {'answer_interrupted': true, 'confidence_score': 0.5},
  },
];

void main() {
  final tree = quickHelpTreeFixture();

  late Uint8List config;
  late Uint8List autoSendConfig;
  late Uint8List brokenScopeConfig;
  setUpAll(() async {
    config = await chatbotConfigBytesWithButtons(const [
      {
        'title': {'en': 'Births Card'},
        'category': '2',
        'serviceLabels': ['Births'],
      },
    ]);
    // The card the broken-scope scenario tags: its declared label has
    // left the tree (the fixture carries only 'Births'), so a restored
    // conversation tagged with it resolves to a broken scope.
    brokenScopeConfig = await chatbotConfigBytesWithButtons(const [
      {
        'id': 'births-card',
        'title': {'en': 'Births Card'},
        'category': '2',
        'serviceLabels': ['Marriages'],
      },
    ]);
    autoSendConfig = await chatbotConfigBytesWithButtons(const [
      {
        'title': {'en': 'Births Card'},
        'category': '2',
        'serviceLabels': ['Births'],
        'action': {
          'visibleText': {'en': 'Ask about births'},
          'hiddenPrompt': {'en': 'the hidden births prompt'},
        },
      },
    ]);
  });

  setUp(resetChatbotTestState);
  tearDown(resetChatbotTestState);

  Uint8List frames(List<Map<String, dynamic>> list) => Uint8List.fromList(
    utf8.encode(list.map((f) => 'data: ${jsonEncode(f)}\n\n').join()),
  );

  /// Mounts the chatbot with the mocked APIs and the production streaming
  /// shape — the live scenarios' shared preamble.
  Future<GlobalKey<ChatBotComponentState>> mount(
    WidgetTester tester,
    http.BaseClient mock, {
    Uint8List? withConfig,
  }) async {
    final chatKey = GlobalKey<ChatBotComponentState>();
    usePhoneSurface(tester);
    mockChatbotConfigAsset(tester, withConfig ?? config);
    await pumpChatBot(
      tester,
      mock,
      chatKey: chatKey,
      httpClient: mock,
      streamBaseUrl: 'http://mock',
    );
    return chatKey;
  }

  /// Types one question into the composer and sends it (the manual send
  /// path — no quick-help card involved). The Quick Help overlay opens
  /// by default and sits over the composer, so it is dismissed with the
  /// card tap first — the same preamble the non-streaming context test
  /// uses (the plain config card installs the scope, it never auto-sends).
  /// After a first turn the overlay is already closed and the tap is
  /// skipped.
  Future<void> sendQuestion(WidgetTester tester, String text) async {
    if (tester.any(find.text('Births Card'))) {
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
    }
    await tester.enterText(find.byType(TextField).first, text);
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();
  }

  /// Taps the Retry affordance and settles the two frames the handler
  /// takes (the transcript mutation and the send's first state) — one
  /// home for the gesture every re-ask scenario drives.
  Future<void> tapRetry(WidgetTester tester) async {
    await tester.tap(find.text('Retry'));
    await tester.pump();
    await tester.pump();
  }

  /// Resets the chat while a non-streaming request is in flight. The
  /// loading spinner keeps animating, so the confirm dialog opens without
  /// pumpAndSettle.
  Future<void> discardWhileBusy(WidgetTester tester) async {
    await tester.tap(find.byIcon(Icons.add_circle_outline));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    await tester.tap(find.text('Discard & New'));
    await tester.pump();
  }

  /// Mounts the restore mock with the hierarchy fetch held open: the
  /// pending-scope window the restore ordering tests drive.
  Future<({GlobalKey<ChatBotComponentState> chatKey, Completer<void> treeGate})>
  mountHeldTree(WidgetTester tester) async {
    final treeGate = Completer<void>();
    final mock = _HeldTreeRestoreMockClient(
      tree,
      controllers: [
        StreamController<Uint8List>(),
        StreamController<Uint8List>(),
      ],
      conversationTags: const ['Births'],
      conversationMessages: _restoredInterruptedPair,
      treeGate: treeGate,
    );
    final chatKey = await mount(tester, mock);
    return (chatKey: chatKey, treeGate: treeGate);
  }

  testWidgets(
    'a failed live answer offers Retry and re-asks the question in place',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RetryStreamMockClient(tree, [c1, c2]);
      await mount(tester, mock);
      await sendQuestion(tester, 'permit question');

      // The transport dies mid-turn: the partial answer reads as errored.
      c1.add(
        frames([
          {'type': 'chunk', 'content': 'partial answer'},
        ]),
      );
      c1.addError(Exception('transport died'));
      await tester.pumpAndSettle();

      expect(find.text('partial answer'), findsOneWidget);
      expect(find.text('Retry'), findsOneWidget);

      await tapRetry(tester);

      // The failed pair is replaced: the question is re-asked on the wire
      // exactly once, the errored answer is gone, one user bubble remains.
      // The wire history carries only storable turns — the synthesized
      // welcome turn (no queryId) and the failed pair are excluded.
      expect(mock.streamBodies, hasLength(2));
      final second = jsonDecode(mock.streamBodies[1]) as Map<String, dynamic>;
      final messages = second['messages'] as List<dynamic>;
      expect(messages, hasLength(1));
      expect(messages.single['role'], 'user');
      expect(messages.single['content'], 'permit question');
      expect(find.text('partial answer'), findsNothing);
      expect(find.text('Retry'), findsNothing);
      expect(find.text('permit question'), findsOneWidget);
    },
  );

  testWidgets('a failed turn stays out of the next query context', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final mock = _RetryStreamMockClient(tree, [c1, c2]);
    await mount(tester, mock);
    await sendQuestion(tester, 'first question');

    c1.addError(Exception('transport died'));
    await tester.pumpAndSettle();

    await sendQuestion(tester, 'second question');
    final second = jsonDecode(mock.streamBodies[1]) as Map<String, dynamic>;
    final messages = second['messages'] as List<dynamic>;
    expect(messages, hasLength(1));
    expect(messages.single['role'], 'user');
    expect(messages.single['content'], 'second question');
  });

  testWidgets('a completed turn stays in the next query context', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final mock = _RetryStreamMockClient(tree, [c1, c2]);
    await mount(tester, mock);
    await sendQuestion(tester, 'first question');

    c1.add(
      frames([
        {'type': 'chunk', 'content': 'first answer'},
        {'type': 'done', 'queryId': 'q-1'},
      ]),
    );
    await c1.close();
    await tester.pumpAndSettle();

    await sendQuestion(tester, 'second question');
    final second = jsonDecode(mock.streamBodies[1]) as Map<String, dynamic>;
    final messages = second['messages'] as List<dynamic>;
    expect(messages, hasLength(3));
    expect(messages[0]['role'], 'user');
    expect(messages[0]['content'], 'first question');
    expect(messages[1]['role'], 'assistant');
    expect(messages[1]['content'], 'first answer');
    expect(messages[2]['role'], 'user');
    expect(messages[2]['content'], 'second question');
  });

  testWidgets(
    'a restored answer without a queryId keeps its question out of the context',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final mock = _RestoredRetryMockClient(
        tree,
        controllers: [c1],
        conversationMessages: const [
          {'_key': 'u-1', 'sender': 'user', 'content': 'unlinked question'},
          {'_key': 'a-1', 'sender': 'assistant', 'content': 'unlinked answer'},
        ],
      );
      final chatKey = await mount(tester, mock);
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      await sendQuestion(tester, 'follow-up question');
      final send = jsonDecode(mock.streamBodies.single) as Map<String, dynamic>;
      final messages = send['messages'] as List<dynamic>;
      expect(messages, hasLength(1));
      expect(messages.single['content'], 'follow-up question');
    },
  );

  testWidgets('a restored completed turn stays in the next query context', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final mock = _RestoredRetryMockClient(
      tree,
      controllers: [c1],
      conversationMessages: const [
        {'_key': 'u-1', 'sender': 'user', 'content': 'restored question'},
        {
          '_key': 'a-1',
          'sender': 'assistant',
          'content': 'restored answer',
          'queryId': 'q-restored',
        },
      ],
    );
    final chatKey = await mount(tester, mock);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    await sendQuestion(tester, 'follow-up question');
    final send = jsonDecode(mock.streamBodies.single) as Map<String, dynamic>;
    final messages = send['messages'] as List<dynamic>;
    expect(messages, hasLength(3));
    expect(messages[0]['role'], 'user');
    expect(messages[0]['content'], 'restored question');
    expect(messages[1]['role'], 'assistant');
    expect(messages[1]['content'], 'restored answer');
    expect(messages[2]['role'], 'user');
    expect(messages[2]['content'], 'follow-up question');
  });

  testWidgets(
    'an unsupported-language refusal shows its caption without Retry',
    (tester) async {
      final mock = _LanguageRefusalStreamMockClient(tree);
      final chatKey = await mount(tester, mock);
      await sendQuestion(tester, 'permit question');
      await tester.pumpAndSettle();

      final messages = chatKey.currentState!.messages;
      expect(messages.last['errorKey'], 'chatbot.unsupportedLanguage');
      expect(
        find.text('This language is not available for this deployment.'),
        findsOneWidget,
      );
      expect(find.text('Retry'), findsNothing);
    },
  );

  testWidgets(
    'a failed non-streaming refusal shows its caption without Retry',
    (tester) async {
      final mock = _NonStreamingQueryMockClient(
        tree,
        status: 400,
        body: <String, dynamic>{
          'error': 'UNSUPPORTED_LANGUAGE',
          'message': 'Unsupported target language',
        },
      );
      final chatKey = GlobalKey<ChatBotComponentState>();
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        queriesApi: QueriesApi(ApiClient()..client = mock),
      );
      await sendQuestion(tester, 'permit question');
      await tester.pumpAndSettle();

      final messages = chatKey.currentState!.messages;
      expect(messages.last['errorKey'], 'chatbot.unsupportedLanguage');
      expect(
        find.text('This language is not available for this deployment.'),
        findsOneWidget,
      );
      expect(find.text('Retry'), findsNothing);
    },
  );

  testWidgets(
    'an interrupted answer offers Retry beside the interrupted caption',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RetryStreamMockClient(tree, [c1, c2]);
      await mount(tester, mock);
      await sendQuestion(tester, 'permit question');

      // The truncated turn settles COMPLETE with the honesty marker.
      c1.add(
        frames([
          {'type': 'chunk', 'content': 'The partial answer.'},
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
      await c1.close();
      await tester.pumpAndSettle();

      // The caption still names the interruption, and the Retry affordance
      // rides it (the mark-only posture is retired by #2961).
      expect(find.text('The partial answer.'), findsOneWidget);
      expect(
        find.text('This response was interrupted and may be incomplete.'),
        findsOneWidget,
      );
      expect(find.text('Retry'), findsOneWidget);

      await tapRetry(tester);

      final second = jsonDecode(mock.streamBodies[1]) as Map<String, dynamic>;
      final messages = second['messages'] as List<dynamic>;
      expect(messages.last['content'], 'permit question');
      expect(find.text('The partial answer.'), findsNothing);
    },
  );

  testWidgets(
    'a restored interrupted answer offers Retry and re-asks the saved question',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RestoredRetryMockClient(
        tree,
        controllers: [c1, c2],
        conversationMessages: _restoredInterruptedPair,
      );
      final chatKey = await mount(tester, mock);

      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      // A restored transcript counts as interaction: the Quick Help
      // overlay stays closed, the Retry affordance rides the interrupted
      // answer.
      expect(find.text('Retry'), findsOneWidget);

      await tapRetry(tester);

      // The persisted transcript carries no wire-query stamp: the re-ask
      // reads the question off the sibling user turn of the restored pair.
      expect(mock.streamBodies, hasLength(1));
      final first = jsonDecode(mock.streamBodies.first) as Map<String, dynamic>;
      final messages = first['messages'] as List<dynamic>;
      expect(messages.last['content'], 'permit question');
      expect(
        find.text('The partial answer the stream delivered.'),
        findsNothing,
      );
    },
  );

  testWidgets(
    'a failed non-streaming retry inserts an errored answer with Retry',
    (tester) async {
      final mock = _NonStreamingQueryMockClient(
        tree,
        conversationMessages: const [
          {'sender': 'user', 'content': 'permit question'},
          {
            'sender': 'assistant',
            'content': 'The partial answer the stream delivered.',
            'metadata': {'answer_interrupted': true},
          },
        ],
      );
      final chatKey = GlobalKey<ChatBotComponentState>();
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        queriesApi: QueriesApi(ApiClient()..client = mock),
      );

      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();
      expect(find.text('Retry'), findsOneWidget);

      // No streaming client is configured: the re-ask rides the
      // non-streaming POST and the backend fails it.
      await tapRetry(tester);
      await tester.pumpAndSettle();

      expect(mock.queryBodies, hasLength(1));
      final reask = jsonDecode(mock.queryBodies.single) as Map<String, dynamic>;
      expect(reask['userQuestion'], 'permit question');
      final reaskMessages = reask['messages'] as List<dynamic>;
      expect(reaskMessages.last['content'], 'permit question');
      final messages = chatKey.currentState!.messages;
      expect(messages.last['role'], 'assistant');
      expect(messages.last['isError'], isTrue);
      expect(messages.last['errorKey'], 'chatbot.processingError');
      expect(
        messages.firstWhere((m) => m['role'] == 'user')['isError'],
        isTrue,
      );
      expect(find.text('Error processing your request.'), findsOneWidget);
      expect(find.text('Retry'), findsOneWidget);
      expect(find.byKey(const ValueKey('streaming-indicator')), findsNothing);
    },
  );

  testWidgets(
    'a failed first non-streaming send inserts an errored answer with Retry',
    (tester) async {
      final mock = _NonStreamingQueryMockClient(tree);
      final chatKey = GlobalKey<ChatBotComponentState>();
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        queriesApi: QueriesApi(ApiClient()..client = mock),
      );
      await sendQuestion(tester, 'permit question');
      await tester.pumpAndSettle();

      final messages = chatKey.currentState!.messages;
      expect(messages.last['role'], 'assistant');
      expect(messages.last['isError'], isTrue);
      expect(
        messages.firstWhere((m) => m['role'] == 'user')['isError'],
        isTrue,
      );
      expect(find.text('Error processing your request.'), findsOneWidget);
      expect(find.text('Retry'), findsOneWidget);
      expect(find.byKey(const ValueKey('streaming-indicator')), findsNothing);
    },
  );

  testWidgets(
    'a late non-streaming failure does not land in a replaced transcript',
    (tester) async {
      final mock = _HeldNonStreamingMockClient(
        tree,
        onRelease: () =>
            httpResponseJson(<String, dynamic>{'message': 'boom'}, 500),
      );
      final chatKey = GlobalKey<ChatBotComponentState>();
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        queriesApi: QueriesApi(ApiClient()..client = mock),
      );
      await sendQuestion(tester, 'permit question');
      await mock.requestSeen.future;

      await discardWhileBusy(tester);

      mock.release.complete();
      await tester.pumpAndSettle();

      final messages = chatKey.currentState!.messages;
      expect(
        messages.where((m) => m['role'] == 'assistant' && m['isError'] == true),
        isEmpty,
      );
      expect(find.text('Error processing your request.'), findsNothing);
      expect(find.text('Retry'), findsNothing);
    },
  );

  testWidgets(
    'a late non-streaming success does not land in a replaced transcript',
    (tester) async {
      final mock = _HeldNonStreamingMockClient(
        tree,
        onRelease: () => httpResponseJson(<String, dynamic>{
          'queryId': 'q-late',
          'response': 'Late answer',
          'metadata': <String, dynamic>{
            'sources': <dynamic>[
              {'id': 'doc-late', 'title': 'Late doc'},
            ],
          },
        }, 201),
      );
      final chatKey = GlobalKey<ChatBotComponentState>();
      final relatedUpdates = <List<dynamic>>[];
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        queriesApi: QueriesApi(ApiClient()..client = mock),
        onRelatedDocumentsUpdate: relatedUpdates.add,
      );
      await sendQuestion(tester, 'permit question');
      await mock.requestSeen.future;

      await discardWhileBusy(tester);
      final int updatesAfterReset = relatedUpdates.length;

      mock.release.complete();
      await tester.pumpAndSettle();

      expect(find.text('Late answer'), findsNothing);
      expect(
        chatKey.currentState!.messages.where(
          (m) => m['content'] == 'Late answer',
        ),
        isEmpty,
      );
      expect(relatedUpdates.length, updatesAfterReset);
      expect(
        relatedUpdates
            .expand((docs) => docs)
            .where((d) => d is Map && d['id'] == 'doc-late'),
        isEmpty,
      );
    },
  );

  testWidgets(
    'a callback failure after the non-streaming answer commits adds no error bubble',
    (tester) async {
      final mock = _NonStreamingQueryMockClient(
        tree,
        status: 201,
        body: <String, dynamic>{
          'queryId': 'q-1',
          'response': 'Answer text',
          'metadata': <String, dynamic>{'sources': <dynamic>[]},
        },
      );
      final chatKey = GlobalKey<ChatBotComponentState>();
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        queriesApi: QueriesApi(ApiClient()..client = mock),
        onRelatedDocumentsUpdate: (_) => throw StateError('parent failed'),
      );
      await sendQuestion(tester, 'permit question');
      await tester.pumpAndSettle();

      expect(find.text('Answer text'), findsOneWidget);
      expect(find.text('Error processing your request.'), findsNothing);
      expect(find.text('Retry'), findsNothing);
      final messages = chatKey.currentState!.messages;
      expect(messages.where((m) => m['isError'] == true), isEmpty);
    },
  );

  testWidgets('a restored transcript renders only once its scope is restored', (
    tester,
  ) async {
    final (:chatKey, :treeGate) = await mountHeldTree(tester);

    final load = chatKey.currentState!.loadConversation('conv-1');
    await tester.pump();
    await tester.pump();
    // The scope wait is pending: the transcript and its Retry are not
    // on screen, so a tap cannot send an unscoped query.
    expect(find.text('permit question'), findsNothing);
    expect(find.text('Retry'), findsNothing);

    treeGate.complete();
    await load;
    await tester.pumpAndSettle();
    expect(find.text('permit question'), findsOneWidget);
    expect(find.text('Retry'), findsOneWidget);
  });

  testWidgets(
    'a user scope action during the scope wait keeps the restored transcript',
    (tester) async {
      final (:chatKey, :treeGate) = await mountHeldTree(tester);

      final load = chatKey.currentState!.loadConversation('conv-1');
      await tester.pump();
      await tester.pump();
      // The user changes scope while the scope wait is pending: the saved
      // scope must not override theirs, but the transcript still restores.
      chatKey.currentState!.setCategoryContext('9', 'User Choice');
      treeGate.complete();
      await load;
      await tester.pumpAndSettle();
      expect(find.text('permit question'), findsOneWidget);
      expect(find.text('Retry'), findsOneWidget);
      expect(find.textContaining('User Choice'), findsOneWidget);
      expect(find.textContaining('Civil Registry'), findsNothing);
    },
  );

  testWidgets(
    'a new chat during the scope wait is not overwritten by the restore',
    (tester) async {
      final (:chatKey, :treeGate) = await mountHeldTree(tester);

      final load = chatKey.currentState!.loadConversation('conv-1');
      await tester.pump();
      await tester.pump();
      chatKey.currentState!.startNewChat();
      await tester.pumpAndSettle();
      treeGate.complete();
      await load;
      await tester.pumpAndSettle();

      // The new chat keeps its welcome screen: the stale restore lands nothing.
      expect(find.text('permit question'), findsNothing);
      expect(find.text('Retry'), findsNothing);
    },
  );

  testWidgets(
    'a restored hidden-prompt answer re-asks the persisted wire query',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RestoredRetryMockClient(
        tree,
        controllers: [c1, c2],
        conversationMessages: const [
          {'sender': 'user', 'content': 'Ask about births'},
          {
            'sender': 'assistant',
            'content': 'The partial answer the stream delivered.',
            'metadata': {
              'answer_interrupted': true,
              'wire_query': 'the hidden births prompt',
            },
          },
        ],
      );
      final chatKey = await mount(tester, mock);

      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      expect(find.text('Retry'), findsOneWidget);
      await tapRetry(tester);

      // The restored answer's metadata carries the wire query; the wire
      // gets the hidden prompt while the bubble shows the visible text.
      final first = jsonDecode(mock.streamBodies.first) as Map<String, dynamic>;
      final messages = first['messages'] as List<dynamic>;
      expect(messages.last['content'], 'the hidden births prompt');
      expect(first['userQuestion'], 'Ask about births');
      expect(find.text('Ask about births'), findsOneWidget);
      expect(find.text('the hidden births prompt'), findsNothing);
    },
  );

  testWidgets(
    'a quick-help completed turn saves its hidden wire query in the answer metadata',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final mock = _RetryStreamMockClient(tree, [c1]);
      final chatKey = await mount(tester, mock, withConfig: autoSendConfig);

      await tester.tap(find.text('Births Card'));
      await tester.pump();

      // The card's hidden prompt rides the messages tail; the visible text
      // rides userQuestion so the backend records what the user saw.
      final send = jsonDecode(mock.streamBodies.single) as Map<String, dynamic>;
      expect(
        (send['messages'] as List<dynamic>).last['content'],
        'the hidden births prompt',
      );
      expect(send['userQuestion'], 'Ask about births');

      c1.add(
        frames([
          {'type': 'chunk', 'content': 'the answer'},
          {
            'type': 'metadata',
            'source_documents': <dynamic>[],
            'confidence_score': 0.9,
            'is_grounded': true,
          },
          {'type': 'done', 'queryId': 'q-1'},
        ]),
      );
      await c1.close();
      await tester.pumpAndSettle();

      expect(find.text('the answer'), findsOneWidget);
      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();

      final answer = mock.messageBodies
          .map((b) => jsonDecode(b) as Map<String, dynamic>)
          .firstWhere((m) => m['sender'] == 'assistant');
      final metadata = answer['metadata'] as Map<String, dynamic>;
      expect(metadata['wire_query'], 'the hidden births prompt');
    },
  );

  testWidgets(
    'a quick-help failed turn re-asks the hidden prompt and shows the visible text',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RetryStreamMockClient(tree, [c1, c2]);
      await mount(tester, mock, withConfig: autoSendConfig);

      // The card's auto-send: the bubble shows the visible text, the wire
      // carries the hidden prompt (the 2-prompt send).
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();

      c1.addError(Exception('transport died'));
      await tester.pumpAndSettle();

      expect(find.text('Retry'), findsOneWidget);

      await tapRetry(tester);

      // The re-ask sends the HIDDEN prompt on the wire, and the new user
      // bubble shows the visible text the user originally saw.
      final second = jsonDecode(mock.streamBodies[1]) as Map<String, dynamic>;
      final messages = second['messages'] as List<dynamic>;
      expect(messages.last['content'], 'the hidden births prompt');
      expect(second['userQuestion'], 'Ask about births');
      expect(find.text('Ask about births'), findsOneWidget);
      expect(find.text('the hidden births prompt'), findsNothing);
    },
  );

  testWidgets(
    'a retry whose wire scope is broken refuses like a send and keeps the pair',
    (tester) async {
      // The transcript carries an interrupted pair AND the restored
      // Quick Help scope is broken (its declared label has left the
      // hierarchy). The composer would refuse a fresh send here; the
      // re-ask must be refused the same way — BEFORE the pair leaves
      // the transcript, or the bounced send takes the question with it.
      final c1 = StreamController<Uint8List>();
      final mock = _RestoredDeletingMockClient(
        tree,
        controllers: [c1],
        conversationTags: ['births-card'],
        conversationMessages: _restoredInterruptedPair,
      );
      final chatKey = await mount(tester, mock, withConfig: brokenScopeConfig);
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      expect(find.text('Retry'), findsOneWidget);
      await tapRetry(tester);

      // The pair is intact — the question and the partial answer stay —
      // and no re-ask reached the wire, so no saved half was deleted.
      expect(mock.streamBodies, isEmpty);
      expect(mock.deletedPaths, isEmpty);
      expect(find.text('permit question'), findsOneWidget);
      expect(
        find.text('The partial answer the stream delivered.'),
        findsOneWidget,
      );
    },
  );

  testWidgets('a retry tap while a newer turn streams keeps the failed pair', (
    tester,
  ) async {
    // The state guard's streaming state is reachable: the newer turn
    // keeps the older errored answer (and its Retry) on screen — this
    // transcript is short enough that nothing clips — and a tap on it
    // mid-stream is exactly what the guard refuses (both the loading and
    // the streaming flags are set). The tap must be refused by the same
    // send guards the composer runs: a bounced send must not take the
    // failed question with it.
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final mock = _RetryStreamMockClient(tree, [c1, c2]);
    await mount(tester, mock);
    await sendQuestion(tester, 'first question');

    c1.add(
      frames([
        {'type': 'chunk', 'content': 'partial answer'},
      ]),
    );
    c1.addError(Exception('transport died'));
    await tester.pumpAndSettle();

    await sendQuestion(tester, 'second question');
    await tester.pump();

    expect(find.text('Retry'), findsOneWidget);
    await tester.scrollUntilVisible(
      find.text('Retry'),
      100,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pump();

    await tapRetry(tester);

    // The failed pair is intact and no re-ask was sent.
    expect(mock.streamBodies, hasLength(2));
    expect(find.text('partial answer'), findsOneWidget);
    expect(find.text('first question'), findsOneWidget);
  });

  testWidgets('a complete answer offers no Retry', (tester) async {
    final c1 = StreamController<Uint8List>();
    final mock = _RetryStreamMockClient(tree, [c1]);
    await mount(tester, mock);
    await sendQuestion(tester, 'permit question');

    c1.add(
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
    await c1.close();
    await tester.pumpAndSettle();

    expect(find.text('A complete answer.'), findsOneWidget);
    expect(find.text('Retry'), findsNothing);
  });

  testWidgets(
    "a retry re-asks with the failed turn's scope, not the composer's",
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RetryStreamMockClient(tree, [c1, c2]);
      await mount(tester, mock);
      // The send's preamble taps the Births Card: the question goes out
      // scoped, and the context bar shows the scope.
      await sendQuestion(tester, 'births question');
      c1.addError(Exception('transport died'));
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.close), findsOneWidget);

      // The user clears the scope before retrying: the re-ask must still
      // answer over the scope the failed question was asked with.
      await tester.tap(find.byIcon(Icons.close));
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.close), findsNothing);

      await tapRetry(tester);

      final second = jsonDecode(mock.streamBodies[1]) as Map<String, dynamic>;
      final context = second['context'] as Map<String, dynamic>;
      expect(context['serviceLabels'], ['Births']);
      // The composer's own (cleared) scope is back once the re-ask is out.
      expect(find.byIcon(Icons.close), findsNothing);
    },
  );

  testWidgets('a retry deletes the saved halves of the failed pair, in order', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final hold = Completer<void>();
    final mock = _RestoredDeletingMockClient(
      tree,
      controllers: [c1, c2],
      holdFirstDelete: hold,
      conversationMessages: _savedInterruptedPair,
    );
    final chatKey = await mount(tester, mock);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    await tapRetry(tester);
    // The replacement stream has not settled yet: the saved halves stay
    // the server-side fallback.
    expect(mock.deletedPaths, isEmpty);

    c1.add(
      frames([
        {'type': 'chunk', 'content': 'the new answer'},
        {'type': 'done', 'queryId': 'q-2'},
      ]),
    );
    await c1.close();
    await tester.pumpAndSettle();
    // The first delete is held open: a second one issued now would be the
    // concurrent pair the backend aborts.
    expect(mock.deletedPaths, hasLength(1));
    hold.complete();
    await tester.pumpAndSettle();

    // One at a time, question first.
    expect(mock.deletedPaths, hasLength(2));
    expect(
      mock.deletedPaths[0],
      endsWith('/conversations/conv-1/messages/u-1'),
    );
    expect(
      mock.deletedPaths[1],
      endsWith('/conversations/conv-1/messages/a-1'),
    );
  });

  testWidgets('a retry leaves the replacement counted as unsaved', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final mock = _RestoredDeletingMockClient(
      tree,
      controllers: [c1],
      conversationMessages: _savedInterruptedPair,
    );
    final chatKey = await mount(tester, mock);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    // The restored pair came from the server (no stream request before
    // it), so the retry's re-ask is the FIRST stream this mock serves —
    // c1. The replacement completes on it: chunk then done.
    await tapRetry(tester);
    c1.add(
      frames([
        {'type': 'chunk', 'content': 'the new answer'},
        {'type': 'done', 'queryId': 'q-2'},
      ]),
    );
    // Not awaited: the done future waits for a listener to drain.
    c1.close();
    await tester.pumpAndSettle();
    expect(find.textContaining('the new answer'), findsWidgets);

    // The removed halves left the server: the replacement is not saved,
    // so switching conversations must ask first.
    chatKey.currentState!.loadConversation('conv-2');
    await tester.pumpAndSettle();
    expect(find.text('Load Conversation?'), findsOneWidget);
  });

  testWidgets('a retry of an unsaved turn deletes nothing', (tester) async {
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final mock = _RetryDeletingMockClient(tree, [c1, c2]);
    await mount(tester, mock);
    await sendQuestion(tester, 'permit question');
    c1.addError(Exception('transport died'));
    await tester.pumpAndSettle();

    await tapRetry(tester);
    await tester.pumpAndSettle();

    // The pair was never saved: there is no server copy to delete.
    expect(mock.deletedPaths, isEmpty);
  });

  testWidgets('a failed half-delete does not stop the other half', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final mock = _RestoredDeletingMockClient(
      tree,
      controllers: [c1, c2],
      failFirstDelete: 1,
      conversationMessages: _savedInterruptedPair,
    );
    final chatKey = await mount(tester, mock);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    await tapRetry(tester);
    c1.add(
      frames([
        {'type': 'chunk', 'content': 'the new answer'},
        {'type': 'done', 'queryId': 'q-2'},
      ]),
    );
    await c1.close();
    await tester.pumpAndSettle();

    expect(mock.deletedPaths, hasLength(2));
    expect(
      mock.deletedPaths[1],
      endsWith('/conversations/conv-1/messages/a-1'),
    );
  });

  testWidgets(
    'a retry of a saved pair keeps the re-asked question in its wire history',
    (tester) async {
      // The replacement question carries the fallback halves, which the
      // storable predicate refuses for the save — but the just-inserted
      // question at the wire window's tail is exempt (the web twin's
      // rule): the model must SEE the question it is being re-asked.
      final c1 = StreamController<Uint8List>();
      final mock = _RestoredRetryMockClient(
        tree,
        controllers: [c1],
        conversationMessages: _restoredSavedPair,
      );
      final chatKey = await mount(tester, mock);
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      await tapRetry(tester);

      expect(mock.streamBodies, hasLength(1));
      final body = jsonDecode(mock.streamBodies.single) as Map<String, dynamic>;
      final messages = body['messages'] as List<dynamic>;
      expect(messages, isNotEmpty);
      expect(messages.last['role'], 'user');
      expect(messages.last['content'], 'permit question');
    },
  );

  testWidgets(
    'a failed turn saves neither half and its retry deletes nothing',
    (tester) async {
      // A failed turn marks its triggering question errored too (#3038),
      // so the save refuses — the failed exchange leaves the transcript
      // as a unit (#3049), and a question saved alone would orphan on
      // the server. A later retry has no saved half to delete, and the
      // completed replacement stays unsaved — the per-message predicate
      // must still ask before a switch.
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RetryDeletingMockClient(tree, [c1, c2]);
      final chatKey = await mount(tester, mock);
      await sendQuestion(tester, 'permit question');
      c1.addError(Exception('transport died'));
      await tester.pumpAndSettle();

      final messages = chatKey.currentState!.messages;
      expect(
        messages.firstWhere((m) => m['role'] == 'user')['isError'],
        isTrue,
      );
      expect(messages.last['isError'], isTrue);

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();
      expect(mock.conversationPosts, 0);
      expect(mock.createdConversations, 0);
      expect(mock.messageBodies, isEmpty);
      expect(mock.deletedPaths, isEmpty);

      await tapRetry(tester);
      expect(mock.deletedPaths, isEmpty);

      // The replacement completes, but stays unsaved: switching
      // conversations must still ask.
      c2.add(
        frames([
          {'type': 'chunk', 'content': 'the new answer'},
          {'type': 'done', 'queryId': 'q-2'},
        ]),
      );
      // Not awaited: the done future waits for a listener to drain.
      c2.close();
      await tester.pumpAndSettle();

      chatKey.currentState!.loadConversation('conv-2');
      await tester.pumpAndSettle();
      expect(find.text('Load Conversation?'), findsOneWidget);
    },
  );

  testWidgets('a failed replacement keeps the saved halves on the server', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final mock = _RestoredDeletingMockClient(
      tree,
      controllers: [c1, c2],
      conversationMessages: _savedInterruptedPair,
    );
    final chatKey = await mount(tester, mock);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    await tapRetry(tester);
    c1.addError(Exception('transport died'));
    await tester.pumpAndSettle();

    // The old saved pair is the honest fallback: nothing was deleted.
    expect(mock.deletedPaths, isEmpty);

    // The failed retry's replacement is not storable beside the fallback.
    await chatKey.currentState!.saveConversation();
    await tester.pumpAndSettle();
    expect(mock.messageBodies, isEmpty);
  });

  testWidgets(
    'a clean stream EOF without a done frame keeps the saved halves',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RestoredDeletingMockClient(
        tree,
        controllers: [c1, c2],
        conversationMessages: _savedInterruptedPair,
      );
      final chatKey = await mount(tester, mock);
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      await tapRetry(tester);
      c1.add(
        frames([
          {'type': 'chunk', 'content': 'partial replacement'},
        ]),
      );
      await c1.close();
      await tester.pumpAndSettle();

      // No done frame: the replacement is not a successful, storable answer,
      // and Retry stays reachable.
      expect(mock.deletedPaths, isEmpty);
      final errored = chatKey.currentState!.messages.firstWhere(
        (m) => m['role'] == 'assistant',
      );
      expect(errored['isError'], isTrue);
      expect(errored['errorKey'], 'chatbot.streamingError');
      final retriedQuestion = chatKey.currentState!.messages.firstWhere(
        (m) => m['role'] == 'user',
      );
      expect(retriedQuestion['isError'], isTrue);
      expect(
        find.text('Response was interrupted. Please try again.'),
        findsOneWidget,
      );
      expect(find.text('Retry'), findsWidgets);

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();
      expect(mock.messageBodies, isEmpty);
    },
  );

  testWidgets('a paused retry is not storable beside the kept saved pair', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final mock = _RestoredDeletingMockClient(
      tree,
      controllers: [c1, c2],
      conversationMessages: _savedInterruptedPair,
    );
    final chatKey = await mount(tester, mock);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    await tapRetry(tester);
    c1.add(
      frames([
        {
          'type': 'agent_pause',
          'version': 1,
          'pauseId': 'p-1',
          'kind': 'approval',
          'items': [
            {
              'tool': 'book_slot',
              'label': 'Book the slot',
              'argument_summary': '{}',
              'risk': 'write',
            },
          ],
          'options': <dynamic>[],
          'mintedAt': 1.0,
          'lifetimeS': 60,
        },
        {'type': 'done', 'queryId': 'q-paused'},
      ]),
    );
    await c1.close();
    await tester.pumpAndSettle();

    expect(mock.deletedPaths, isEmpty);
    await chatKey.currentState!.saveConversation();
    await tester.pumpAndSettle();
    expect(mock.messageBodies, isEmpty);
  });

  testWidgets(
    'a paused retry resumed interrupted deletes nothing and saves nothing',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RestoredDeletingMockClient(
        tree,
        controllers: [c1, c2],
        conversationMessages: _savedInterruptedPair,
        decisionFrames: [
          {'type': 'chunk', 'content': 'The partial resumed answer.'},
          {
            'type': 'metadata',
            'source_documents': <dynamic>[],
            'confidence_score': 0.5,
            'is_grounded': true,
            'answer_interrupted': true,
          },
          {'type': 'done', 'queryId': 'q-resumed-interrupted'},
        ],
      );
      final chatKey = await mount(tester, mock);
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      await tapRetry(tester);
      c1.add(
        frames([
          {
            'type': 'agent_pause',
            'version': 1,
            'pauseId': 'p-1',
            'kind': 'approval',
            'items': [
              {
                'tool': 'book_slot',
                'label': 'Book the slot',
                'argument_summary': '{}',
                'risk': 'write',
              },
            ],
            'options': <dynamic>[],
            'mintedAt': 1.0,
            'lifetimeS': 60,
          },
          {'type': 'done', 'queryId': 'q-paused'},
        ]),
      );
      await c1.close();
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();

      expect(
        find.textContaining('The partial resumed answer.'),
        findsOneWidget,
      );
      expect(mock.deletedPaths, isEmpty);
      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();
      expect(mock.messageBodies, isEmpty);
    },
  );

  testWidgets(
    'an interrupted replacement is not saved beside the kept saved halves',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RestoredDeletingMockClient(
        tree,
        controllers: [c1, c2],
        conversationMessages: _savedInterruptedPair,
      );
      final chatKey = await mount(tester, mock);
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      await tapRetry(tester);
      c1.add(
        frames([
          {'type': 'chunk', 'content': 'The partial replacement.'},
          {
            'type': 'metadata',
            'source_documents': <dynamic>[],
            'confidence_score': 0.5,
            'is_grounded': true,
            'answer_interrupted': true,
          },
          {'type': 'done', 'queryId': 'q-interrupted'},
        ]),
      );
      await c1.close();
      await tester.pumpAndSettle();

      expect(mock.deletedPaths, isEmpty);
      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();
      expect(mock.messageBodies, isEmpty);
    },
  );

  testWidgets(
    'a failed non-streaming retry marks its own question, not a later one',
    (tester) async {
      final mock = _RestoredNonStreamingFailingMockClient(
        tree,
        conversationMessages: const [
          {'_key': 'u-1', 'sender': 'user', 'content': 'failed old question'},
          {
            '_key': 'a-1',
            'sender': 'assistant',
            'content': 'partial answer',
            'metadata': {'answer_interrupted': true},
          },
          {'_key': 'u-2', 'sender': 'user', 'content': 'later question'},
          {'_key': 'a-2', 'sender': 'assistant', 'content': 'later answer'},
        ],
      );
      final chatKey = GlobalKey<ChatBotComponentState>();
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        queriesApi: QueriesApi(ApiClient()..client = mock),
      );
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      await tester.scrollUntilVisible(
        find.text('Retry'),
        -120,
        scrollable: find.byType(Scrollable).first,
        maxScrolls: 100,
      );
      await tester.pump();
      await tapRetry(tester);
      await tester.pumpAndSettle();

      final messages = chatKey.currentState!.messages;
      final retriedQuestion = messages.firstWhere(
        (m) => m['content'] == 'failed old question',
      );
      final laterQuestion = messages.firstWhere(
        (m) => m['content'] == 'later question',
      );
      expect(retriedQuestion['isError'], isTrue);
      expect(laterQuestion['isError'], isNot(isTrue));
      expect(mock.deletedPaths, isEmpty);

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();
      expect(mock.messageBodies, isEmpty);
    },
  );

  testWidgets(
    'a done frame with an empty queryId keeps the saved halves and offers Retry',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RestoredDeletingMockClient(
        tree,
        controllers: [c1, c2],
        conversationMessages: _savedInterruptedPair,
      );
      final chatKey = await mount(tester, mock);
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      await tapRetry(tester);
      c1.add(
        frames([
          {'type': 'chunk', 'content': 'partial empty id answer'},
          {'type': 'done', 'queryId': ''},
        ]),
      );
      await c1.close();
      await tester.pumpAndSettle();

      expect(mock.deletedPaths, isEmpty);
      final errored = chatKey.currentState!.messages.firstWhere(
        (m) => m['role'] == 'assistant',
      );
      expect(errored['isError'], isTrue);
      expect(errored['errorKey'], 'chatbot.streamingError');
      final retriedQuestion = chatKey.currentState!.messages.firstWhere(
        (m) => m['role'] == 'user',
      );
      expect(retriedQuestion['isError'], isTrue);
      expect(find.text('Retry'), findsWidgets);
      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();
      expect(mock.messageBodies, isEmpty);
    },
  );

  for (final entry in const [
    {
      'label': 'a missing queryId',
      'body': {'response': 'the new answer'},
    },
    {
      'label': 'an empty queryId',
      'body': {'response': 'the new answer', 'queryId': ''},
    },
  ]) {
    testWidgets(
      'a non-streaming response with ${entry['label']} keeps the saved halves',
      (tester) async {
        final mock = _RestoredNonStreamingFailingMockClient(
          tree,
          status: 200,
          body: entry['body'] as Map<String, dynamic>,
          conversationMessages: const [
            {'_key': 'u-1', 'sender': 'user', 'content': 'saved question'},
            {
              '_key': 'a-1',
              'sender': 'assistant',
              'content': 'partial answer',
              'metadata': {'answer_interrupted': true},
            },
          ],
        );
        final chatKey = GlobalKey<ChatBotComponentState>();
        usePhoneSurface(tester);
        mockChatbotConfigAsset(tester, config);
        await pumpChatBot(
          tester,
          mock,
          chatKey: chatKey,
          queriesApi: QueriesApi(ApiClient()..client = mock),
        );
        await chatKey.currentState!.loadConversation('conv-1');
        await tester.pumpAndSettle();

        await tester.scrollUntilVisible(
          find.text('Retry'),
          -120,
          scrollable: find.byType(Scrollable).first,
          maxScrolls: 100,
        );
        await tester.pump();
        await tapRetry(tester);
        await tester.pumpAndSettle();

        expect(mock.deletedPaths, isEmpty);
        final errored = chatKey.currentState!.messages.firstWhere(
          (m) => m['role'] == 'assistant',
        );
        expect(errored['isError'], isTrue);
        expect(errored['errorKey'], 'chatbot.streamingError');
        final retriedQuestion = chatKey.currentState!.messages.firstWhere(
          (m) => m['role'] == 'user',
        );
        expect(retriedQuestion['isError'], isTrue);
        expect(
          find.text('Response was interrupted. Please try again.'),
          findsOneWidget,
        );
        expect(find.text('Retry'), findsWidgets);
        await chatKey.currentState!.saveConversation();
        await tester.pumpAndSettle();
        expect(mock.messageBodies, isEmpty);
      },
    );
  }

  testWidgets(
    'a later retry of the failed replacement deletes the original halves',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final mock = _RestoredDeletingMockClient(
        tree,
        controllers: [c1, c2],
        conversationMessages: _savedInterruptedPair,
      );
      final chatKey = await mount(tester, mock);
      await chatKey.currentState!.loadConversation('conv-1');
      await tester.pumpAndSettle();

      await tapRetry(tester);
      c1.addError(Exception('transport died'));
      await tester.pumpAndSettle();
      expect(mock.deletedPaths, isEmpty);

      await tester.scrollUntilVisible(
        find.text('Retry'),
        100,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pump();
      await tapRetry(tester);
      c2.add(
        frames([
          {'type': 'chunk', 'content': 'the new answer'},
          {'type': 'done', 'queryId': 'q-2'},
        ]),
      );
      await c2.close();
      await tester.pumpAndSettle();

      expect(mock.deletedPaths, hasLength(2));
      expect(
        mock.deletedPaths.first,
        endsWith('/conversations/conv-1/messages/u-1'),
      );
      expect(
        mock.deletedPaths.last,
        endsWith('/conversations/conv-1/messages/a-1'),
      );
    },
  );

  testWidgets('a retry of an older failed turn replaces it in place', (
    tester,
  ) async {
    final c1 = StreamController<Uint8List>();
    final c2 = StreamController<Uint8List>();
    final c3 = StreamController<Uint8List>();
    final mock = _RetryStreamMockClient(tree, [c1, c2, c3]);
    await mount(tester, mock);

    await sendQuestion(tester, 'first question');
    c1.addError(Exception('transport died'));
    await tester.pumpAndSettle();

    await sendQuestion(tester, 'second question');
    c2.add(
      frames([
        {'type': 'chunk', 'content': 'second answer'},
        {'type': 'done', 'queryId': 'q-2'},
      ]),
    );
    await c2.close();
    await tester.pumpAndSettle();

    await tester.scrollUntilVisible(
      find.text('Retry'),
      100,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pump();
    await tapRetry(tester);

    // The in-flight indicator renders at the replaced turn, not off-screen
    // at the transcript tail.
    expect(find.byKey(const ValueKey('streaming-indicator')), findsOneWidget);

    final retryBody = jsonDecode(mock.streamBodies[2]) as Map<String, dynamic>;
    final retryMessages = retryBody['messages'] as List<dynamic>;
    expect(retryMessages.last['content'], 'first question');
    expect(
      retryMessages.where((m) => m['content'] == 'second question'),
      isEmpty,
    );

    c3.add(
      frames([
        {'type': 'chunk', 'content': 'retried answer'},
        {'type': 'done', 'queryId': 'q-3'},
      ]),
    );
    await c3.close();
    await tester.pumpAndSettle();

    expect(find.text('retried answer'), findsOneWidget);
    expect(find.text('second answer'), findsOneWidget);
    final retriedTop = tester.getTopLeft(find.text('retried answer')).dy;
    final secondQuestionTop = tester
        .getTopLeft(find.text('second question'))
        .dy;
    expect(retriedTop, lessThan(secondQuestionTop));
  });

  testWidgets(
    'an in-place retry stamps its own hidden wire query, not a later turn\'s',
    (tester) async {
      final c1 = StreamController<Uint8List>();
      final c2 = StreamController<Uint8List>();
      final c3 = StreamController<Uint8List>();
      final mock = _RetryStreamMockClient(tree, [c1, c2, c3]);
      final chatKey = await mount(tester, mock, withConfig: autoSendConfig);

      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
      c1.addError(Exception('transport died'));
      await tester.pumpAndSettle();

      await sendQuestion(tester, 'later question');
      c2.add(
        frames([
          {'type': 'chunk', 'content': 'later answer'},
          {'type': 'done', 'queryId': 'q-2'},
        ]),
      );
      await c2.close();
      await tester.pumpAndSettle();

      await tester.scrollUntilVisible(
        find.text('Retry'),
        100,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pump();
      await tapRetry(tester);
      c3.add(
        frames([
          {'type': 'chunk', 'content': 'retried answer'},
          {'type': 'done', 'queryId': 'q-3'},
        ]),
      );
      await c3.close();
      await tester.pumpAndSettle();

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();

      final assistants = mock.messageBodies
          .map((body) => jsonDecode(body) as Map<String, dynamic>)
          .where((m) => m['sender'] == 'assistant')
          .toList();
      final retried = assistants.firstWhere(
        (m) => m['content'] == 'retried answer',
      );
      final later = assistants.firstWhere(
        (m) => m['content'] == 'later answer',
      );
      expect(
        (retried['metadata'] as Map<String, dynamic>)['wire_query'],
        'the hidden births prompt',
      );
      expect(
        (later['metadata'] as Map<String, dynamic>?)?.containsKey('wire_query'),
        isNot(true),
      );
    },
  );

  testWidgets('an in-place retry keeps the view on the replaced turn', (
    tester,
  ) async {
    final restored = <Map<String, dynamic>>[
      {'_key': 'u-0', 'sender': 'user', 'content': 'failed question'},
      {
        '_key': 'a-0',
        'sender': 'assistant',
        'content': 'partial answer',
        'metadata': {'answer_interrupted': true},
      },
      for (int i = 1; i <= 10; i++) ...[
        {'_key': 'u-$i', 'sender': 'user', 'content': 'question $i'},
        {'_key': 'a-$i', 'sender': 'assistant', 'content': 'answer $i'},
      ],
    ];
    final c1 = StreamController<Uint8List>();
    final mock = _RestoredRetryMockClient(
      tree,
      controllers: [c1],
      conversationMessages: restored,
    );
    final chatKey = await mount(tester, mock);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();

    await tester.scrollUntilVisible(
      find.text('Retry'),
      -120,
      scrollable: find.byType(Scrollable).first,
      maxScrolls: 100,
    );
    await tester.pump();
    final before = tester
        .state<ScrollableState>(find.byType(Scrollable).first)
        .position
        .pixels;
    await tapRetry(tester);
    c1.add(
      frames([
        {'type': 'chunk', 'content': 'retried answer'},
        {'type': 'done', 'queryId': 'q-2'},
      ]),
    );
    await c1.close();
    await tester.pumpAndSettle();

    final position = tester
        .state<ScrollableState>(find.byType(Scrollable).first)
        .position;
    expect(position.pixels, before);
    expect(position.pixels, lessThan(position.maxScrollExtent));
  });
}

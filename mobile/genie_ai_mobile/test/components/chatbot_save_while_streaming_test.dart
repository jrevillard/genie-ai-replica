import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chatbot_component.dart';
import 'package:http/http.dart' as http;

import '../helpers/chatbot_harness.dart';

// #3049: saving while an answer streams used to persist the user question
// alone (the answer placeholder carries no queryId yet), and a later stream
// failure left that saved half orphaned on the server. The save now refuses
// while a turn is in flight; once it settles, the same save persists the
// complete pair.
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

  testWidgets('a save during an open stream persists nothing', (tester) async {
    final controller = StreamController<Uint8List>();
    final mock = _StreamSaveMockClient(tree, controller);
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

    await chatKey.currentState!.saveConversation();
    await tester.pump();

    expect(mock.createdConversations, 0);
    expect(mock.savedMessages, isEmpty);

    // Settle the turn, then the save persists the complete pair.
    controller.add(
      Uint8List.fromList(
        utf8.encode(
          'data: ${jsonEncode({'type': 'chunk', 'content': 'The answer.'})}\n\n'
          'data: ${jsonEncode({'type': 'done', 'queryId': 'q-1'})}\n\n',
        ),
      ),
    );
    await controller.close();
    await tester.pumpAndSettle();

    await chatKey.currentState!.saveConversation();
    await tester.pump();

    expect(mock.createdConversations, 1);
    expect(mock.savedMessages, hasLength(2));
    expect(mock.savedMessages.first['sender'], 'user');
    expect(mock.savedMessages.last['sender'], 'assistant');
    expect(mock.savedMessages.last['queryId'], 'q-1');
  });

  testWidgets('a save after a failed turn persists nothing', (tester) async {
    // The failed exchange leaves the transcript as a unit: the answer is
    // errored and the question that triggered it is marked errored with
    // it, so neither half is storable and the save creates no
    // conversation at all — the question alone would otherwise be POSTed
    // and orphan on the server (#3049).
    final controller = StreamController<Uint8List>();
    final mock = _StreamSaveMockClient(tree, controller);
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
      Uint8List.fromList(
        utf8.encode(
          'data: ${jsonEncode({'type': 'error', 'message': 'boom'})}\n\n',
        ),
      ),
    );
    await controller.close();
    await tester.pumpAndSettle();

    await chatKey.currentState!.saveConversation();
    await tester.pump();

    expect(mock.createdConversations, 0);
    expect(mock.savedMessages, isEmpty);
  });

  testWidgets('a send during the save window is not captured by the snapshot', (
    tester,
  ) async {
    // The storable set is taken before ANY await. The conversation-create
    // POST here hangs until the test releases it; the question sent
    // during that window (the composer stays live — a save sets no
    // streaming flag) must not appear in the saved set.
    final controller = StreamController<Uint8List>.broadcast();
    final gate = Completer<void>();
    final mock = _StreamSaveMockClient(tree, controller, createGate: gate);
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
      Uint8List.fromList(
        utf8.encode(
          'data: ${jsonEncode({'type': 'chunk', 'content': 'The answer.'})}\n\n'
          'data: ${jsonEncode({'type': 'done', 'queryId': 'q-1'})}\n\n',
        ),
      ),
    );
    await tester.pumpAndSettle();

    final saveFuture = chatKey.currentState!.saveConversation();
    await tester.pump();

    // A second turn starts while the save's create POST is in flight.
    await tester.enterText(find.byType(TextField).first, 'late question');
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();

    gate.complete();
    await saveFuture;
    await tester.pump();

    // Only the settled first pair rode the snapshot; the late question's
    // turn was still streaming when the set was taken.
    expect(mock.createdConversations, 1);
    expect(mock.savedMessages, hasLength(2));
    expect(
      mock.savedMessages.map((m) => m['content']),
      everyElement(isNot('late question')),
    );

    await controller.close();
    await tester.pumpAndSettle();
  });

  testWidgets('a second save while one is posting creates one conversation', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final gate = Completer<void>();
    final mock = _StreamSaveMockClient(tree, controller, createGate: gate);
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
      Uint8List.fromList(
        utf8.encode(
          'data: ${jsonEncode({'type': 'chunk', 'content': 'The answer.'})}\n\n'
          'data: ${jsonEncode({'type': 'done', 'queryId': 'q-1'})}\n\n',
        ),
      ),
    );
    await tester.pumpAndSettle();

    final firstSave = chatKey.currentState!.saveConversation();
    await tester.pump();
    // The create POST is still held by the gate; the second call must
    // return on the reentrancy latch, not queue a second create.
    final secondSave = chatKey.currentState!.saveConversation();
    await tester.pump();

    expect(mock.createdConversations, 1);

    gate.complete();
    await firstSave;
    await secondSave;
    await tester.pumpAndSettle();

    expect(mock.createdConversations, 1);
    expect(mock.savedMessages, hasLength(2));
  });

  testWidgets('a save after a failed stream open persists nothing', (
    tester,
  ) async {
    // The open-failure arm (_failOpenTurn) marks the triggering question
    // with its dead bubble too — the same unit rule a mid-stream failure
    // applies (#3049): neither half is storable, so the save creates no
    // conversation and the question cannot orphan on the server.
    final mock = _OpenFailureSaveMockClient(
      tree,
      StreamController<Uint8List>(),
    );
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
    await tester.pumpAndSettle();

    await chatKey.currentState!.saveConversation();
    await tester.pump();

    expect(mock.createdConversations, 0);
    expect(mock.savedMessages, isEmpty);
  });
}

/// Answers the turn-stream route with an open stream the test drives, and
/// records every conversation create and message POST. [createGate], when
/// given, holds the conversation-create response until the test releases
/// it — the create-POST window the save's snapshot must already be
/// immune to.
class _StreamSaveMockClient extends QuickHelpTreeMockClient {
  _StreamSaveMockClient(super.tree, this.controller, {this.createGate});

  final StreamController<Uint8List> controller;
  final Completer<void>? createGate;
  final List<Map<String, dynamic>> savedMessages = [];
  int createdConversations = 0;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return http.StreamedResponse(
        controller.stream,
        200,
        headers: {'content-type': 'text/event-stream'},
      );
    }
    if (request.method == 'POST' && request.url.path.contains('/messages')) {
      savedMessages.add(
        jsonDecode((request as http.Request).body) as Map<String, dynamic>,
      );
      return httpResponseJson(<String, dynamic>{'_id': 'm-saved'}, 201);
    }
    if (request.method == 'POST' &&
        request.url.path.endsWith('/api/chat/conversations')) {
      createdConversations++;
      if (createGate != null) await createGate!.future;
      return httpResponseJson(<String, dynamic>{'_key': 'conv-new'}, 201);
    }
    return super.send(request);
  }
}

/// The save mock whose QUESTION stream never opens: the connection dies
/// before the first byte, the arm _failOpenTurn serves.
class _OpenFailureSaveMockClient extends _StreamSaveMockClient {
  _OpenFailureSaveMockClient(super.tree, super.controller);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      throw http.ClientException('connection refused');
    }
    return super.send(request);
  }
}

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
}

/// Answers the turn-stream route with an open stream the test drives, and
/// records every conversation create and message POST.
class _StreamSaveMockClient extends QuickHelpTreeMockClient {
  _StreamSaveMockClient(super.tree, this.controller);

  final StreamController<Uint8List> controller;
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
      return httpResponseJson(<String, dynamic>{'_key': 'conv-new'}, 201);
    }
    return super.send(request);
  }
}

import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chatbot_component.dart';

import '../helpers/chatbot_harness.dart';

// #3047: a restored answer's confidence caption. The conversation GET
// serves a message document with `content`, `sender`, `queryId` and
// `metadata` — the score lives under `metadata.confidence_score` (the web
// twin reads msg.metadata?.confidence_score). The restore used to read a
// top-level `confidence` the API never serves, so the caption vanished on
// every restored answer.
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

  Future<GlobalKey<ChatBotComponentState>> restore(
    WidgetTester tester,
    List<dynamic> messages,
  ) async {
    final mock = ChatbotMockClient(tree, conversationMessages: messages);
    final chatKey = GlobalKey<ChatBotComponentState>();
    mockChatbotConfigAsset(tester, config);
    await pumpChatBot(tester, mock, chatKey: chatKey);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();
    return chatKey;
  }

  testWidgets('a restored answer shows the metadata confidence', (
    tester,
  ) async {
    await restore(tester, const [
      {'sender': 'user', 'content': 'permit question'},
      {
        'sender': 'assistant',
        'content': 'A complete answer.',
        'queryId': 'q-1',
        'metadata': {'confidence_score': 0.5},
      },
    ]);

    expect(find.text('Confidence: 50.0%'), findsOneWidget);
  });

  testWidgets('a legacy top-level confidence still restores', (tester) async {
    await restore(tester, const [
      {'sender': 'user', 'content': 'permit question'},
      {
        'sender': 'assistant',
        'content': 'A legacy answer.',
        'queryId': 'q-1',
        'confidence': 0.9,
      },
    ]);

    expect(find.text('Confidence: 90.0%'), findsOneWidget);
  });
}

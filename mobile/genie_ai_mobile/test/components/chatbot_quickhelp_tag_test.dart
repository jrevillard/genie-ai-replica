import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chatbot_component.dart';
import 'package:http/http.dart' as http;

import '../helpers/chatbot_harness.dart';

// The Quick Help conversation tag, as a card press writes it into a
// SAVED conversation. The tag carries the button's identity — the id,
// and nothing else (#3383): the id is the button's ONLY identity, the
// load gate refuses an id-less or non-string-id document, and the
// retired title fallback (`id || title`, #1194) is gone. The widget-level
// fixtures are therefore gate-passing cards; the strict identity's other
// halves are pinned where they remain reachable: the accessor-level
// shapes (hand-built maps) in quick_help_scope_test.dart, and the
// legacy-conversation restore of a TITLE tag (a conversation saved by a
// pre-#3383 build) in chatbot_restored_dead_scope_test.dart. The tag is
// asserted at the HTTP boundary (the conversation-write requests the
// saves send), so the test covers the whole user path: tap, install,
// save.
void main() {
  final tree = quickHelpTreeFixture();

  // The card the test taps: no action, so a press installs the scope
  // without sending a question.
  final tappedCards = <Map<String, dynamic>>[
    {
      'id': 'births-id',
      'title': {'en': 'Births Card'},
      'category': '2',
      'serviceLabels': ['Births'],
    },
  ];

  setUp(resetChatbotTestState);
  tearDown(resetChatbotTestState);

  // The REAL bundled configuration, with the buttons replaced by the
  // card the test taps. Encoded ONCE outside the tests' fake async (an
  // asset read awaited inside testWidgets never completes — the harness
  // documents the constraint): the mock serves the same bytes for every
  // request.
  late Uint8List configBytes;

  setUpAll(() async {
    configBytes = await chatbotConfigBytesWithButtons(tappedCards);
  });

  Future<void> pumpChat(
    WidgetTester tester,
    _ConversationMockClient mock, {
    GlobalKey<ChatBotComponentState>? chatKey,
  }) {
    return pumpChatBot(tester, mock, chatKey: chatKey);
  }

  testWidgets('a card press tags the saved conversation with its id', (
    tester,
  ) async {
    final mock = _ConversationMockClient(tree);
    final chatKey = GlobalKey<ChatBotComponentState>();
    mockChatbotConfigAsset(tester, configBytes);
    await pumpChat(tester, mock, chatKey: chatKey);

    await tester.tap(find.text('Births Card'));
    await tester.pumpAndSettle();
    // The press installed the scope: the context bar carries the card's
    // title.
    expect(find.textContaining('Births Card'), findsWidgets);
    await chatKey.currentState!.saveConversation();
    await tester.pumpAndSettle();

    expect(mock.conversationTags, hasLength(1));
    expect(mock.conversationTags.single, ['births-id']);
    expect(mock.categoryIds.single, '2');
  });
}

class _ConversationMockClient extends http.BaseClient {
  _ConversationMockClient(this.tree);

  final List<dynamic> tree;

  /// The `tags` of every conversation-create request, in arrival order
  /// (each case saves its own conversation).
  final List<List<dynamic>> conversationTags = [];
  final List<dynamic> categoryIds = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final path = request.url.path;
    if (path.contains('/api/service-categories/categories')) {
      return httpResponseJson(tree, 200);
    }
    if (request.method == 'POST' && path.endsWith('/api/chat/conversations')) {
      _capture(request);
      return httpResponseJson(<String, dynamic>{'_key': 'conv-1'}, 201);
    }
    if (request.method == 'POST' && path.contains('/messages')) {
      return httpResponseJson(<String, dynamic>{}, 201);
    }
    return httpResponseJson(<String, dynamic>{}, 404);
  }

  void _capture(http.BaseRequest request) {
    final body =
        jsonDecode((request as http.Request).body) as Map<String, dynamic>;
    conversationTags.add(body['tags'] as List<dynamic>? ?? <dynamic>[]);
    categoryIds.add(body['categoryId']);
  }
}

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/sidebar/chat_folders_panel.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;

import '../helpers/chatbot_harness.dart';
import '../helpers/test_app.dart';

// #382: the folders panel's conversation rows render with NO key, so when
// the filtered list changes composition (a search narrowing, a delete)
// Flutter may reuse the previous row's Element/state for a DIFFERENT
// conversation — stale title/preview/state on a surviving row. The
// contract: every row carries a ValueKey derived from its OWN conversation
// id, so a list change retargets state by identity, not by position.
class _ConversationsMockClient extends http.BaseClient {
  _ConversationsMockClient(this.conversations);

  final List<dynamic> conversations;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'GET' &&
        request.url.path.contains('/api/chat/conversations')) {
      return httpResponseJson(<String, dynamic>{
        'conversations': conversations,
      }, 200);
    }
    if (request.method == 'GET' &&
        request.url.path.endsWith('/api/chat/folders')) {
      return httpResponseJson(<dynamic>[
        {'_key': 'folder-1', 'name': 'Work', 'isDefault': false},
      ], 200);
    }
    if (request.method == 'GET' &&
        request.url.path.contains('/api/chat/folders/folder-1')) {
      return httpResponseJson(<String, dynamic>{
        'conversations': conversations,
      }, 200);
    }
    return httpResponseJson(<String, dynamic>{}, 404);
  }
}

Future<void> pumpPanel(
  WidgetTester tester,
  http.BaseClient mock, {
  String activeTab = 'chats',
}) async {
  await tester.pumpWidget(
    ProviderScope(
      overrides: apiOverrides(mock),
      child: testAppShell(
        () => Scaffold(
          body: ChatFoldersPanel(
            activeTab: activeTab,
            userId: 'user-1',
            onOpenChat: (_) {},
          ),
        ),
      ),
    ),
  );
}

void main() {
  setUp(resetChatbotTestState);
  tearDown(resetChatbotTestState);

  testWidgets(
    'every conversation row renders under a key derived from its own id',
    (tester) async {
      await pumpPanel(
        tester,
        _ConversationsMockClient(<dynamic>[
          {
            '_id': 'conv-a',
            'title': 'Alpha',
            'lastMessage': 'hello from alpha',
            'updated': '2026-12-01T10:00:00Z',
          },
          {
            '_id': 'conv-b',
            'title': 'Beta',
            'lastMessage': 'hi from beta',
            'updated': '2026-12-02T10:00:00Z',
          },
        ]),
      );
      await tester.pumpAndSettle();

      expect(find.text('Alpha'), findsOneWidget);
      expect(find.text('Beta'), findsOneWidget);
      expect(find.byKey(const ValueKey('conv-conv-a')), findsOneWidget);
      expect(find.byKey(const ValueKey('conv-conv-b')), findsOneWidget);
    },
  );

  testWidgets(
    'a narrowing search retires the filtered-out row and keeps the survivor its own identity',
    (tester) async {
      await pumpPanel(
        tester,
        _ConversationsMockClient(<dynamic>[
          {
            '_id': 'conv-a',
            'title': 'Alpha',
            'lastMessage': 'hello from alpha',
            'updated': '2026-12-01T10:00:00Z',
          },
          {
            '_id': 'conv-b',
            'title': 'Beta',
            'lastMessage': 'hi from beta',
            'updated': '2026-12-02T10:00:00Z',
          },
        ]),
      );
      await tester.pumpAndSettle();

      await tester.enterText(find.byType(TextField).first, 'Beta');
      // past the 300ms search debounce
      await tester.pump(const Duration(milliseconds: 350));
      await tester.pumpAndSettle();

      expect(find.text('Alpha'), findsNothing);
      expect(find.byKey(const ValueKey('conv-conv-a')), findsNothing);
      expect(find.byKey(const ValueKey('conv-conv-b')), findsOneWidget);
      // scoped to the surviving row: the search box itself now holds 'Beta'
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('conv-conv-b')),
          matching: find.text('Beta'),
        ),
        findsOneWidget,
      );
    },
  );

  testWidgets('the folder-filtered list keys its rows from the same contract', (
    tester,
  ) async {
    await pumpPanel(
      tester,
      _ConversationsMockClient(<dynamic>[
        {
          '_id': 'conv-a',
          'title': 'Alpha',
          'lastMessage': 'hello from alpha',
          'updated': '2026-12-01T10:00:00Z',
        },
        {
          '_id': 'conv-b',
          'title': 'Beta',
          'lastMessage': 'hi from beta',
          'updated': '2026-12-02T10:00:00Z',
        },
      ]),
      activeTab: 'folders',
    );
    await tester.pumpAndSettle();

    // the folder grid shows first; opening the folder lands on the
    // folder-filtered ListView (the second call site)
    await tester.tap(find.text('Work'));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('conv-conv-a')), findsOneWidget);
    expect(find.byKey(const ValueKey('conv-conv-b')), findsOneWidget);
  });
}

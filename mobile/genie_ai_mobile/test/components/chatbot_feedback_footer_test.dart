import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chatbot_component.dart';
import 'package:http/http.dart' as http;
import 'package:openapi/api.dart';

import '../helpers/chatbot_harness.dart';

// #3036: the feedback button used to render on every non-user bubble. It
// falls back to the bubble id, so a bubble with no server query id (the
// welcome bubble, an in-flight placeholder, an errored answer whose id is
// the synthetic stream_<ms>) posts a non-query id and the backend rejects
// it. The button now follows the web twin's gate: it renders only when the
// message carries a real queryId. An errored answer with no query id also
// renders no footer at all.

/// The turn-stream mock: answers the stream route with [streamStatus] or
/// with the test's [controller], and serves the conversation/message
/// writes a send chains.
class _FooterStreamMockClient extends QuickHelpTreeMockClient {
  _FooterStreamMockClient(
    super.tree, {
    this.streamStatus = 200,
    this.controller,
  });

  final int streamStatus;
  final StreamController<Uint8List>? controller;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      if (streamStatus != 200) {
        return httpResponseJson(<String, dynamic>{
          'message': 'boom',
        }, streamStatus);
      }
      return http.StreamedResponse(
        controller!.stream,
        200,
        headers: {'content-type': 'text/event-stream'},
      );
    }
    // The messages route first: its path also contains the conversations
    // prefix.
    if (request.method == 'POST' && request.url.path.contains('/messages')) {
      return httpResponseJson(<String, dynamic>{'_id': 'm-saved'}, 201);
    }
    if (request.method == 'POST' &&
        request.url.path.contains('/api/chat/conversations')) {
      return httpResponseJson(<String, dynamic>{
        '_key': 'conv-new',
        '_id': 'conversations/conv-new',
      }, 201);
    }
    return super.send(request);
  }
}

/// The restore mock that records every feedback POST's path: the
/// submit-path pin reads the wire, not the widget tree — the visibility
/// pins above cannot see a regression that reintroduces the bubble-id
/// fallback.
class _FeedbackCapturingClient extends ChatbotMockClient {
  _FeedbackCapturingClient(super.tree, {super.conversationMessages});

  final List<String> feedbackPostUrls = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'POST' && request.url.path.endsWith('/feedback')) {
      feedbackPostUrls.add(request.url.path);
      return httpResponseJson(<String, dynamic>{}, 200);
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

  Uint8List frames(List<Map<String, dynamic>> list) => Uint8List.fromList(
    utf8.encode(list.map((f) => 'data: ${jsonEncode(f)}\n\n').join()),
  );

  Future<void> mount(WidgetTester tester, http.BaseClient mock) async {
    usePhoneSurface(tester);
    mockChatbotConfigAsset(tester, config);
    await pumpChatBot(
      tester,
      mock,
      httpClient: mock,
      streamBaseUrl: 'http://mock',
    );
  }

  /// Types one question and sends it. The Quick Help overlay opens by
  /// default and sits over the composer, so it is dismissed with the card
  /// tap first (the plain card installs the scope, it never auto-sends).
  Future<void> sendQuestion(WidgetTester tester, String text) async {
    if (tester.any(find.text('Births Card'))) {
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
    }
    await tester.enterText(find.byType(TextField).first, text);
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();
  }

  testWidgets('the welcome bubble offers no feedback button', (tester) async {
    final mock = _FooterStreamMockClient(tree, streamStatus: 500);
    await mount(tester, mock);

    // The welcome bubble is the transcript's opening bot bubble, and its
    // id is the local 'welcome' — there is no query to attach feedback to.
    expect(
      find.byKey(const ValueKey('message-bubble-bot-welcome')),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('feedback-footer')), findsNothing);
    expect(find.byIcon(Icons.thumb_up_alt_outlined), findsNothing);
  });

  testWidgets('a turn that never opened hides the feedback footer', (
    tester,
  ) async {
    final mock = _FooterStreamMockClient(tree, streamStatus: 500);
    await mount(tester, mock);
    await sendQuestion(tester, 'permit question');
    await tester.pumpAndSettle();

    // The failure bubble exists (its Retry proves it), and no bubble
    // offers the footer's feedback button.
    expect(find.text('Retry'), findsOneWidget);
    expect(find.byKey(const ValueKey('feedback-footer')), findsNothing);
    expect(find.byIcon(Icons.thumb_up_alt_outlined), findsNothing);
  });

  testWidgets('a mid-stream failure hides the feedback footer', (tester) async {
    final controller = StreamController<Uint8List>();
    final mock = _FooterStreamMockClient(tree, controller: controller);
    await mount(tester, mock);
    await sendQuestion(tester, 'permit question');

    controller.add(
      frames([
        {'type': 'chunk', 'content': 'partial answer'},
      ]),
    );
    // The in-flight placeholder carries no queryId yet (the done frame
    // stamps it): no thumb while the answer streams.
    await tester.pump();
    await tester.pump();
    expect(find.text('partial answer'), findsOneWidget);
    expect(find.byKey(const ValueKey('feedback-footer')), findsNothing);
    expect(find.byIcon(Icons.thumb_up_alt_outlined), findsNothing);

    controller.addError(Exception('transport died'));
    await tester.pumpAndSettle();

    expect(find.text('Retry'), findsOneWidget);
    expect(find.byKey(const ValueKey('feedback-footer')), findsNothing);
    expect(find.byIcon(Icons.thumb_up_alt_outlined), findsNothing);
  });

  testWidgets('a completed answer keeps the feedback footer', (tester) async {
    final controller = StreamController<Uint8List>();
    final mock = _FooterStreamMockClient(tree, controller: controller);
    await mount(tester, mock);
    await sendQuestion(tester, 'permit question');

    controller.add(
      frames([
        {'type': 'chunk', 'content': 'the answer'},
        {'type': 'done', 'queryId': 'q-1'},
      ]),
    );
    await tester.pumpAndSettle();

    // The positive control: the same finder the other scenarios assert
    // absent finds exactly the settled answer's footer (the welcome
    // bubble's is gone).
    expect(find.text('the answer'), findsOneWidget);
    expect(find.byKey(const ValueKey('feedback-footer')), findsOneWidget);
    expect(find.byIcon(Icons.thumb_up_alt_outlined), findsOneWidget);
  });

  testWidgets('an interrupted answer carrying a queryId keeps the footer', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final mock = _FooterStreamMockClient(tree, controller: controller);
    await mount(tester, mock);
    await sendQuestion(tester, 'permit question');

    // The turn settles with the honesty marker: errored, but with the done
    // frame's real query id. It is still rateable, so the footer stays.
    controller.add(
      frames([
        {'type': 'chunk', 'content': 'partial answer'},
        {
          'type': 'metadata',
          'source_documents': <dynamic>[],
          'confidence_score': 0.5,
          'answer_interrupted': true,
        },
        {'type': 'done', 'queryId': 'q-interrupted'},
      ]),
    );
    await tester.pumpAndSettle();

    expect(find.text('Retry'), findsOneWidget);
    expect(find.byIcon(Icons.thumb_up_alt_outlined), findsOneWidget);
  });

  /// Mounts a restored conversation carrying one assistant message built
  /// from [message] and returns after the restore settled.
  Future<void> restoreOne(
    WidgetTester tester,
    Map<String, dynamic> message,
  ) async {
    final mock = ChatbotMockClient(tree, conversationMessages: [message]);
    final chatKey = GlobalKey<ChatBotComponentState>();
    usePhoneSurface(tester);
    mockChatbotConfigAsset(tester, config);
    await pumpChatBot(tester, mock, chatKey: chatKey);
    await chatKey.currentState!.loadConversation('conv-1');
    await tester.pumpAndSettle();
  }

  testWidgets('a restored answer with a queryId offers the thumb', (
    tester,
  ) async {
    await restoreOne(tester, {
      'sender': 'assistant',
      'content': 'Restored answer',
      'queryId': 'q-restored',
      'confidence': 0.9,
    });

    expect(find.text('Restored answer'), findsOneWidget);
    expect(find.textContaining('90.0%'), findsOneWidget);
    expect(find.byIcon(Icons.thumb_up_alt_outlined), findsOneWidget);
  });

  for (final (label, blank) in [('empty', ''), ('blank-after-trim', '   ')]) {
    testWidgets('a restored answer with a $label queryId offers no thumb', (
      tester,
    ) async {
      await restoreOne(tester, {
        'sender': 'assistant',
        'content': 'Blank id answer',
        'queryId': blank,
        'confidence': 0.9,
      });

      // A blank id is not a query: the footer's facts render, the button
      // does not (so the fact assertion keeps the no-thumb one honest).
      expect(find.byKey(const ValueKey('feedback-footer')), findsOneWidget);
      expect(find.textContaining('90.0%'), findsOneWidget);
      expect(find.byIcon(Icons.thumb_up_alt_outlined), findsNothing);
    });
  }

  // Regression pin, not a fix proof: the legacy record keeps its facts and
  // never had a usable thumb.
  testWidgets(
    'a legacy restored answer without a queryId keeps its facts, no thumb',
    (tester) async {
      await restoreOne(tester, {
        'sender': 'assistant',
        'content': 'Legacy restored answer',
        'confidence': 0.9,
      });

      expect(find.text('Legacy restored answer'), findsOneWidget);
      expect(find.textContaining('90.0%'), findsOneWidget);
      expect(find.byIcon(Icons.thumb_up_alt_outlined), findsNothing);
    },
  );

  testWidgets(
    'the feedback dialog posts the message queryId, not the bubble id',
    (tester) async {
      final mock = _FeedbackCapturingClient(
        tree,
        conversationMessages: [
          {
            '_id': 'messages/msg-1',
            'sender': 'assistant',
            'content': 'Restored answer',
            'queryId': 'q-restored',
            'confidence': 0.9,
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

      await tester.tap(find.byIcon(Icons.thumb_up_alt_outlined));
      await tester.pumpAndSettle();

      // The dialog rates through its Positive thumb (which also selects the
      // 4 rating) — that is what enables the Submit button.
      await tester.tap(find.text('Positive feedback'));
      await tester.pump();
      // The dialog scrolls: on the phone surface the Submit button sits
      // below the fold, so it is scrolled into view before the tap.
      await tester.ensureVisible(find.text('Submit'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Submit'));
      await tester.pumpAndSettle();

      // The POST's target is the message's server query id. The bubble id
      // fallback (the synthetic stream_<ms>, the message key, the
      // timestamp) must never appear on this wire.
      expect(mock.feedbackPostUrls, ['/api/queries/q-restored/feedback']);
    },
  );
}

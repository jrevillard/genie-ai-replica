import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

import '../helpers/chatbot_harness.dart';

// #3036: the confidence/feedback footer used to render on every non-user
// bubble, errored answers included. An errored answer carries no queryId
// (its id is the synthetic stream_<ms>), so the feedback button could only
// post a non-query id and the backend rejected it. The footer now follows
// the web twin's gate: no footer on an errored answer.

/// The turn-stream mock: answers the stream route with [streamStatus] or
/// with the test's [controller], and serves the conversation/message
/// writes a send chains.
class _FooterStreamMockClient extends QuickHelpTreeMockClient {
  _FooterStreamMockClient(super.tree, {this.streamStatus = 200, this.controller});

  final int streamStatus;
  final StreamController<Uint8List>? controller;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      if (streamStatus != 200) {
        return httpResponseJson(<String, dynamic>{'message': 'boom'}, streamStatus);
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
  /// The bubble container of the bot message that holds [child]. The
  /// welcome bubble is another bot bubble carrying the same footer, so an
  /// unscoped icon finder would count its thumb too.
  Finder botBubbleHolding(Finder child) => find
      .ancestor(
        of: child,
        matching: find.byWidgetPredicate(
          (w) =>
              w.key is ValueKey<String> &&
              (w.key! as ValueKey<String>).value.startsWith(
                'message-bubble-bot-',
              ),
        ),
      )
      .first;

  Future<void> sendQuestion(WidgetTester tester, String text) async {
    if (tester.any(find.text('Births Card'))) {
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
    }
    await tester.enterText(find.byType(TextField).first, text);
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();
  }

  testWidgets(
    'a turn that never opened hides the feedback footer',
    (tester) async {
      final mock = _FooterStreamMockClient(tree, streamStatus: 500);
      await mount(tester, mock);
      await sendQuestion(tester, 'permit question');
      await tester.pumpAndSettle();

      // The failure bubble exists (its Retry proves it), and the footer's
      // feedback button is not offered on it.
      final bubble = botBubbleHolding(find.text('Retry'));
      expect(
        find.descendant(
          of: bubble,
          matching: find.byIcon(Icons.thumb_up_alt_outlined),
        ),
        findsNothing,
      );
    },
  );

  testWidgets('a mid-stream failure hides the feedback footer', (
    tester,
  ) async {
    final controller = StreamController<Uint8List>();
    final mock = _FooterStreamMockClient(tree, controller: controller);
    await mount(tester, mock);
    await sendQuestion(tester, 'permit question');

    controller.add(
      frames([
        {'type': 'chunk', 'content': 'partial answer'},
      ]),
    );
    controller.addError(Exception('transport died'));
    await tester.pumpAndSettle();

    expect(find.text('partial answer'), findsOneWidget);
    final bubble = botBubbleHolding(find.text('Retry'));
    expect(
      find.descendant(
        of: bubble,
        matching: find.byIcon(Icons.thumb_up_alt_outlined),
      ),
      findsNothing,
    );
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

    // The positive control: the same finder the failure scenarios assert
    // absent does find the footer on a settled answer.
    final bubble = botBubbleHolding(find.text('the answer'));
    expect(
      find.descendant(
        of: bubble,
        matching: find.byIcon(Icons.thumb_up_alt_outlined),
      ),
      findsOneWidget,
    );
  });
}

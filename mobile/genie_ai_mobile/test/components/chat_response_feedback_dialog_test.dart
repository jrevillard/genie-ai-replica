import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chat_response_feedback_dialog.dart';

import '../helpers/chatbot_harness.dart';
import '../helpers/test_app.dart';

// #3048: the dialog used to pop right after firing the async submit, so a
// refused or failed submission showed its toast over a closed dialog and
// the rating and comment were gone. It now awaits the outcome and only
// closes on an accepted submit.
void main() {
  setUp(resetChatbotTestState);
  tearDown(resetChatbotTestState);

  Future<void> openDialog(
    WidgetTester tester,
    Future<bool> Function(Map<String, dynamic>) onSubmit,
  ) async {
    // The dialog is wide and tall (700 max width, a full form): the default
    // 800x600 test surface clips the Submit row out of hit range.
    tester.view.physicalSize = const Size(1200, 2000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      testApp(
        Builder(
          builder: (context) => ElevatedButton(
            onPressed: () => showDialog<void>(
              context: context,
              builder: (_) => ChatResponseFeedbackDialog(
                message: const {'id': 'm-1', 'content': 'The answer.'},
                onSubmit: onSubmit,
              ),
            ),
            child: const Text('open'),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
  }

  testWidgets('a refused submit keeps the dialog and its input', (
    tester,
  ) async {
    final submissions = <Map<String, dynamic>>[];
    await openDialog(tester, (data) async {
      submissions.add(data);
      return false;
    });

    await tester.enterText(find.byType(TextField), 'my comment');
    await tester.tap(find.text('4'));
    await tester.pump();
    await tester.tap(find.text('Submit'));
    await tester.pumpAndSettle();

    expect(submissions, hasLength(1));
    expect(submissions.single['rating'], 4);
    expect(submissions.single['text'], 'my comment');
    expect(find.byType(ChatResponseFeedbackDialog), findsOneWidget);
    expect(find.text('my comment'), findsOneWidget);

    // The submit is available again: the second tap sends the same input.
    await tester.tap(find.text('Submit'));
    await tester.pumpAndSettle();
    expect(submissions, hasLength(2));
    expect(submissions.last['text'], 'my comment');
  });

  testWidgets('an accepted submit closes the dialog', (tester) async {
    await openDialog(tester, (data) async => true);

    await tester.tap(find.text('4'));
    await tester.pump();
    await tester.tap(find.text('Submit'));
    await tester.pumpAndSettle();

    expect(find.byType(ChatResponseFeedbackDialog), findsNothing);
  });
}

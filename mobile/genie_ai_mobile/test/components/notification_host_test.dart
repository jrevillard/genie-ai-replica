import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/shared/notification_host.dart';
import 'package:genie_ai_mobile/services/notification_service.dart';

// The one consumer surface of NotificationService's events: every producer
// in the app (chat stream failures, pause-decision reasons, save/export
// outcomes) is inert unless a mounted host draws the events.

void main() {
  tearDown(NotificationService.resetForTesting);

  Future<void> pumpHost(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: NotificationHost(child: Scaffold(body: SizedBox.shrink())),
      ),
    );
  }

  testWidgets('a success event reaches the screen', (tester) async {
    await pumpHost(tester);

    NotificationService.success('Chat saved');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(find.text('Chat saved'), findsOneWidget);
  });

  testWidgets('an error event reaches the screen with its type', (
    tester,
  ) async {
    await pumpHost(tester);

    NotificationService.error('Upload failed');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(find.text('Upload failed'), findsOneWidget);
    expect(find.byKey(const ValueKey('notification-error')), findsOneWidget);
  });

  testWidgets('a newer event replaces the shown one', (tester) async {
    await pumpHost(tester);

    NotificationService.info('First');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    NotificationService.warning('Second');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(find.text('First'), findsNothing);
    expect(find.text('Second'), findsOneWidget);
  });
}

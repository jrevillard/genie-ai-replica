import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/main.dart';
import 'package:genie_ai_mobile/services/connectivity_service.dart';
import 'package:genie_ai_mobile/services/genie_ai_config.dart';
import 'package:http/http.dart' as http;

import 'helpers/chatbot_harness.dart';
import 'helpers/test_app.dart';

// The binder tabs' own gesture (#1677): the tabs overlay MainScreen's
// body Stack, and their onTap resolved the Scaffold through the BUILD
// context — the Scaffold's ANCESTOR — so Scaffold.of never found it and
// every tap threw ("Scaffold.of() called with a context that does not
// contain a Scaffold"). The drawers stayed reachable only through the
// edge swipe, which is why the dead path went unnoticed. This file taps
// the real tabs and asserts the drawers they are for actually open.

/// The REAL bundled configuration with NO Quick Help buttons: the
/// chatbot still loads a config, but nothing here depends on its labels.
late Uint8List configBytes;

Future<void> pumpMainScreen(WidgetTester tester, http.BaseClient mock) async {
  mockChatbotConfigAsset(
    tester,
    configBytes,
    extraAssets: {
      // The navbar's branding icon: an unserved asset throws in the test
      // binding instead of degrading.
      GenieAiConfig.iconPath:
          '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"/>',
    },
  );
  await tester.pumpWidget(
    ProviderScope(
      overrides: apiOverrides(mock),
      child: testAppShell(
        () => MainScreen(
          user: const {'id': 'user-1'},
          isDarkMode: false,
          toggleTheme: () {},
          onLogout: () {},
          httpClient: null,
          streamBaseUrl: null,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  setUpAll(() async {
    configBytes = await chatbotConfigBytesWithButtons(<Map<String, dynamic>>[]);
  });

  setUp(() {
    resetChatbotTestState();
    ConnectivityService.resetForTesting();
  });

  tearDown(() {
    resetChatbotTestState();
    ConnectivityService.resetForTesting();
  });

  testWidgets('the left binder tab opens the sidebar drawer', (tester) async {
    await pumpMainScreen(
      tester,
      QuickHelpTreeMockClient(quickHelpTreeFixture()),
    );

    final scaffold = tester.state<ScaffoldState>(find.byType(Scaffold).first);
    expect(scaffold.isDrawerOpen, isFalse);

    // The left tab is the only chevron_right in the chrome (12px, inside
    // the 10x60 tab at the screen's left edge).
    await tester.tap(find.byIcon(Icons.chevron_right));
    await tester.pumpAndSettle();

    expect(scaffold.isDrawerOpen, isTrue);
  });

  testWidgets('the right binder tab opens the end drawer', (tester) async {
    await pumpMainScreen(
      tester,
      QuickHelpTreeMockClient(quickHelpTreeFixture()),
    );

    final scaffold = tester.state<ScaffoldState>(find.byType(Scaffold).first);
    expect(scaffold.isEndDrawerOpen, isFalse);

    await tester.tap(find.byIcon(Icons.chevron_left));
    await tester.pumpAndSettle();

    expect(scaffold.isEndDrawerOpen, isTrue);
  });
}

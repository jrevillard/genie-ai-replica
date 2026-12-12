import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/okf/concept_browser_controller.dart';
import 'package:genie_ai_mobile/okf/concept_browser_repository.dart';
import 'package:genie_ai_mobile/okf/concept_browser_screen.dart';
import 'package:genie_ai_mobile/utils/theme_manager.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';

import 'helpers/browser_fakes.dart';

class _FakePathProviderPlatform extends PathProviderPlatform {
  final String documentsPath;
  _FakePathProviderPlatform(this.documentsPath);

  @override
  Future<String?> getApplicationDocumentsPath() async => documentsPath;
}

/// #2595 — the translation fallback notice renders off the controller's
/// sticky flag (the flag's logic is the controller suite's; this pins the
/// rendering contract: armed → the notice, clear → silent).
void main() {
  late FakeConceptBrowserRepository fake;
  late ProviderContainer container;
  late Directory docsDir;

  setUpAll(() async {
    docsDir = await Directory.systemTemp.createTemp('okf-browser-tr-test');
    PathProviderPlatform.instance = _FakePathProviderPlatform(docsDir.path);
  });

  tearDownAll(() async {
    try {
      await docsDir.delete(recursive: true);
    } on FileSystemException catch (_) {}
  });

  setUp(() {
    fake = FakeConceptBrowserRepository();
    container = ProviderContainer(
      overrides: [conceptBrowserRepositoryProvider.overrideWithValue(fake)],
    );
    addTearDown(container.dispose);
    final tm = ThemeManager();
    tm.setTheme('light');
    tm.setFontSize(50.0);
    tm.setConfiguration({});
  });

  Future<void> pumpBrowser(WidgetTester tester) async {
    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        // NoSplash: the same host GPU flake the main screen suite documents.
        child: MaterialApp(
          theme: ThemeData(splashFactory: NoSplash.splashFactory),
          home: ConceptBrowserScreen(repoId: 'repo-a'),
        ),
      ),
    );
    await tester.pump();
  }

  testWidgets(
    'the translation fallback notice renders armed and stays silent clear',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
      await pumpBrowser(tester);
      expect(
        find.byKey(const ValueKey('okf-browser-translation-fallback')),
        findsNothing,
      );
      // Arm the sticky flag directly (the controller suite owns its logic).
      final notifier = container.read(
        conceptBrowserControllerProvider.notifier,
      );
      notifier.state = notifier.state.copyWith(translationFailed: true);
      await tester.pump();
      expect(
        find.byKey(const ValueKey('okf-browser-translation-fallback')),
        findsOneWidget,
      );
    },
  );
}

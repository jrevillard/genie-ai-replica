import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/services/genie_ai_config.dart';

import '../helpers/chatbot_harness.dart';

// The widget reads the RUNTIME configuration when one was adopted at
// startup (#1211), not the bundled asset: the deployment's Quick Help
// cards, welcome message and theme reach the installed app at its next
// start. The widget never fetches; it reads what the startup adopted —
// the adoption test is the load having SUCCEEDED (isLoaded), so an
// adopted EMPTY document (a bare deployment) is honoured too — and it
// falls back to the bundled asset only when nothing was adopted (the
// offline start / both-sources-failed case).
void main() {
  final tree = quickHelpTreeFixture();

  setUp(resetChatbotTestState);
  tearDown(() {
    resetChatbotTestState();
    GenieAiConfig.reset();
  });

  testWidgets('the grid shows the runtime cards over the bundled ones', (
    tester,
  ) async {
    // Through the REAL adoption path: the startup fetch pinned to the
    // served document, load() adopting it (the widget's gate is
    // isLoaded — the adoption, not the map's emptiness).
    GenieAiConfig.fetchRuntimeConfig = () async => jsonEncode(<String, dynamic>{
      'features': {
        'chat': {
          'welcomeMessage': {'en': 'Runtime welcome'},
          'quickHelp': {
            'buttons': [
              {
                'id': 'runtime-card',
                'title': {'en': 'Runtime Only'},
                'category': '2',
                'serviceLabels': ['Births'],
              },
            ],
          },
        },
      },
    });
    await GenieAiConfig.load();
    final mock = QuickHelpTreeMockClient(tree);
    // The bundled asset answers with NO cards: only the runtime map
    // can put the card on the grid. (The bytes are built inline: an
    // asset read awaited inside testWidgets' fake async never
    // completes — the harness reads the real file in setUpAll.)
    final bundledBytes = Uint8List.fromList(
      utf8.encode(
        jsonEncode(<String, dynamic>{
          'features': {
            'chat': {
              'quickHelp': {'buttons': []},
            },
          },
        }),
      ),
    );
    mockChatbotConfigAsset(tester, bundledBytes);
    await pumpChatBot(tester, mock);

    expect(find.text('Runtime Only'), findsOneWidget);
  });

  testWidgets('the configured greeting renders through a config outage', (
    tester,
  ) async {
    // The welcome message the app shows comes from the ADOPTED runtime
    // document (#1211): even when the widget's own config ASSET read
    // fails (every asset read fails here — the pre-#1211 widget read
    // the asset only, and an outage showed the built-in greeting
    // forever), the configured greeting renders. The one-frame mount
    // flash the `?? GenieAiConfig.config` fallback also removes is
    // below pump granularity — with the isLoaded gate the widget's own
    // mount read of an adopted document needs no asset — so this test
    // discriminates on the OUTAGE: red whenever neither path reaches
    // the adopted document, green with the fix.
    GenieAiConfig.fetchRuntimeConfig = () async => jsonEncode(<String, dynamic>{
      'features': {
        'chat': {
          'welcomeMessage': {'en': 'Runtime welcome'},
          'quickHelp': {'buttons': []},
        },
      },
    });
    await GenieAiConfig.load();
    tester.binding.defaultBinaryMessenger.setMockMessageHandler(
      'flutter/assets',
      (ByteData? message) async => null, // every asset read fails
    );
    rootBundle.evict('assets/config/genie-ai-config.json');
    final mock = QuickHelpTreeMockClient(tree);
    await pumpChatBot(tester, mock);

    expect(find.text('Runtime welcome'), findsOneWidget);
  });

  testWidgets(
    'an adopted empty document keeps the bundled cards off the grid',
    (tester) async {
      // A bare deployment: the startup load SUCCEEDED on a served '{}'.
      // The adoption test is isLoaded, not the map's emptiness — the
      // bundled cards the APK ships must not resurface behind an adopted
      // empty document. (Under the pre-review isNotEmpty gate this
      // scenario read the bundled asset, and this test failed.)
      GenieAiConfig.fetchRuntimeConfig = () async => '{}';
      await GenieAiConfig.load();
      final configBytes = Uint8List.fromList(
        utf8.encode(
          jsonEncode(<String, dynamic>{
            'features': {
              'chat': {
                'quickHelp': {
                  'buttons': [
                    {
                      'id': 'bundled-card',
                      'title': {'en': 'Bundled Only'},
                      'category': '2',
                      'serviceLabels': ['Births'],
                    },
                  ],
                },
              },
            },
          }),
        ),
      );
      mockChatbotConfigAsset(tester, configBytes);
      final mock = QuickHelpTreeMockClient(tree);
      await pumpChatBot(tester, mock);

      expect(find.text('Bundled Only'), findsNothing);
    },
  );

  testWidgets('a not-adopted startup reads the bundled asset as before', (
    tester,
  ) async {
    // The offline start: the startup load adopted NOTHING (both
    // sources failed — the suite-level statics are untouched here), and
    // the widget falls back to the bundled copy (the harness serves it
    // over the asset channel — the pre-#1211 behaviour, unchanged).
    // The bytes are built inline for the fake-async reason above.
    final configBytes = Uint8List.fromList(
      utf8.encode(
        jsonEncode(<String, dynamic>{
          'features': {
            'chat': {
              'quickHelp': {
                'buttons': [
                  {
                    'id': 'bundled-card',
                    'title': {'en': 'Bundled Only'},
                    'category': '2',
                    'serviceLabels': ['Births'],
                  },
                ],
              },
            },
          },
        }),
      ),
    );
    final mock = QuickHelpTreeMockClient(tree);
    mockChatbotConfigAsset(tester, configBytes);
    await pumpChatBot(tester, mock);

    expect(find.text('Bundled Only'), findsOneWidget);
  });
}

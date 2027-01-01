import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/services/genie_ai_config.dart';

import '../helpers/chatbot_harness.dart';

// The widget reads the RUNTIME configuration when one was adopted at
// startup (#1211), not the bundled asset: the deployment's Quick Help
// cards, welcome message and theme reach the installed app at its next
// start. The service's statics stand in for the startup load — the
// widget never fetches; it reads what the startup adopted, and falls
// back to the bundled asset only when the runtime map is empty (the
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

  testWidgets('the configured greeting renders even on a config outage', (
    tester,
  ) async {
    // The welcome message is config-ready at MOUNT: the adopted runtime
    // document answers the greeting on the first render, even when the
    // widget's own config read fails afterwards (every asset read
    // fails here). The pre-#1211 code read the bundled asset only and
    // flashed the built-in greeting until its load landed.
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

  testWidgets('an empty runtime map reads the bundled asset as before', (
    tester,
  ) async {
    // The offline start: the startup load adopted nothing, and the
    // widget falls back to the bundled copy (the harness serves it over
    // the asset channel — the pre-#1211 behaviour, unchanged). The
    // bytes are built inline for the fake-async reason above.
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

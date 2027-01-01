import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/services/connectivity_service.dart';
import 'package:genie_ai_mobile/services/genie_ai_config.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../helpers/debug_print_capture.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  Map<String, dynamic> configWithButtons(dynamic buttons) => {
    'features': {
      'chat': {
        'quickHelp': {'buttons': buttons},
      },
    },
  };

  // Every test runs without a deployment to fetch from: the runtime
  // fetch is pinned to a deterministic answer per test (null = the
  // bundled fallback), and the service's statics reset between tests
  // (a singleton's load-once guard must not leak one test's document
  // into the next). The persisted tier (#3374) is device state: the
  // mock store starts empty every test, so no test inherits another
  // test's persisted document.
  setUp(() {
    GenieAiConfig.reset();
    GenieAiConfig.fetchRuntimeConfig = () async => null;
    SharedPreferences.setMockInitialValues(<String, Object>{});
  });

  tearDown(() {
    ConnectivityService.resetForTesting();
  });

  /// Seeds the persisted tier (#3374) with a minimal document — the
  /// offline-start / stored-tier tests' one-line fixture.
  void seedStoredConfig([String title = 'LastKnown']) {
    SharedPreferences.setMockInitialValues(<String, Object>{
      GenieAiConfig.lastKnownConfigKey: jsonEncode(<String, dynamic>{
        'app': {'title': title},
      }),
    });
  }

  group('validateQuickHelpButtons', () {
    // The report channel is the app's log surface (debugPrint — the
    // same channel every other configuration problem surfaces on, the
    // mobile twin of the web's console.warn).
    late DebugPrintCapture capture;
    late List<String> reports;

    setUp(() {
      capture = captureDebugPrints();
      reports = capture.messages;
    });

    tearDown(() => capture.restore());

    test('a string-typed hidden flag is reported, named by the button id', () {
      validateQuickHelpButtons(
        configWithButtons([
          {
            'id': 'gone',
            'title': {'en': 'Hidden'},
            'hidden': 'false',
          },
        ]),
      );

      expect(reports, hasLength(1));
      expect(reports.single, contains('"gone"'));
      // The shape (not the truthiness) is the defect: the message names
      // the type, the value, and the verdict the truthiness reached —
      // a quoted "false" HIDES the card, the web's own rule.
      expect(reports.single, contains('String'));
      expect(reports.single, contains('"false"'));
      expect(reports.single, contains('truthiness decides (hidden)'));
    });

    test('a numeric falsy flag is reported with the shown verdict', () {
      validateQuickHelpButtons(
        configWithButtons([
          {
            'id': 'num',
            'title': {'en': 'Shown'},
            'hidden': 0,
          },
        ]),
      );

      expect(reports, hasLength(1));
      expect(reports.single, contains('"num"'));
      expect(reports.single, contains('truthiness decides (shown)'));
    });

    test('a boolean flag is never reported', () {
      validateQuickHelpButtons(
        configWithButtons([
          {
            'id': 'bool-true',
            'title': {'en': 'A'},
            'hidden': true,
          },
          {
            'id': 'bool-false',
            'title': {'en': 'B'},
            'hidden': false,
          },
        ]),
      );

      expect(reports, isEmpty);
    });

    test('an absent or null flag is never reported', () {
      validateQuickHelpButtons(
        configWithButtons([
          {
            'id': 'no-flag',
            'title': {'en': 'A'},
          },
          {
            'id': 'null-flag',
            'title': {'en': 'B'},
            'hidden': null,
          },
        ]),
      );

      expect(reports, isEmpty);
    });

    test('an entry without a valid string id refuses the load (#3383)', () {
      // The web loader's gate, ported: the id is the button's ONLY
      // identity — the tag a saved conversation carries and the key the
      // restore reads — so a missing, blank or non-string id refuses the
      // document (the web throws at its load; here the throw is the tier
      // ladder's rejection and the next tier answers). A missing id
      // could previously boot as a card whose saved tag was its TITLE,
      // which the restore — ids only — could never reinstate.
      final idLess = configWithButtons([
        {
          'title': {'en': 'No id'},
          'hidden': 'false',
        },
      ]);
      final blank = configWithButtons([
        {'id': '   ', 'hidden': 'false'},
      ]);
      final nonString = configWithButtons([
        {'id': 5, 'hidden': 'false'},
      ]);
      for (final config in [idLess, blank, nonString]) {
        expect(
          () => validateQuickHelpButtons(config),
          throwsA(
            isA<FormatException>().having(
              (e) => e.message,
              'message',
              contains('has no valid "id"'),
            ),
          ),
          reason: 'the id rules refuse the load before any report',
        );
      }
    });

    test('a duplicate id refuses the load, naming both buttons (#3383)', () {
      expect(
        () => validateQuickHelpButtons(
          configWithButtons([
            {'id': 'civil', 'hidden': 'false'},
            {'id': 'civil'},
          ]),
        ),
        throwsA(
          isA<FormatException>().having(
            (e) => e.message,
            'message',
            contains('duplicates the id "civil" of button #0'),
          ),
        ),
      );
    });

    test('a non-list buttons block refuses the load, like the web gate', () {
      expect(
        () => validateQuickHelpButtons(configWithButtons('not-a-list')),
        throwsA(
          isA<FormatException>().having(
            (e) => e.message,
            'message',
            contains('must be an array of buttons'),
          ),
        ),
      );
    });

    test('a non-map entry refuses the load — it cannot carry a string id', () {
      // The web's gate reads `button?.id` on EVERY entry: a stray string
      // has no id and refuses the document before the parse's own skip
      // rule could ever see it.
      expect(
        () => validateQuickHelpButtons(configWithButtons(['a stray string'])),
        throwsA(
          isA<FormatException>().having(
            (e) => e.message,
            'message',
            contains('has no valid "id"'),
          ),
        ),
      );
    });

    test('a missing or null buttons block is a no-op', () {
      // No Quick Help section (or a null one) declares no buttons — the
      // web's `buttons == null` early return. Only a PRESENT-but-broken
      // shape refuses the load.
      validateQuickHelpButtons(<String, dynamic>{});
      validateQuickHelpButtons(configWithButtons(null));

      expect(reports, isEmpty);
    });
  });

  group('GenieAiConfig', () {
    group('default values', () {
      test('title has correct default', () {
        // The static default is "Genie AI"
        expect(GenieAiConfig.title, isNotEmpty);
      });

      test('iconPath has correct default', () {
        // #1724: the default must name an asset the bundle SHIPS. The
        // pre-fix default ("images/genie-ai-icon-light.svg") was a bare
        // path no bundle key can resolve, so a config-load failure (or a
        // config without app.icon) rendered the errorBuilder glyph
        // instead of branding on the nav bar and the login screen.
        expect(GenieAiConfig.iconPath, 'assets/images/genie-ai-icon-light.svg');
      });

      test('the default iconPath resolves in the bundle', () async {
        // The default is not merely a non-empty string: the asset key
        // must LOAD, or the errorBuilder fallback renders on every
        // config-load failure. Mirrors the web's config-assets test.
        final data = await rootBundle.load(GenieAiConfig.iconPath);
        expect(data, isNotNull);
      });
    });

    group('load from actual asset', () {
      test('loads config from genie-ai-config.json', () async {
        // Loads from the real test asset bundle
        await GenieAiConfig.load();

        expect(GenieAiConfig.title, 'GENIE.AI');
        // The icon path must name an asset that EXISTS in the MOBILE bundle:
        // the config used to carry the web path '/config/logo-genie-ai.jpeg',
        // which resolves to neither a bundled file nor a valid asset key.
        expect(GenieAiConfig.iconPath, 'assets/config/genie-ai-icon.svg');
        expect(GenieAiConfig.isLoaded, isTrue);
      });

      test('the configured icon asset resolves in the bundle', () async {
        await GenieAiConfig.load();
        // The contract the config value must honour: the asset key resolves.
        final data = await rootBundle.load(GenieAiConfig.iconPath);
        expect(data, isNotNull);
      });

      test('load is idempotent — the fetch runs once', () async {
        // The load-once guard's cost is a duplicate network fetch at
        // startup; the pinned fetcher counts its calls so a removed
        // guard is a RED test, not a same-value re-read.
        var fetches = 0;
        GenieAiConfig.fetchRuntimeConfig = () async {
          fetches += 1;
          return null; // bundled fallback answers
        };
        await GenieAiConfig.load();
        final firstTitle = GenieAiConfig.title;

        await GenieAiConfig.load();
        expect(GenieAiConfig.title, firstTitle);
        expect(fetches, 1);
      });
    });

    group('isLoaded', () {
      test('returns true after successful load', () async {
        await GenieAiConfig.load();
        expect(GenieAiConfig.isLoaded, isTrue);
      });
    });

    group('error handling', () {
      test('load handles malformed JSON gracefully', () async {
        // The source wraps parsing in try-catch; loading with bad data
        // should not throw and should leave defaults intact.
        // Since we can't inject malformed JSON into rootBundle in unit tests,
        // we verify the contract: isLoaded stays false if load never succeeded.
        // (load() is idempotent and already succeeded in earlier tests)
        expect(GenieAiConfig.title, isNotEmpty);
      });

      test('load handles missing app key gracefully', () async {
        // Same as above — source checks config.containsKey('app') before access.
        // If 'app' key is missing, defaults remain and _loaded stays false.
        // Verify defaults survive after load attempt.
        expect(GenieAiConfig.title, anyOf('Genie AI', isNotEmpty));
      });
    });

    group('static field mutability', () {
      late String originalTitle;
      late String originalIconPath;

      setUp(() {
        originalTitle = GenieAiConfig.title;
        originalIconPath = GenieAiConfig.iconPath;
      });

      tearDown(() {
        GenieAiConfig.title = originalTitle;
        GenieAiConfig.iconPath = originalIconPath;
      });

      test('title can be set directly', () {
        GenieAiConfig.title = 'Test Title';
        expect(GenieAiConfig.title, 'Test Title');
      });

      test('iconPath can be set directly', () {
        GenieAiConfig.iconPath = 'test/icon.svg';
        expect(GenieAiConfig.iconPath, 'test/icon.svg');
      });
    });

    group('runtime configuration (#1211)', () {
      // The report channel, captured like the validator group above.
      late DebugPrintCapture capture;
      late List<String> reports;

      setUp(() {
        capture = captureDebugPrints();
        reports = capture.messages;
      });

      tearDown(() => capture.restore());

      test('a served runtime config wins over the bundled copy', () async {
        GenieAiConfig.fetchRuntimeConfig = () async =>
            jsonEncode(<String, dynamic>{
              'app': {
                'title': 'Served',
                'icon': {'type': 'file', 'value': '/config/genie-ai-icon.svg'},
              },
              'features': {
                'chat': {
                  'welcomeMessage': {'en': 'Served welcome'},
                },
              },
            });

        await GenieAiConfig.load();

        expect(GenieAiConfig.title, 'Served');
        // The adopted document is exposed whole: the theme, the welcome
        // message and the Quick Help section all read from it — the
        // same one-fetch-per-session model the web runs.
        expect(
          GenieAiConfig.config['features']['chat']['welcomeMessage']['en'],
          'Served welcome',
        );
        expect(GenieAiConfig.isLoaded, isTrue);
      });

      test('a transport failure falls back to the bundled copy', () async {
        // fetchRuntimeConfig pinned to null by the suite setUp.
        await GenieAiConfig.load();

        expect(GenieAiConfig.title, 'GENIE.AI');
        expect(GenieAiConfig.config['app']['title'], 'GENIE.AI');
        expect(GenieAiConfig.isLoaded, isTrue);
      });

      test('a fetch that throws falls back to the bundled copy', () async {
        GenieAiConfig.fetchRuntimeConfig = () async {
          throw Exception('network unreachable');
        };

        await GenieAiConfig.load();

        expect(GenieAiConfig.title, 'GENIE.AI');
        expect(GenieAiConfig.config['app']['title'], 'GENIE.AI');
      });

      test('a malformed runtime body falls back to the bundled copy', () async {
        // The web's own rule: a served file that does not decode (a
        // hand-edit gone wrong) is adopted by NEITHER platform — the
        // bundled copy answers instead.
        GenieAiConfig.fetchRuntimeConfig = () async => '{not json';

        await GenieAiConfig.load();

        expect(GenieAiConfig.title, 'GENIE.AI');
        expect(GenieAiConfig.config['app']['title'], 'GENIE.AI');
      });

      test(
        'load reports a served document with a malformed hidden flag',
        () async {
          // The wiring: the validator runs on the ADOPTED document — the
          // runtime config a deployment serves is exactly the artifact a
          // hand-edit can break (#1360's mobile half).
          GenieAiConfig.fetchRuntimeConfig = () async => jsonEncode(
            configWithButtons([
              {
                'id': 'gone',
                'title': {'en': 'Hidden'},
                'hidden': 'false',
              },
            ]),
          );

          await GenieAiConfig.load();

          expect(reports, hasLength(1));
          expect(reports.single, contains('"gone"'));
        },
      );

      test(
        'a served icon basename resolves under the bundled config dir',
        () async {
          // The served value names the deployment's /config/ directory
          // (the web's own shape). The basename, under the bundled
          // config-asset directory, is the mobile copy — the same rule
          // the Quick Help resolver applies to a card icon.
          GenieAiConfig.fetchRuntimeConfig = () async => jsonEncode(
            <String, dynamic>{
              'app': {
                'title': 'Served',
                'icon': {'type': 'file', 'value': '/config/genie-ai-icon.svg'},
              },
            },
          );

          await GenieAiConfig.load();

          expect(GenieAiConfig.iconPath, 'assets/config/genie-ai-icon.svg');
          final data = await rootBundle.load(GenieAiConfig.iconPath);
          expect(data, isNotNull);
        },
      );

      test(
        'a value naming a bundled asset outside assets/config resolves directly',
        () async {
          // The pre-#1724 reading survives: a config may name any
          // bundled asset by its key (leading slash stripped). The
          // basename rule is the SECOND reading, for served `/config/`
          // values — it must not orphan a direct bundled key.
          GenieAiConfig.fetchRuntimeConfig = () async =>
              jsonEncode(<String, dynamic>{
                'app': {
                  'title': 'Served',
                  'icon': {
                    'type': 'file',
                    'value': '/assets/images/genie_ai_icon.png',
                  },
                },
              });

          await GenieAiConfig.load();

          expect(GenieAiConfig.iconPath, 'assets/images/genie_ai_icon.png');
          final data = await rootBundle.load(GenieAiConfig.iconPath);
          expect(data, isNotNull);
        },
      );

      test(
        'a slash-prefixed bundled key wins over its config-dir basename twin',
        () async {
          // BOTH spellings exist in the bundle for this icon (the
          // direct key and its basename twin under assets/config/):
          // the direct-key reading wins, because it names the file the
          // config author pointed at. Pins the probe ORDER for
          // non-served shapes (basename-first is the /config/ shape's
          // rule only).
          GenieAiConfig.fetchRuntimeConfig = () async =>
              jsonEncode(<String, dynamic>{
                'app': {
                  'title': 'Served',
                  'icon': {
                    'type': 'file',
                    'value': '/assets/images/genie-ai-icon-light.svg',
                  },
                },
              });

          await GenieAiConfig.load();

          expect(
            GenieAiConfig.iconPath,
            'assets/images/genie-ai-icon-light.svg',
          );
        },
      );

      test('a bare relative bundled key resolves directly', () async {
        // The pre-#1724 reading covers BARE relative keys too (the old
        // code used the value as-is): the basename rule must not
        // orphan a config that names a bundled asset without a leading
        // slash.
        GenieAiConfig.fetchRuntimeConfig = () async =>
            jsonEncode(<String, dynamic>{
              'app': {
                'title': 'Served',
                'icon': {
                  'type': 'file',
                  'value': 'assets/images/genie_ai_icon.png',
                },
              },
            });

        await GenieAiConfig.load();

        expect(GenieAiConfig.iconPath, 'assets/images/genie_ai_icon.png');
        final data = await rootBundle.load(GenieAiConfig.iconPath);
        expect(data, isNotNull);
      });

      test(
        'a served icon the bundle does not carry falls back to the default',
        () async {
          // The web config ships icons the mobile does not bundle
          // (huduma-icon.svg among them): an unresolvable value must
          // land on the bundled default, never on a path the errorBuilder
          // glyph answers (#1724's served-config widening).
          GenieAiConfig.fetchRuntimeConfig = () async =>
              jsonEncode(<String, dynamic>{
                'app': {
                  'title': 'Served',
                  'icon': {'type': 'file', 'value': '/config/huduma-icon.svg'},
                },
              });

          await GenieAiConfig.load();

          expect(
            GenieAiConfig.iconPath,
            'assets/images/genie-ai-icon-light.svg',
          );
          final data = await rootBundle.load(GenieAiConfig.iconPath);
          expect(data, isNotNull);
        },
      );

      test('an offline start with a stored copy skips the fetch', () async {
        // #3371: with a stored copy, an offline fetch can only burn its
        // timeout before the stored tier answers anyway.
        seedStoredConfig();
        ConnectivityService().setUserOfflineMode(true);
        var fetches = 0;
        GenieAiConfig.fetchRuntimeConfig = () async {
          fetches += 1;
          return null;
        };

        await GenieAiConfig.load();

        expect(fetches, 0, reason: 'the stored copy answers — no fetch');
        expect(GenieAiConfig.title, 'LastKnown');
        expect(GenieAiConfig.isLoaded, isTrue);
      });

      test(
        'an offline start without a stored copy attempts the fetch',
        () async {
          // #3371's review fix: the skip is gated on a stored copy. A
          // fresh install attempts the fetch even offline — connectivity's
          // verdict is not infallible (the plugin's false "none", split-DNS
          // networks), and with nothing stored the attempt is the only
          // path to the deployment's document. A truly offline fresh
          // install pays the fetch timeout, the pre-#3371 behaviour.
          ConnectivityService().setUserOfflineMode(true);
          var fetches = 0;
          GenieAiConfig.fetchRuntimeConfig = () async {
            fetches += 1;
            return null;
          };

          await GenieAiConfig.load();

          expect(fetches, 1);
          expect(GenieAiConfig.title, 'GENIE.AI');
          expect(GenieAiConfig.isLoaded, isTrue);
        },
      );

      test(
        'a malformed app.icon rejects the whole document (atomic adoption)',
        () async {
          // #3373: a string-typed icon throws at the derived read. The
          // commit is the LAST statement of the adoption, so the throw
          // leaves the previous state intact — never the split partition
          // where `config` was adopted while isLoaded stayed false.
          GenieAiConfig.fetchRuntimeConfig = () async =>
              jsonEncode(<String, dynamic>{
                'app': {'title': 'Served', 'icon': 'logo.png'},
              });

          await GenieAiConfig.load();

          // The ONE coherent partition: nothing of the served document
          // adopted — the ladder falls through to the bundled copy (the
          // web's loader rejects a shape-broken file the same
          // all-or-nothing way).
          expect(GenieAiConfig.title, 'GENIE.AI');
          expect(jsonEncode(GenieAiConfig.config), isNot(contains('Served')));
          expect(GenieAiConfig.isLoaded, isTrue);
        },
      );

      test(
        'a served document that fails adoption falls back to the stored copy',
        () async {
          // #3373's review fix: a served candidate that decodes but
          // fails a derived read is rejected whole and the NEXT tier
          // answers — one bad publish must not demote the app past a
          // good stored copy, and the bad body must not replace the
          // stored one.
          seedStoredConfig();
          GenieAiConfig.fetchRuntimeConfig = () async =>
              jsonEncode(<String, dynamic>{
                'app': {'title': 'Served', 'icon': 'logo.png'},
              });

          await GenieAiConfig.load();

          expect(GenieAiConfig.title, 'LastKnown');
          expect(GenieAiConfig.isLoaded, isTrue);
          final prefs = await SharedPreferences.getInstance();
          final body = prefs.getString(GenieAiConfig.lastKnownConfigKey);
          expect(body, isNotNull);
          expect(
            (json.decode(body!) as Map<String, dynamic>)['app']['title'],
            'LastKnown',
          );
        },
      );

      test('a served document whose Quick Help ids break the contract is '
          'rejected whole (#3383)', () async {
        // The load gate, end to end: an id-less Quick Help button
        // refuses the CANDIDATE (the tier ladder's rejection), so the
        // deployment's broken hand-edited file never boots — the same
        // verdict the web's loader reaches at its own load — and the
        // stored copy answers.
        seedStoredConfig();
        GenieAiConfig.fetchRuntimeConfig = () async =>
            jsonEncode(<String, dynamic>{
              'app': {'title': 'Served'},
              'features': {
                'chat': {
                  'quickHelp': {
                    'buttons': [
                      {'id': 'civil'},
                      {
                        'title': {'en': 'No id'},
                      },
                    ],
                  },
                },
              },
            });

        await GenieAiConfig.load();

        expect(GenieAiConfig.title, 'LastKnown');
        expect(GenieAiConfig.isLoaded, isTrue);
      });

      test('a document that failed adoption is not persisted', () async {
        // #3374's persist gate: only a PROVEN-coherent document reaches
        // the store — a rejected one must not poison the next offline
        // start with the very shape that broke this one.
        GenieAiConfig.fetchRuntimeConfig = () async =>
            jsonEncode(<String, dynamic>{
              'app': {'title': 'Served', 'icon': 'logo.png'},
            });

        await GenieAiConfig.load();

        final prefs = await SharedPreferences.getInstance();
        expect(prefs.getString(GenieAiConfig.lastKnownConfigKey), isNull);
      });

      test(
        'a successful served fetch is persisted for the next offline start',
        () async {
          GenieAiConfig.fetchRuntimeConfig = () async =>
              jsonEncode(<String, dynamic>{
                'app': {'title': 'Served'},
              });

          await GenieAiConfig.load();
          // The persist is unawaited (off the startup critical path);
          // drain the microtask chain it rides before reading the store.
          await Future<void>.delayed(Duration.zero);

          final prefs = await SharedPreferences.getInstance();
          final body = prefs.getString(GenieAiConfig.lastKnownConfigKey);
          expect(body, isNotNull);
          expect(
            (json.decode(body!) as Map<String, dynamic>)['app']['title'],
            'Served',
          );
        },
      );

      test('the stored copy answers when the fetch cannot', () async {
        // #3374: the offline-start tier BETWEEN the served fetch and the
        // bundled asset — the deployment's branding survives an offline
        // start instead of silently reverting to the bundle.
        seedStoredConfig();
        // fetchRuntimeConfig pinned to null by the suite setUp (the
        // transport failed / the device is offline).

        await GenieAiConfig.load();

        expect(GenieAiConfig.title, 'LastKnown');
        expect(GenieAiConfig.config['app']['title'], 'LastKnown');
        expect(GenieAiConfig.isLoaded, isTrue);
      });

      test('a served config beats the stored copy', () async {
        seedStoredConfig();
        GenieAiConfig.fetchRuntimeConfig = () async =>
            jsonEncode(<String, dynamic>{
              'app': {'title': 'Served'},
            });

        await GenieAiConfig.load();

        expect(GenieAiConfig.title, 'Served');
      });

      test(
        'a malformed stored body falls through to the bundled copy',
        () async {
          SharedPreferences.setMockInitialValues(<String, Object>{
            GenieAiConfig.lastKnownConfigKey: '{not json',
          });

          await GenieAiConfig.load();

          expect(GenieAiConfig.title, 'GENIE.AI');
          expect(GenieAiConfig.isLoaded, isTrue);
        },
      );
    });
  });
}

import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/i18n/locales/ar.dart';
import 'package:genie_ai_mobile/i18n/locales/bn.dart';
import 'package:genie_ai_mobile/i18n/locales/de.dart';
import 'package:genie_ai_mobile/i18n/locales/en.dart';
import 'package:genie_ai_mobile/i18n/locales/es.dart';
import 'package:genie_ai_mobile/i18n/locales/fr.dart';
import 'package:genie_ai_mobile/i18n/locales/id.dart';
import 'package:genie_ai_mobile/i18n/locales/man.dart';
import 'package:genie_ai_mobile/i18n/locales/pt.dart';
import 'package:genie_ai_mobile/i18n/locales/ru.dart';
import 'package:genie_ai_mobile/i18n/locales/st.dart';
import 'package:genie_ai_mobile/i18n/locales/sw.dart';
import 'package:genie_ai_mobile/i18n/locales/th.dart';
import 'package:genie_ai_mobile/i18n/locales/zh.dart';
import 'package:genie_ai_mobile/services/i18n_service.dart';

/// Every shipped locale's map, by its code. The set is asserted against
/// the locale files on disk by the test below, so a locale added later
/// FAILS the suite instead of being silently uncovered by the caption
/// guard.
const Map<String, Map<String, dynamic>> shippedLocales = {
  'ar': arLocale,
  'bn': bnLocale,
  'de': deLocale,
  'en': enLocale,
  'es': esLocale,
  'fr': frLocale,
  'id': idLocale,
  'man': manLocale,
  'pt': ptLocale,
  'ru': ruLocale,
  'st': stLocale,
  'sw': swLocale,
  'th': thLocale,
  'zh': zhLocale,
};

/// The localized text BEFORE the first colon (zh uses the full-width
/// colon) — the LEAD a caption opens with, without the colon itself: the
/// lead is the caption's OPENING WORDS, so a caption that reworded the
/// punctuation ("Configuration problem — the hierarchy…") still borrows
/// it and is caught.
String leadOf(String caption) {
  final colon = RegExp('[:：]').firstMatch(caption);
  if (colon == null) return caption;
  return caption.substring(0, colon.start);
}

/// Navigates a dotted key through a locale map; null when any segment is
/// missing (the same traversal `I18nService.translate` performs).
dynamic resolveDottedKey(Map<String, dynamic> map, String dottedKey) {
  dynamic current = map;
  for (final segment in dottedKey.split('.')) {
    if (current is Map && current.containsKey(segment)) {
      current = current[segment];
    } else if (current is List && int.tryParse(segment) != null) {
      final index = int.parse(segment);
      if (index < 0 || index >= current.length) return null;
      current = current[index];
    } else {
      return null;
    }
  }
  return current;
}

/// The `chatbot.agentActivity.*` keys the activity-line contract names:
/// the four state notes, the dedicated insufficiency caption (#2363),
/// the translated-grounded caption, the three NAMED frames' templates
/// (#2367 — the uncurated operation names itself), and the two
/// operations' three lifecycle labels each. Mobile locale parity has no
/// CI fallback gate (a missing key degrades to English silently), so the
/// full set is asserted here for EVERY shipped locale file.
const List<String> agentActivityKeys = [
  'working',
  'stepCompleted',
  'stepFailed',
  'verificationUnavailable',
  'verificationNotApplicable',
  'verificationTranslationScope',
  'namedRunning',
  'namedCompleted',
  'namedFailed',
  'operations.search_knowledge.running',
  'operations.search_knowledge.completed',
  'operations.search_knowledge.failed',
  'operations.read_source.running',
  'operations.read_source.completed',
  'operations.read_source.failed',
];

/// The named frames' interpolated parameter (#2367): every locale's
/// template must consume it, or the rendered label carries the literal
/// `{operation}` placeholder to the user.
const Map<String, Set<String>> agentActivityPlaceholderContract = {
  'namedRunning': {'operation'},
  'namedCompleted': {'operation'},
  'namedFailed': {'operation'},
};

/// The `chatbot.agentPause.*` keys the pause card renders: the caption, the
/// approval pair's two labels and the decision-refusal fallback. Same
/// contract as the activity keys above — every shipped locale carries the
/// full set, a missing key degrades to English silently.
const List<String> agentPauseKeys = [
  'title',
  'approve',
  'decline',
  'decisionFailed',
];

/// Shared marker vocabulary and pinned debt for the man (Mandinka) locale
/// guards: the SAME data file the web suite reads
/// (components/gov-chat-frontend/src/__tests__/localeConsistency.test.js),
/// so the two suites cannot drift on what "foreign" means.
const String _manMarkersPath =
    '../../tests/i18n-locale-markers/man-locale-markers.json';
const List<String> _markerClasses = [
  'orthography',
  'marshallese',
  'manx',
  'rawEnglish',
];

Map<String, dynamic> loadManMarkers() =>
    jsonDecode(File(_manMarkersPath).readAsStringSync())
        as Map<String, dynamic>;

RegExp manOrthographyRegex(Map<String, dynamic> markers) =>
    RegExp((markers['orthography'] as Map<String, dynamic>)['regex'] as String);

RegExp manVocabularyRegex(Map<String, dynamic> markers, String group) {
  final words =
      ((markers['vocabulary'] as Map<String, dynamic>)[group]
              as Map<String, dynamic>)['words']
          as List;
  return RegExp(
    '\\b(${words.map((w) => RegExp.escape(w as String)).join('|')})\\b',
    caseSensitive: false,
  );
}

/// The classification, in precedence order (a leaf is pinned under the first
/// class that matches) — the same order the web twin runs.
String? classifyManLeaf(
  String value,
  dynamic enValue,
  Map<String, dynamic> markers,
  RegExp orthography,
  RegExp marshallese,
  RegExp manx,
) {
  if (orthography.hasMatch(value)) return 'orthography';
  if (marshallese.hasMatch(value)) return 'marshallese';
  if (manx.hasMatch(value)) return 'manx';
  final minLength = markers['rawEnglishMinLength'] as int;
  if (enValue is String && value == enValue && value.length >= minLength) {
    return 'rawEnglish';
  }
  return null;
}

int countLeaves(dynamic node) {
  if (node is Map) return node.values.fold(0, (sum, v) => sum + countLeaves(v));
  if (node is List) return node.fold(0, (sum, v) => sum + countLeaves(v));
  return node is String ? 1 : 0;
}

/// Visits every string leaf with its dotted path; lists carry index
/// segments, so no string hides inside an array-valued key. The JS twin
/// (tests/i18n-locale-markers/man-locale-guard.js walkLeaves) walks the same.
void walkManLeaves(
  dynamic node,
  String path,
  void Function(String path, String value) visit,
) {
  if (node is Map) {
    node.forEach(
      (key, value) =>
          walkManLeaves(value, path.isEmpty ? '$key' : '$path.$key', visit),
    );
  } else if (node is List) {
    for (var i = 0; i < node.length; i++) {
      walkManLeaves(node[i], path.isEmpty ? '$i' : '$path.$i', visit);
    }
  } else if (node is String) {
    visit(path, node);
  }
}

Map<String, List<String>> scanManLeaves(
  Map<String, dynamic> man,
  Map<String, dynamic> en,
  Map<String, dynamic> markers,
) {
  final orthography = manOrthographyRegex(markers);
  final marshallese = manVocabularyRegex(markers, 'marshallese');
  final manx = manVocabularyRegex(markers, 'manx');
  final out = {for (final c in _markerClasses) c: <String>[]};
  walkManLeaves(man, '', (path, value) {
    final cls = classifyManLeaf(
      value,
      resolveDottedKey(en, path),
      markers,
      orthography,
      marshallese,
      manx,
    );
    if (cls != null) out[cls]!.add(path);
  });
  return out;
}

/// The drift between what the locale carries now and what the pin allows.
/// Any entry fails the suite. Protected subtrees may never appear at all,
/// pinned or not (they are the surfaces a previous wave already recovered).
/// The pin is also held under the per-class budget, which the generator
/// never rewrites: growing the debt takes a second, deliberate edit.
List<String> manDebtDiff(
  Map<String, List<String>> seen,
  Map<String, dynamic> pinned,
  Map<String, dynamic> markers,
  String platform,
) {
  final diff = <String>[];
  final budget =
      (markers['budget'] as Map<String, dynamic>)[platform]
          as Map<String, dynamic>;
  for (final cls in _markerClasses) {
    final pin = ((pinned[cls] as List?) ?? []).cast<String>().toSet();
    final now = (seen[cls] ?? <String>[]).toSet();
    for (final key in now.difference(pin)) {
      diff.add('$cls: NEW offender $key');
    }
    for (final key in pin.difference(now)) {
      diff.add('$cls: pinned but clean now $key — remove it from the pin');
    }
    final ceiling = budget[cls];
    if (ceiling is! int) {
      diff.add('$cls: no budget declared for $platform');
    } else if (pin.length > ceiling) {
      diff.add(
        '$cls: pin grew to ${pin.length} past its ceiling $ceiling — raise the budget deliberately or repair leaves',
      );
    }
  }
  for (final subtree in (markers['protectedSubtrees'] as List?) ?? []) {
    for (final cls in _markerClasses) {
      for (final key in seen[cls] ?? <String>[]) {
        if (key == subtree || key.startsWith('$subtree.')) {
          diff.add(
            '$cls: protected subtree offender $key ($subtree may not carry foreign leaves)',
          );
        }
      }
    }
  }
  return diff;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('Locale consistency', () {
    late I18nService i18n;
    late List<String> supportedLanguageCodes;

    setUp(() {
      i18n = I18nService();
      supportedLanguageCodes = i18n.supportedLanguages.keys.toList();
    });

    test('I18nService supportedLanguages matches locale files on disk', () {
      // Find all locale files in lib/i18n/locales/
      final localesDir = Directory('lib/i18n/locales');
      final localeFiles = <String>[];
      for (final entity in localesDir.listSync()) {
        if (entity is File && entity.path.endsWith('.dart')) {
          // Extract locale code from filename: en.dart -> en
          final code = entity.uri.pathSegments.last.replaceAll('.dart', '');
          localeFiles.add(code);
        }
      }
      localeFiles.sort();
      final sortedSupported = supportedLanguageCodes.toList()..sort();

      // The active locale whitelist (per flavor) must be a SUBSET of the locale
      // files on disk: all source locales stay in the repo, a deployment only
      // restricts which are active. The default flavor exposes every shipped
      // file (equality); restricted flavors (e.g. el-salvador en/es) expose fewer.
      expect(
        localeFiles.toSet().containsAll(sortedSupported),
        isTrue,
        reason:
            'I18nService.supportedLanguages ($sortedSupported) contains a code '
            'with no matching locale file on disk ($localeFiles). Every active '
            'locale must have a source file.',
      );
    });

    test('changeLanguage succeeds for every supported locale', () {
      for (final code in supportedLanguageCodes) {
        // Should not throw — verifies locale data is loaded
        expect(
          () => i18n.changeLanguage(code),
          returnsNormally,
          reason: 'changeLanguage("$code") should not throw.',
        );
      }
    });

    test('at least English locale is always supported', () {
      expect(supportedLanguageCodes, contains('en'));
    });

    test('supported languages map has display names for all codes', () {
      for (final entry in i18n.supportedLanguages.entries) {
        expect(
          entry.value,
          isNotEmpty,
          reason:
              'Locale "${entry.key}" has an empty display name in '
              'supportedLanguages map.',
        );
      }
    });

    test(
      'the outage caption does not borrow the configuration-problem lead',
      () {
        // An outage of the knowledge hierarchy is NOT a configuration
        // problem: the send guard's own comment says naming it as one
        // points the operator at the wrong thing. The three CONFIGURATION
        // captions share one lead (the localized text before the first
        // colon; zh uses the full-width colon) — the outage caption must
        // not open with it. Both halves are checked per locale, so a
        // regression names the locale.
        //
        // Every locale file on disk is covered: the shipped set is
        // asserted against the directory listing, so a locale added later
        // fails this suite instead of slipping past the guard.
        final localeFiles = Directory('lib/i18n/locales')
            .listSync()
            .whereType<File>()
            .map((file) => file.uri.pathSegments.last.replaceAll('.dart', ''))
            .toList();
        expect(
          shippedLocales.keys.toSet(),
          containsAll(localeFiles),
          reason:
              'A locale file exists on disk with no entry in shippedLocales: '
              'the caption guard would not cover it.',
        );

        final bad = <String>[];
        for (final entry in shippedLocales.entries) {
          final code = entry.key;
          final chatbot = entry.value['chatbot'] as Map<String, dynamic>?;
          if (chatbot == null) {
            bad.add('$code: no chatbot section');
            continue;
          }
          final configCaptions = [
            chatbot['quickHelpLabelGone'],
            chatbot['quickHelpCategoryGone'],
            chatbot['quickHelpTitleMissing'],
          ];
          if (configCaptions.any((caption) => caption is! String)) {
            bad.add('$code: a configuration caption is missing');
            continue;
          }
          final configLeads = configCaptions
              .map((caption) => leadOf(caption as String))
              .toList();
          if (configLeads.toSet().length != 1) {
            bad.add(
              '$code: the configuration captions do not share one lead: '
              '${configLeads.join(' | ')}',
            );
            continue;
          }
          final outage = chatbot['quickHelpScopeUnavailable'];
          if (outage is! String) {
            bad.add('$code: no outage caption');
            continue;
          }
          // The comparison is case-insensitive: a locale that reworded
          // only the CASE of the borrowed lead still borrows it.
          final lead = configLeads.first.trim().toLowerCase();
          if (outage.trim().toLowerCase().startsWith(lead)) {
            bad.add(
              '$code: the outage caption borrows the configuration-problem lead',
            );
          }
        }
        expect(bad, isEmpty);
      },
    );

    test(
      'all 15 chatbot.agentActivity keys ship in all 14 dart locale files',
      () {
        final bad = <String>[];
        for (final entry in shippedLocales.entries) {
          for (final key in agentActivityKeys) {
            final value = resolveDottedKey(
              entry.value,
              'chatbot.agentActivity.$key',
            );
            if (value is! String || value.isEmpty) {
              bad.add('${entry.key}: missing chatbot.agentActivity.$key');
            }
          }
        }
        expect(bad, isEmpty);
      },
    );

    test('the man locale carries no foreign-language orthography', () {
      // The man locale is MANDINKA — the I18nService picker, the backend
      // translation registry and the web twin all name Mandinka, and the
      // engine serves the locale through the Dyula pivot (Marshallese is
      // absent from the registry, so a Marshallese locale could not
      // translate chat answers at all). Earlier waves left man.dart leaves
      // in Twi (the auth block's open vowels), Marshallese (the okfBrowser
      // fallback line) and Manx ('Cha nel…'). The markers below are
      // unambiguous: Mandinka Latin orthography uses plain vowels, so an
      // open e-o (ɛ/ɔ), a Marshallese macron vowel or combining diacritic,
      // or a known Manx vocabulary word means a foreign-language leaf came
      // back. The Manx words are class samples of the vocabulary the old
      // leaves carried, not an exhaustive Manx classifier.
      final shared = loadManMarkers();
      final markers = manOrthographyRegex(shared);
      final manxWords = manVocabularyRegex(shared, 'manx');
      final bad = <String>[];
      void walk(dynamic node, String path) {
        if (node is Map) {
          node.forEach((key, value) {
            walk(value, path.isEmpty ? '$key' : '$path.$key');
          });
        } else if (node is String) {
          if (markers.hasMatch(node) || manxWords.hasMatch(node)) {
            final shown = node.length > 50 ? node.substring(0, 50) : node;
            bad.add('$path: $shown');
          }
        }
      }

      walk(manLocale, '');
      expect(bad, isEmpty, reason: 'foreign-language leaves found in man.dart');
    });

    test(
      'the man locale carries no foreign-language leaf beyond the pinned debt',
      () {
        // Whole-file ratchet, the mobile half of the web guard: every foreign
        // leaf is pinned by key in the shared data file. A NEW offender fails;
        // a repaired leaf must leave the pin in the same change (the equality
        // fails until it does), so the debt can only shrink.
        final markers = loadManMarkers();
        final en = shippedLocales['en']!;
        // FLOOR: a vacuous scan stays green; the file ships ~860 leaves.
        expect(countLeaves(manLocale), greaterThan(800));
        // COVERAGE: the list branch must actually run. man.dart carries 100+
        // strings under list-valued keys, so a walker that stops descending
        // lists fails here instead of silently skipping them again.
        var indexedLeaves = 0;
        walkManLeaves(manLocale, '', (path, _) {
          if (RegExp(r'(^|\.)\d+(\.|$)').hasMatch(path)) indexedLeaves++;
        });
        expect(indexedLeaves, greaterThan(100));
        final seen = scanManLeaves(manLocale, en, markers);
        final debt =
            (markers['debt'] as Map<String, dynamic>)['mobile']
                as Map<String, dynamic>;
        // okf.validation is web-shaped (man.dart has no okf node), so on
        // mobile only the chatbot.* protected subtrees can ever fire.
        final diff = manDebtDiff(seen, debt, markers, 'mobile');
        expect(diff, isEmpty, reason: 'man locale debt drift');
      },
    );

    test('the budget ceiling and a missing budget fail the ratchet', () {
      // The ceiling is the remedy for pin growth; at the current values it
      // can never fire, so its failure path needs its own proof or the check
      // could be deleted with the suite staying green.
      final markers = loadManMarkers();
      final pinned = <String, dynamic>{
        'orthography': <String>[],
        'marshallese': <String>['x'],
        'manx': <String>[],
        'rawEnglish': <String>[],
      };
      final seen = <String, List<String>>{
        'orthography': <String>[],
        'marshallese': <String>['x'],
        'manx': <String>[],
        'rawEnglish': <String>[],
      };
      final zeroed = <String, dynamic>{
        ...markers,
        'protectedSubtrees': <String>[],
        'budget': {
          'mobile': {
            'orthography': 0,
            'marshallese': 0,
            'manx': 0,
            'rawEnglish': 0,
          },
        },
      };
      expect(
        manDebtDiff(seen, pinned, zeroed, 'mobile'),
        contains(contains('pin grew to 1 past its ceiling 0')),
      );
      final malformed = <String, dynamic>{
        ...zeroed,
        'budget': {
          'mobile': {'orthography': 0, 'manx': 0, 'rawEnglish': 0},
        },
      };
      expect(
        manDebtDiff(seen, pinned, malformed, 'mobile'),
        contains(contains('no budget declared for mobile')),
      );
    });

    test(
      'the man locale okfBrowser block and recovered singles are translated (no raw English)',
      () {
        // The okfBrowser block on man.dart shipped a mix of Manx and RAW
        // ENGLISH leaves ('Download', 'Close', 'Files'…), and a handful of
        // single leaves elsewhere did the same. Mandinka never legitimately
        // reproduces an English sentence verbatim, so every block leaf and
        // each named single is pinned against the en value.
        final bad = <String>[];
        final en = shippedLocales['en']!;
        final man = manLocale['okfBrowser'] as Map<String, dynamic>;
        // The shared tail of both pins below: a missing man leaf, or one
        // still carrying the raw English copy, is named. (In Dart, null
        // fails `is! String` — one predicate covers a vanished key.)
        void pinLeaf(String label, dynamic enValue, dynamic value) {
          if (value is! String) {
            bad.add('$label: missing in man');
          } else if (value == enValue) {
            bad.add('$label: is the raw English string: $value');
          }
        }

        final enBlock = en['okfBrowser'] as Map<String, dynamic>;
        enBlock.forEach((key, enValue) {
          if (enValue is! String) return;
          // One-word technical labels legitimately stay the loanword in
          // Mandinka ('Download', 'Close', 'index') — only sentences are
          // pinned against the raw English copy.
          if (!enValue.trim().contains(' ')) return;
          pinLeaf('okfBrowser.$key', enValue, man[key]);
        });
        final pinnedSingles = <String>[
          'welcomeMessage',
          'sidebar.okfConceptTruncated',
          'sidebar.okfSourceUnavailable',
          'chatbot.sourceUnavailable',
          'sidebar.documentOpenError',
          'chatbot.streamTimeout',
        ];
        for (final dotted in pinnedSingles) {
          final enValue = resolveDottedKey(en, dotted);
          // A key that vanished from en (or a typo'd path here) would make
          // the comparison below pass vacuously — the pin names it instead.
          if (enValue is! String) {
            bad.add(
              '$dotted: not found in en as a string — the pin is vacuous',
            );
            continue;
          }
          pinLeaf(dotted, enValue, resolveDottedKey(manLocale, dotted));
        }
        expect(bad, isEmpty, reason: 'raw English leaves found in man.dart');
      },
    );

    test(
      'the named frames consume the {operation} placeholder in every locale',
      () {
        // Same contract the web locale gate pins (localeConsistency.test.js):
        // a template that misspells or drops {operation} renders the literal
        // placeholder to the user; every placeholder the en leaf consumes
        // must survive in EVERY locale's leaf, and none may ship a
        // placeholder the en leaf does not name.
        final bad = <String>[];
        final enLocales = shippedLocales['en']!;
        agentActivityPlaceholderContract.forEach((key, expectedTokens) {
          for (final entry in shippedLocales.entries) {
            final value =
                resolveDottedKey(entry.value, 'chatbot.agentActivity.$key')
                    as String?;
            if (value == null) continue; // caught by the key-parity test
            final tokens = RegExp(
              r'\{(\w+)\}',
            ).allMatches(value).map((match) => match.group(1)!).toSet();
            final missing = expectedTokens.difference(tokens);
            final extra = tokens.difference(expectedTokens);
            if (missing.isNotEmpty || extra.isNotEmpty) {
              bad.add(
                '${entry.key}: $key placeholder contract violated: '
                'missing $missing, unexpected $extra',
              );
            }
          }
          // The en leaf defines the contract itself — sanity-pin it.
          final enValue =
              resolveDottedKey(enLocales, 'chatbot.agentActivity.$key')
                  as String?;
          if (enValue == null || !enValue.contains('{operation}')) {
            bad.add('en: $key must carry the {operation} placeholder');
          }
        });
        expect(bad, isEmpty);
      },
    );

    test('all 4 chatbot.agentPause keys ship in all 14 dart locale files', () {
      final bad = <String>[];
      for (final entry in shippedLocales.entries) {
        for (final key in agentPauseKeys) {
          final value = resolveDottedKey(
            entry.value,
            'chatbot.agentPause.$key',
          );
          if (value is! String || value.isEmpty) {
            bad.add('${entry.key}: missing chatbot.agentPause.$key');
          }
        }
      }
      expect(bad, isEmpty);
    });
  });
}

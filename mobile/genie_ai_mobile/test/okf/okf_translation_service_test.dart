import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/services/okf_translation_service.dart';
import 'package:http/http.dart' as http;
import 'package:openapi/api.dart';

/// #2595 — the mobile OKF browser's client-direct translation service.
///
/// The contract under test mirrors the web's okfTranslationService and the
/// mobile FAQ precedent: `source_lang: 'en'` as a constant (the deployment's
/// ingestion-language knob lives server-side), fallback-first (a failed,
/// refused, empty or late response keeps the English original and reports
/// ok:false — reading a concept never blocks), memos hold successes only
/// (a failure is retryable), and the BODY memo is an LRU bounded at 100
/// because it holds full documents while the title memo holds short strings.
///
/// The generated client is faked at the seam the FAQ precedent uses
/// (WithHttpInfo + http.Response) — house pattern: fake the seam, never
/// hand-edit the generated API.
class FakeTranslationApi implements TranslationApi {
  FakeTranslationApi(this._markdown, this._titles);

  final Map<int, Object> _markdown; // per-call-index payloads
  final Map<int, Object> _titles;
  int markdownCalls = 0;
  int titleCalls = 0;
  final List<String> markdownBodies = [];
  final List<List<String>> titleBatches = [];
  final Map<int, Object> markdownThrowOnCall = {};
  final Map<int, Object> titlesThrowOnCall = {};

  http.Response _ok(Object payload) => http.Response(jsonEncode(payload), 200);

  @override
  Future<http.Response> apiTranslateMarkdownPostWithHttpInfo(
    ApiTranslateMarkdownPostRequest request,
  ) async {
    markdownCalls++;
    markdownBodies.add(request.markdown);
    final thrown = markdownThrowOnCall[markdownCalls];
    if (thrown != null) throw thrown;
    final payload = _markdown[markdownCalls];
    if (payload is num) return http.Response('', payload.toInt());
    if (payload is Map) {
      final status = payload['status'];
      return http.Response(
        jsonEncode(payload['body']),
        status is num ? status.toInt() : 200,
      );
    }
    return _ok({'translated_markdown': payload});
  }

  @override
  Future<http.Response> apiTranslatePostWithHttpInfo(
    ApiTranslatePostRequest request,
  ) async {
    titleCalls++;
    titleBatches.add(request.texts);
    final thrown = titlesThrowOnCall[titleCalls];
    if (thrown != null) throw thrown;
    final payload = _titles[titleCalls];
    if (payload is num) return http.Response('', payload.toInt());
    return _ok({'translated_texts': payload ?? <String>[]});
  }

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('fake covers only the translate endpoints');
}

void main() {
  group('OkfTranslationService — gate', () {
    test('en and empty never translate; any other locale does', () {
      final svc = OkfTranslationService(FakeTranslationApi({}, {}));
      expect(svc.needsTranslation('en'), isFalse);
      expect(svc.needsTranslation(''), isFalse);
      expect(svc.needsTranslation(null), isFalse);
      expect(svc.needsTranslation('fr'), isTrue);
      expect(svc.needsTranslation('zh'), isTrue);
    });

    test('the source language is the FAQ constant en', () {
      expect(OkfTranslationService.sourceLang, 'en');
    });
  });

  group('OkfTranslationService — translateConceptBody', () {
    test(
      'posts the markdown endpoint with the FAQ call shape and returns the translation',
      () async {
        final api = FakeTranslationApi({1: '## Bonjour'}, {});
        final svc = OkfTranslationService(api);
        final res = await svc.translateConceptBody(
          'r1',
          'c1',
          '## Hello',
          'fr',
        );
        expect(api.markdownBodies, ['## Hello']);
        expect(res.ok, isTrue);
        expect(res.text, '## Bonjour');
      },
    );

    test('an en locale never reaches the endpoint', () async {
      final api = FakeTranslationApi({}, {});
      final svc = OkfTranslationService(api);
      final res = await svc.translateConceptBody('r1', 'c1', '## Hello', 'en');
      expect(api.markdownCalls, 0);
      expect(res.ok, isFalse);
      expect(res.text, '## Hello');
    });

    test('a null or empty body never reaches the endpoint', () async {
      final api = FakeTranslationApi({}, {});
      final svc = OkfTranslationService(api);
      final res = await svc.translateConceptBody('r1', 'c1', null, 'fr');
      expect(api.markdownCalls, 0);
      expect(res.ok, isFalse);
      expect(res.text, '');
    });

    test('an HTTP failure keeps the original and reports ok:false', () async {
      final api = FakeTranslationApi({1: 500}, {});
      final svc = OkfTranslationService(api);
      final res = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
      expect(res.ok, isFalse);
      expect(res.text, '## Hello');
    });

    test('a thrown failure keeps the original and warns, no throw', () async {
      final api = FakeTranslationApi({}, {})
        ..markdownThrowOnCall[1] = Exception('down');
      final svc = OkfTranslationService(api);
      final res = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
      expect(res.ok, isFalse);
      expect(res.text, '## Hello');
    });

    test('an empty payload is not a translation — original kept', () async {
      final api = FakeTranslationApi({
        1: {
          'status': 200,
          'body': {'translated_markdown': ''},
        },
      }, {});
      final svc = OkfTranslationService(api);
      final res = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
      expect(res.ok, isFalse);
      expect(res.text, '## Hello');
    });

    test(
      'the memo answers a repeat (concept, locale) read with zero calls',
      () async {
        final api = FakeTranslationApi({1: '## Bonjour'}, {});
        final svc = OkfTranslationService(api);
        await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
        final again = await svc.translateConceptBody(
          'r1',
          'c1',
          '## Hello',
          'fr',
        );
        expect(api.markdownCalls, 1);
        expect(again.text, '## Bonjour');
        // A different locale is a different memo entry.
        await svc.translateConceptBody('r1', 'c1', '## Hello', 'es');
        expect(api.markdownCalls, 2);
      },
    );

    test(
      'a failed translation is retried — the memo caches successes only',
      () async {
        final api = FakeTranslationApi({2: '## Bonjour'}, {})
          ..markdownThrowOnCall[1] = Exception('down');
        final svc = OkfTranslationService(api);
        final first = await svc.translateConceptBody(
          'r1',
          'c1',
          '## Hello',
          'fr',
        );
        expect(first.ok, isFalse);
        final second = await svc.translateConceptBody(
          'r1',
          'c1',
          '## Hello',
          'fr',
        );
        expect(api.markdownCalls, 2);
        expect(second.ok, isTrue);
      },
    );

    test(
      'the body memo is an LRU bounded at 100 — the oldest concept evicts',
      () async {
        final payloads = <int, Object>{};
        for (var i = 1; i <= 101; i++) {
          payloads[i] = 'T$i';
        }
        final api = FakeTranslationApi(payloads, {});
        final svc = OkfTranslationService(api);
        for (var i = 1; i <= 100; i++) {
          await svc.translateConceptBody('r1', 'c$i', 'md$i', 'fr');
        }
        expect(api.markdownCalls, 100);
        await svc.translateConceptBody('r1', 'c101', 'md101', 'fr');
        expect(api.markdownCalls, 101);
        // c1 was evicted: the read re-fires. c99 is recent: still cached.
        await svc.translateConceptBody('r1', 'c1', 'md1', 'fr');
        expect(api.markdownCalls, 102);
        await svc.translateConceptBody('r1', 'c99', 'md99', 'fr');
        expect(api.markdownCalls, 102);
      },
    );
  });

  group('OkfTranslationService — translateTitles', () {
    test('batches one call and maps results back by index', () async {
      final api = FakeTranslationApi({}, {
        1: ['Salut', 'Monde'],
      });
      final svc = OkfTranslationService(api);
      final res = await svc.translateTitles(['Hello', 'World'], 'fr');
      expect(api.titleBatches, [
        ['Hello', 'World'],
      ]);
      expect(res.map((r) => r.text), ['Salut', 'Monde']);
      expect(res.every((r) => r.ok), isTrue);
    });

    test(
      'an en locale returns every title untranslated with no call',
      () async {
        final api = FakeTranslationApi({}, {});
        final svc = OkfTranslationService(api);
        final res = await svc.translateTitles(['Hello', 'World'], 'en');
        expect(api.titleCalls, 0);
        expect(res.map((r) => r.text), ['Hello', 'World']);
        expect(res.every((r) => r.ok), isFalse);
      },
    );

    test('a short response falls back per item', () async {
      final api = FakeTranslationApi({}, {
        1: ['Salut'],
      });
      final svc = OkfTranslationService(api);
      final res = await svc.translateTitles(['Hello', 'World'], 'fr');
      expect(res[0].ok, isTrue);
      expect(res[0].text, 'Salut');
      expect(res[1].ok, isFalse);
      expect(res[1].text, 'World');
    });

    test('a failed batch call falls back for every title, no throw', () async {
      final api = FakeTranslationApi({}, {})
        ..titlesThrowOnCall[1] = Exception('down');
      final svc = OkfTranslationService(api);
      final res = await svc.translateTitles(['Hello', 'World'], 'fr');
      expect(res.every((r) => !r.ok), isTrue);
      expect(res.map((r) => r.text), ['Hello', 'World']);
    });

    test(
      'titles memo per (locale, text): a repeated title costs nothing',
      () async {
        final api = FakeTranslationApi({}, {
          1: ['Salut'],
        });
        final svc = OkfTranslationService(api);
        await svc.translateTitles(['Hello'], 'fr');
        final res = await svc.translateTitles(['Hello'], 'fr');
        expect(api.titleCalls, 1);
        expect(res.single.text, 'Salut');
      },
    );
  });

  // ── the review round (!1440): the body memo must be content-aware and the
  // title memo bounded. ──────────────────────────────────────────────────────
  group('OkfTranslationService — review round pins (!1440)', () {
    test('a republished body (different length) re-translates', () async {
      final api = FakeTranslationApi({1: 'Court', 2: 'Long version'}, {});
      final svc = OkfTranslationService(api);
      await svc.translateConceptBody('r1', 'c1', 'md', 'fr');
      final res = await svc.translateConceptBody(
        'r1',
        'c1',
        'a longer body',
        'fr',
      );
      expect(api.markdownCalls, 2);
      expect(res.text, 'Long version');
    });

    test('the title memo is an LRU bounded at 1000', () async {
      final payloads = <int, Object>{};
      for (var i = 1; i <= 1001; i++) {
        payloads[i] = ['T$i'];
      }
      final api = FakeTranslationApi({}, payloads);
      final svc = OkfTranslationService(api);
      for (var i = 1; i <= 1000; i++) {
        await svc.translateTitles(['t$i'], 'fr');
      }
      expect(api.titleCalls, 1000);
      await svc.translateTitles(['t1001'], 'fr');
      expect(api.titleCalls, 1001);
      // t1 was evicted: the read re-fires. t1000 is recent: still cached.
      await svc.translateTitles(['t1'], 'fr');
      expect(api.titleCalls, 1002);
      await svc.translateTitles(['t1000'], 'fr');
      expect(api.titleCalls, 1002);
    });
  });
}

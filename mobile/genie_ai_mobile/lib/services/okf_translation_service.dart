// lib/okf/okf_translation_service.dart — #2595: the mobile OKF browser's
// client-direct translation. The mobile mirror of the web's
// okfTranslationService (!1437) and the FAQ call shape
// (right_sidebar_component.dart): `source_lang: 'en'` as a constant — the
// deployment's ingestion-language knob (DOCUMENT_INGESTION_LANGUAGE) lives
// server-side and is not this client's to know.
//
// Fallback-first: a failed, refused (non-200), empty or late response keeps
// the English original and reports ok:false — reading a concept never
// blocks on the translator, and every failure leaves a Talker trace so ops
// can tell a dead backend from an unsupported locale. The generated client
// is the only HTTP idiom (the drift gate keeps seeing one client); the
// WithHttpInfo seam is the FAQ precedent's, for the same reason it chose
// it: these two responses' generated models are read defensively.
import 'dart:async';
import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:openapi/api.dart';

import '../providers/api_providers.dart';
import 'i18n_service.dart';
import 'package:talker/talker.dart';

/// The outcome of one translation attempt: [ok] false carries the ORIGINAL
/// text — the caller renders it unchanged.
class OkfTranslationResult {
  const OkfTranslationResult(this.ok, this.text);

  final bool ok;
  final String text;
}

/// One LRU put (Map insertion-order): refresh, insert, evict the oldest
/// past the cap. Shared by both memos.
void _memoPut(
  Map<String, OkfTranslationResult> memo,
  String key,
  OkfTranslationResult value,
  int cap,
) {
  memo.remove(key);
  memo[key] = value;
  if (memo.length > cap) {
    memo.remove(memo.keys.first);
  }
}

class OkfTranslationService {
  OkfTranslationService(this._translationApi, {Talker? log})
    : _log = log ?? Talker(settings: TalkerSettings(useHistory: false));

  final TranslationApi _translationApi;

  /// Injected so this services-layer file never reaches into a feature
  /// folder for its logger; the OKF provider passes the browser's ONE
  /// shared Talker so the traces stay consolidated.
  final Talker _log;

  /// The FAQ constant — see the module doc.
  static const String sourceLang = 'en';

  /// Bounded wait per translation call (60s — the web parity; a hung
  /// translator must never park the reader's spinner).
  static const int _timeoutMs = 60000;

  /// bodyMemo holds FULL translated documents, so it is an LRU bounded at
  /// ~a browsing session's working set; titleMemo holds short strings and
  /// stays unbounded. Both cache successes only — a failure is retryable.
  static const int _bodyMemoCap = 100;
  static const int _titleMemoCap = 1000;
  final Map<String, OkfTranslationResult> _bodyMemo = {};
  final Map<String, OkfTranslationResult> _titleMemo = {};

  /// The selected UI locale's language code (the app i18n singleton — the
  /// same source the tr() helper resolves against).
  String get currentLocale => I18nService().currentLocale.languageCode;

  /// True only for a locale the browser should translate INTO.
  bool needsTranslation(String? locale) =>
      locale != null && locale.isNotEmpty && locale != sourceLang;

  /// Translate one concept's markdown body.
  Future<OkfTranslationResult> translateConceptBody(
    String repoId,
    String conceptId,
    String? markdown,
    String locale,
  ) async {
    if (!needsTranslation(locale) || markdown == null || markdown.isEmpty) {
      return OkfTranslationResult(false, markdown ?? '');
    }
    // The key carries the body's HASH — a content proxy that lets a
    // republished concept (different body) re-translate within the session
    // instead of serving the old republish's translation off the fresh
    // English fetch. (hashCode, not a cryptic hash: this is a session-scope
    // in-memory memo, not a durable identity.)
    final key = '$locale:$repoId:$conceptId:${markdown.hashCode}';
    // A hit refreshes recency (Map removal + reinsert); the result is
    // immutable, so the memo can hand the same instance back.
    final hit = _bodyMemo[key];
    if (hit != null) {
      _memoPut(_bodyMemo, key, hit, _bodyMemoCap);
      return hit;
    }
    try {
      // Future.timeout abandons the await but does NOT cancel the
      // underlying HTTP request — the generated client exposes no cancel
      // seam. A hung translator therefore leaks one idle connection per
      // abandoned call until the server closes it: an accepted cost (the
      // alternative — a client-owned call layer — is the generated
      // client's own refactor, out of this feature's scope).
      final response = await _translationApi
          .apiTranslateMarkdownPostWithHttpInfo(
            ApiTranslateMarkdownPostRequest(
              markdown: markdown,
              sourceLang: sourceLang,
              targetLang: locale,
            ),
          )
          .timeout(const Duration(milliseconds: _timeoutMs));
      if (response.statusCode == 200 || response.statusCode == 201) {
        final decoded = jsonDecode(response.body);
        final translated = decoded is Map
            ? decoded['translated_markdown']
            : null;
        if (translated is String && translated.isNotEmpty) {
          final result = OkfTranslationResult(true, translated);
          _memoPut(_bodyMemo, key, result, _bodyMemoCap);
          return result;
        }
      }
      return OkfTranslationResult(false, markdown);
    } on FormatException {
      // jsonDecode's FormatException stringifies the WHOLE response body —
      // a 200 carrying garbage would put user-derived content into the log.
      // The type alone is the honest trace here.
      _log.warning(
        'okf.browser.translate_body_failed repo_id=$repoId '
        'concept_id=$conceptId error=malformed JSON body',
      );
      return OkfTranslationResult(false, markdown);
    } catch (e) {
      _log.warning(
        'okf.browser.translate_body_failed repo_id=$repoId '
        'concept_id=$conceptId error=$e',
      );
      return OkfTranslationResult(false, markdown);
    }
  }

  /// Translate a batch of display titles (tree rows) in ONE endpoint call.
  /// Index-aligned results; a failed/missing item carries the original.
  Future<List<OkfTranslationResult>> translateTitles(
    List<String> titles,
    String locale,
  ) async {
    if (titles.isEmpty) return const [];
    if (!needsTranslation(locale)) {
      return [for (final t in titles) OkfTranslationResult(false, t)];
    }
    // Dedupe within the batch through the memo: a title seen in an earlier
    // page (or earlier in THIS batch) costs nothing.
    final pending = <String>[];
    for (final t in titles) {
      final key = '$locale:$t';
      if (!_titleMemo.containsKey(key) && !pending.contains(t)) {
        pending.add(t);
      }
    }
    if (pending.isNotEmpty) {
      try {
        final response = await _translationApi
            .apiTranslatePostWithHttpInfo(
              ApiTranslatePostRequest(
                texts: pending,
                sourceLang: sourceLang,
                targetLang: locale,
              ),
            )
            .timeout(const Duration(milliseconds: _timeoutMs));
        if (response.statusCode == 200 || response.statusCode == 201) {
          final decoded = jsonDecode(response.body);
          final rows = decoded is Map ? decoded['translated_texts'] : null;
          if (rows is List) {
            for (var i = 0; i < pending.length; i++) {
              final value = i < rows.length ? rows[i] : null;
              if (value is String && value.isNotEmpty) {
                _memoPut(
                  _titleMemo,
                  '$locale:${pending[i]}',
                  OkfTranslationResult(true, value),
                  _titleMemoCap,
                );
              }
            }
          }
        }
      } on FormatException {
        // See the body arm: the FormatException string carries the body.
        _log.warning(
          'okf.browser.translate_titles_failed error=malformed JSON body',
        );
      } catch (e) {
        _log.warning('okf.browser.translate_titles_failed error=$e');
      }
    }
    // Map the caller's indexes through the memo — misses keep the original.
    return [
      for (final t in titles)
        _titleMemo['$locale:$t'] ?? OkfTranslationResult(false, t),
    ];
  }
}

final okfTranslationServiceProvider = Provider<OkfTranslationService>((ref) {
  return OkfTranslationService(ref.watch(translationApiProvider));
});

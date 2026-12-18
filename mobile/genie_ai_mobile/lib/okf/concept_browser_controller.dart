import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:openapi/api.dart';

import 'concept_browser_repository.dart';
import 'okf_browser_log.dart';
import '../services/i18n_service.dart';
import '../services/okf_translation_service.dart';

/// The concept browser's state (#1939 — the mobile mirror of the web's W9
/// browser semantics): stale-guarded progressive pages, the honest arms
/// mapping, and a visit history whose new visits truncate the forward
/// tail.
class ConceptBrowserState {
  const ConceptBrowserState({
    this.repoId,
    this.rows = const [],
    this.total = 0,
    this.loading = false,
    this.extending = false,
    this.treeComplete = false,
    this.unavailable = false,
    this.error,
    this.selected,
    this.selectedLoading = false,
    this.selectedUnavailable = false,
    this.history = const [],
    this.historyIndex = -1,
    this.translationFailed = false,
  });

  final String? repoId;
  final List<ConceptTreeRow> rows;
  final int total;

  /// First page in flight.
  final bool loading;

  /// Show-more page in flight.
  final bool extending;

  /// Nothing more to fetch (under one page, or loaded >= total, or the
  /// last page came back short).
  final bool treeComplete;

  /// The REPO arm: 403/404/501 — "cannot be browsed right now", never an
  /// error toast (anti-enumeration: foreign and fenced indistinguishable).
  final bool unavailable;
  final String? error;

  final ConceptCard? selected;
  final bool selectedLoading;

  /// The CONCEPT arm: the same 403/404/501 mapping at card level.
  final bool selectedUnavailable;

  /// Visited cards, newest last. Cards are cached in the history, so
  /// back/forward restore without a refetch.
  final List<ConceptCard> history;

  /// Position inside [history]; -1 only before the first visit. Kept by
  /// backToList so forward can re-open from the list.
  final int historyIndex;

  /// #2595 — sticky within a browser session: SOME content (a tree title or
  /// a card title/body) could not be translated, so the screen can say
  /// "showing the original" instead of passing untranslated content off as
  /// translated. A fresh open resets it; nothing mid-session un-arms it.
  final bool translationFailed;

  static const Object _unset = Object();

  ConceptBrowserState copyWith({
    Object? repoId = _unset,
    List<ConceptTreeRow>? rows,
    int? total,
    bool? loading,
    bool? extending,
    bool? treeComplete,
    bool? unavailable,
    Object? error = _unset,
    Object? selected = _unset,
    bool? selectedLoading,
    bool? selectedUnavailable,
    List<ConceptCard>? history,
    int? historyIndex,
    bool? translationFailed,
  }) {
    return ConceptBrowserState(
      repoId: repoId == _unset ? this.repoId : repoId as String?,
      rows: rows ?? this.rows,
      total: total ?? this.total,
      loading: loading ?? this.loading,
      extending: extending ?? this.extending,
      treeComplete: treeComplete ?? this.treeComplete,
      unavailable: unavailable ?? this.unavailable,
      error: error == _unset ? this.error : error as String?,
      selected: selected == _unset ? this.selected : selected as ConceptCard?,
      selectedLoading: selectedLoading ?? this.selectedLoading,
      selectedUnavailable: selectedUnavailable ?? this.selectedUnavailable,
      history: history ?? this.history,
      historyIndex: historyIndex ?? this.historyIndex,
      translationFailed: translationFailed ?? this.translationFailed,
    );
  }
}

class ConceptBrowserController extends Notifier<ConceptBrowserState> {
  /// The web's fetchOkfConcept mapping, mirrored (builder-check resolution,
  /// the web precedent): 403, 404 and 501 all answer the unavailable arm —
  /// a 403 is the deployment's closed scope posture, which the user cannot
  /// fix from the client, so masking it as an error would violate the
  /// honest-arms ruling exactly as hard as masking a 404. 401 is NOT an
  /// arm: the session is dead app-wide and the exception propagates to the
  /// app's re-auth flow (no local retry, no unavailable arm, no toast).
  static const Set<int> _unavailableCodes = {403, 404, 501};

  final _log = okfBrowserLog;

  /// Bumped on every repo switch and on close; an in-flight response from
  /// an older generation never commits over a newer run.
  int _generation = 0;

  /// Bumped on every SELECT; a slow earlier card fetch never commits over
  /// a newer selection (two quick tree taps race — the loser's commit must
  /// not rebuild the history from its pre-fetch snapshot).
  int _selectGeneration = 0;

  /// The loaded tree's concept ids, maintained incrementally — extend()
  /// dedupes each page against this instead of re-hashing every loaded id
  /// on every Show-more (the /simplify review's O(N²/pageSize) finding).
  /// Reset by [open].
  final Set<String> _knownIds = <String>{};

  /// The visit history's cap. A citizen browsing a long session does not
  /// keep every visited card body alive — at a documented 250k-character
  /// worst case, an unbounded history grows to megabytes (the /simplify
  /// review's retention finding; a dispose-time close was rejected — the
  /// provider is app-lifetime and notifying it during teardown reaches the
  /// defunct element's own listener). The cap drops the OLDEST entries:
  /// every new visit truncates the forward tail, so the tail is the live
  /// end and back/forward keep working inside the window.
  static const int _historyCap = 10;

  /// Guard against a stacked listener: riverpod reuses the SAME notifier
  /// across provider rebuilds and addListener never dedupes — one flag
  /// keeps the registration 1:1 with the disposal.
  bool _localeListenerAttached = false;

  @override
  ConceptBrowserState build() {
    // #2595 — a locale switch while a repository is open re-opens it fresh
    // in the new locale: the memos are locale-scoped, so already-translated
    // content returns free, and no row ever renders in a stale language.
    if (!_localeListenerAttached) {
      _localeListenerAttached = true;
      I18nService().addListener(_onLocaleChanged);
      ref.onDispose(() {
        I18nService().removeListener(_onLocaleChanged);
        _localeListenerAttached = false;
      });
    }
    return const ConceptBrowserState();
  }

  Future<void> _onLocaleChanged() async {
    final repoId = state.repoId;
    if (repoId == null) return;
    // Fire-and-forget — and open() rethrows exactly one code: 401, the
    // session dead app-wide. This listener must never turn that into an
    // unhandled zone error (the screen's _guarded swallows the same arm
    // for its own fire-and-forget calls); the app's re-auth flow learns
    // of the expiry from the next guarded user action instead.
    try {
      await open(repoId);
    } on ApiException {
      // open() rethrows ONLY the expired session — the one arm this
      // listener swallows (the app's re-auth flow learns from the next
      // guarded user action).
      _log.warning('okf.browser.session_expired repo_id=$repoId');
    } catch (e) {
      _log.warning('okf.browser.locale_reopen_failed repo_id=$repoId error=$e');
    }
  }

  bool _isUnavailable(Object e) =>
      e is ApiException && _unavailableCodes.contains(e.code);

  bool _isSessionExpired(Object e) => e is ApiException && e.code == 401;

  void _logTransition(String event, Map<String, Object?> fields) {
    _log.info(
      'okf.browser.$event ${fields.entries.map((e) => '${e.key}=${e.value}').join(' ')}',
    );
  }

  /// The ONE failure ladder for open/extend/select — the /simplify review
  /// found three hand-copies that had already drifted (only `open` logged
  /// the expiry and generic arms). Maps the honest arms onto the state and
  /// clears the failed operation's in-flight flag on every arm. Returns
  /// true when the caller must RETHROW: a 401 is not a browser arm — the
  /// session is dead app-wide and the exception propagates to the app's
  /// re-auth flow.
  bool _applyFailure(
    Object e, {
    required String event,
    required String? repoId,
    String conceptId = '',
    required bool cardArm,
    required ConceptBrowserState Function() clearInFlight,
  }) {
    final code = e is ApiException ? e.code : null;
    final cleared = clearInFlight();
    if (_isUnavailable(e)) {
      if (cardArm) {
        _logTransition('concept_unavailable', {
          'concept_id': conceptId,
          'code': code,
        });
        state = cleared.copyWith(selected: null, selectedUnavailable: true);
      } else {
        _logTransition('repo_unavailable', {'repo_id': repoId, 'code': code});
        state = cleared.copyWith(unavailable: true, error: null);
      }
      return false;
    }
    if (_isSessionExpired(e)) {
      _logTransition('session_expired', {
        'repo_id': repoId,
        'concept_id': conceptId,
      });
      state = cleared;
      return true;
    }
    _logTransition('error', {'repo_id': repoId, 'error': e.toString()});
    state = cleared.copyWith(error: e.toString());
    return false;
  }

  /// #2595 — translate a tree page's titles IN PLACE (the rows commit
  /// right after). Per-title fallback: a failed translation keeps the
  /// English title and reports the failure (the sticky flag arms on it).
  /// Returns whether anything failed; never throws (the arm is the flag).
  Future<bool> _translateRowTitles(List<ConceptTreeRow> rows) async {
    try {
      final svc = ref.read(okfTranslationServiceProvider);
      final locale = svc.currentLocale;
      if (!svc.needsTranslation(locale)) return false;
      final titles = [
        for (final r in rows)
          if (r.title != null && r.title!.trim().isNotEmpty) r.title!,
      ];
      if (titles.isEmpty) return false;
      final results = await svc.translateTitles(titles, locale);
      final byTitle = {
        for (var i = 0; i < titles.length; i++) titles[i]: results[i],
      };
      var failed = false;
      for (final r in rows) {
        final hit = r.title != null ? byTitle[r.title!] : null;
        if (hit != null) {
          if (hit.ok) {
            r.title = hit.text;
          } else {
            failed = true;
          }
        }
      }
      return failed;
    } catch (e) {
      _log.warning('okf.browser.translate_rows_failed error=$e');
      return true;
    }
  }

  /// #2595 — translate one citizen card IN PLACE: the display title and
  /// the markdown body, in parallel (one round trip of latency, not two,
  /// on every cold open). Fallback-first — a failure keeps the English
  /// original. Returns whether anything failed; never throws.
  Future<bool> _translateCard(
    String repoId,
    String conceptId,
    ConceptCard card,
  ) async {
    try {
      final svc = ref.read(okfTranslationServiceProvider);
      final locale = svc.currentLocale;
      if (!svc.needsTranslation(locale)) return false;
      final title = card.title.trim();
      final body = card.body;
      // Both futures are CREATED before the first await — the sequential
      // awaits below still overlap them (one latency round, not two), with
      // the compiler's own types instead of index casts.
      final titleFuture = title.isNotEmpty
          ? svc.translateTitles([title], locale)
          : null;
      final bodyFuture = (body != null && body.isNotEmpty)
          ? svc.translateConceptBody(repoId, conceptId, body, locale)
          : null;
      var failed = false;
      if (titleFuture != null) {
        final titleResult = await titleFuture;
        if (titleResult.isNotEmpty && titleResult.first.ok) {
          card.title = titleResult.first.text;
        } else {
          failed = true;
        }
      }
      if (bodyFuture != null) {
        final bodyResult = await bodyFuture;
        if (bodyResult.ok) {
          card.body = bodyResult.text;
        } else {
          failed = true;
        }
      }
      return failed;
    } catch (e) {
      _log.warning(
        'okf.browser.translate_card_failed concept_id=$conceptId error=$e',
      );
      return true;
    }
  }

  /// Open a repository's browser: reset everything and load the first
  /// page. A superseded response (an older generation) never commits.
  Future<void> open(String repoId) async {
    final gen = ++_generation;
    final repo = ref.read(conceptBrowserRepositoryProvider);
    _logTransition('open', {'repo_id': repoId, 'generation': gen});
    _knownIds.clear();
    state = ConceptBrowserState(repoId: repoId, loading: true);
    try {
      final page = await repo.fetchTreePage(repoId, offset: 0);
      if (gen != _generation) return;
      final rows = page.concepts;
      final total = page.total;
      final titleFailed = await _translateRowTitles(rows);
      // The translation await opened a new stale window — re-run the guard
      // so a superseded page never commits over a newer open.
      if (gen != _generation) return;
      _knownIds.addAll(rows.map((r) => r.conceptId));
      state = state.copyWith(
        rows: rows,
        total: total,
        loading: false,
        treeComplete:
            rows.length < conceptBrowserPageSize || rows.length >= total,
        // The arm-only rule, folded into the ONE committing write: the OR
        // carries an earlier page's arm; a fresh open's reset stays reset.
        translationFailed: state.translationFailed || titleFailed,
      );
      _logTransition('tree_loaded', {
        'repo_id': repoId,
        'rows': rows.length,
        'total': total,
      });
    } catch (e) {
      if (gen != _generation) return;
      if (_applyFailure(
        e,
        event: 'open',
        repoId: repoId,
        cardArm: false,
        clearInFlight: () => state.copyWith(loading: false),
      )) {
        rethrow;
      }
    }
  }

  /// Show more: fetch the next page at offset = loaded count. The boundary
  /// (loaded >= total) is refused before any request; an out-of-range
  /// response (the total shrank mid-session) commits as complete without
  /// duplicating rows.
  Future<void> extend() async {
    final s = state;
    if (s.repoId == null || s.loading || s.extending || s.treeComplete) return;
    final gen = _generation;
    final repo = ref.read(conceptBrowserRepositoryProvider);
    final offset = s.rows.length;
    _logTransition('extend', {'repo_id': s.repoId, 'offset': offset});
    state = s.copyWith(extending: true);
    try {
      final page = await repo.fetchTreePage(s.repoId!, offset: offset);
      if (gen != _generation) return;
      final loaded = page.concepts;
      final titleFailed = await _translateRowTitles(loaded);
      // The translation await opened a new stale window — re-run the guard.
      if (gen != _generation) return;
      final rows = [
        ...s.rows,
        ...loaded.where((r) => !_knownIds.contains(r.conceptId)),
      ];
      _knownIds.addAll(rows.map((r) => r.conceptId));
      final total = page.total;
      state = state.copyWith(
        rows: rows,
        total: total,
        extending: false,
        treeComplete:
            rows.length >= total || loaded.length < conceptBrowserPageSize,
        translationFailed: state.translationFailed || titleFailed,
      );
      _logTransition('tree_extended', {
        'repo_id': s.repoId,
        'rows': rows.length,
        'total': total,
      });
    } catch (e) {
      if (gen != _generation) return;
      if (_applyFailure(
        e,
        event: 'extend',
        repoId: s.repoId,
        cardArm: false,
        clearInFlight: () => state.copyWith(extending: false),
      )) {
        rethrow;
      }
    }
  }

  /// Visit a concept: fetch the citizen card and append it to the history,
  /// truncating the forward tail. Re-tapping the visible selection is a
  /// no-op; re-selecting the entry the history points at restores it
  /// without growing the history.
  ///
  /// [bundleVersion] pins the read to the version a CITATION carried — the
  /// pinned card may answer bundle_version_mismatch (the drift verdict the
  /// pane renders). Manual tree taps stay unpinned: the reader browsing
  /// freely reads the repository as it is now, under the currentNotice.
  Future<void> select(String conceptId, {String? bundleVersion}) async {
    final s = state;
    if (s.repoId == null) return;
    if (s.selected != null && s.selected!.conceptId == conceptId) {
      _logTransition('select_repeat_noop', {'concept_id': conceptId});
      return;
    }
    // Re-tapping the entry the history points at RESTORES its cached card
    // — no refetch (the history caches cards precisely so re-visits don't
    // fetch), and the cached card is the one the citation named when that
    // entry was pinned: the drift verdict survives a backToList + re-tap.
    final atCurrent =
        s.historyIndex >= 0 &&
        s.historyIndex < s.history.length &&
        s.history[s.historyIndex].conceptId == conceptId;
    if (atCurrent) {
      _logTransition('select_restore', {'concept_id': conceptId});
      state = s.copyWith(
        selected: s.history[s.historyIndex],
        selectedLoading: false,
        selectedUnavailable: false,
        error: null,
      );
      return;
    }
    final gen = ++_selectGeneration;
    final repoGen = _generation;
    final repo = ref.read(conceptBrowserRepositoryProvider);
    _logTransition('select', {'repo_id': s.repoId, 'concept_id': conceptId});
    state = s.copyWith(selectedLoading: true, selectedUnavailable: false);
    try {
      final card = await repo.fetchCard(
        s.repoId!,
        conceptId,
        bundleVersion: bundleVersion,
      );
      if (gen != _selectGeneration || repoGen != _generation) return;
      // #2595 — translate the card in place (title + body, in parallel)
      // before it lands; a failure keeps the English original. The helper
      // swallows its own throws into the flag.
      final transFailed = await _translateCard(s.repoId!, conceptId, card);
      if (gen != _selectGeneration || repoGen != _generation) return;
      // The fetch + translation awaits opened a UI window: rebuild the
      // history from the CURRENT state, never the pre-await snapshot (the
      // window may have grown or shrunk it). A superseded window — a
      // back-to-list, which cancels this flight by bumping the select
      // generation, or a newer selection — already returned above.
      final cur = state;
      final atCurrent =
          cur.historyIndex >= 0 &&
          cur.historyIndex < cur.history.length &&
          cur.history[cur.historyIndex].conceptId == conceptId;
      var history = atCurrent
          ? cur.history
          : [...cur.history.take(cur.historyIndex + 1), card];
      var index = atCurrent ? cur.historyIndex : history.length - 1;
      if (history.length > _historyCap) {
        final drop = history.length - _historyCap;
        history = history.sublist(drop);
        index -= drop;
      }
      state = cur.copyWith(
        selected: card,
        selectedLoading: false,
        selectedUnavailable: false,
        history: history,
        historyIndex: index,
        // A success clears a prior select's error — the pane shows the
        // card, never a stale failure over a working one.
        error: null,
        translationFailed: cur.translationFailed || transFailed,
      );
    } catch (e) {
      if (gen != _selectGeneration || repoGen != _generation) return;
      if (_applyFailure(
        e,
        event: 'select',
        repoId: s.repoId,
        conceptId: conceptId,
        cardArm: true,
        clearInFlight: () => state.copyWith(selectedLoading: false),
      )) {
        rethrow;
      }
    }
  }

  /// One step back over the visited concepts (restored from the cached
  /// history, no refetch). Boundary: no-op.
  void goBack() => _step(-1);

  /// One step forward (re-opens the entry after the current position,
  /// including from the list after backToList). Boundary: no-op.
  void goForward() => _step(1);

  /// The shared back/forward body: one boundary-and-commit for both
  /// directions (the /simplify review flagged the mirrored pair).
  void _step(int delta) {
    final s = state;
    if (s.historyIndex < 0) return;
    final i = s.historyIndex + delta;
    if (i < 0 || i >= s.history.length) return;
    state = s.copyWith(
      selected: s.history[i],
      selectedUnavailable: false,
      historyIndex: i,
    );
  }

  /// Leave the detail pane for the tree list. The selection clears; the
  /// history and the position stay, so forward re-opens from the list.
  /// An in-flight select CANCELS (the generation bump is the web loader's
  /// post-await guard): a landing card must not pop the dismissed pane
  /// back (!1440 review — the translation await had widened that race).
  void backToList() {
    _selectGeneration++;
    state = state.copyWith(
      selected: null,
      selectedUnavailable: false,
      selectedLoading: false,
    );
  }

  /// Close the browser: reset everything; in-flight responses from this
  /// (now dead) generation never commit.
  void close() {
    _generation++;
    _logTransition('close', {});
    state = const ConceptBrowserState();
  }
}

final conceptBrowserControllerProvider =
    NotifierProvider<ConceptBrowserController, ConceptBrowserState>(
      ConceptBrowserController.new,
    );

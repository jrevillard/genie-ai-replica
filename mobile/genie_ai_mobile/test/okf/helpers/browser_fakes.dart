import 'dart:async';

import 'package:genie_ai_mobile/okf/concept_browser_repository.dart';
import 'package:openapi/api.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';

/// The path_provider fake the browser widget suites share (hoisted from
/// the screen suite — one copy to extend when a test needs another path).
class FakePathProviderPlatform extends PathProviderPlatform {
  FakePathProviderPlatform(this.documentsPath, {this.tempPath});

  final String documentsPath;

  /// Optional temp-dir override (the document-open suites write there);
  /// null leaves getTemporaryPath unanswered.
  final String? tempPath;

  @override
  Future<String?> getApplicationDocumentsPath() async => documentsPath;

  @override
  Future<String?> getTemporaryPath() async => tempPath;
}

/// Manual fake over the repository seam (house pattern — no mocking
/// package): canned pages/cards, throwables per repo/concept, and a
/// completer arm so a test can hold a response open to prove the
/// stale-guard. Shared by the controller and screen widget tests.
class FakeConceptBrowserRepository implements ConceptBrowserRepository {
  final Map<String, ConceptTreePage> pagesByRepo = {};
  final Map<String, Map<String, ConceptCard>> cardsByRepo = {};
  final Map<String, Object> treeThrows = {};
  final Map<int, Object> treeThrowOnCall = {};
  final Map<String, Object> cardThrows = {};
  final Map<String, Completer<ConceptTreePage>> heldTrees = {};
  final Map<String, Completer<ConceptCard>> heldCards = {};

  // The bundle_version pin each card fetch carried, in call order — the
  // controller's pin contract read back by the tests.
  final List<String?> cardPins = [];

  // The repository resolution (a citation row that lost its repo identity):
  // the concept id -> serving repository, and the per-concept throwable.
  final Map<String, String> repoByConcept = {};
  final Map<String, Object> resolveThrows = {};
  final Map<String, Completer<String>> heldResolves = {};
  int treeCalls = 0;
  int cardCalls = 0;
  int resolveCalls = 0;

  Completer<ConceptTreePage> holdTree(String repoId) {
    final completer = Completer<ConceptTreePage>();
    heldTrees[repoId] = completer;
    return completer;
  }

  Completer<ConceptCard> holdCard(String conceptId) {
    final completer = Completer<ConceptCard>();
    heldCards[conceptId] = completer;
    return completer;
  }

  /// Holds a repository RESOLUTION in flight — the resolve leg's own
  /// window, distinct from the card fetch's.
  Completer<String> holdResolve(String conceptId) {
    final completer = Completer<String>();
    heldResolves[conceptId] = completer;
    return completer;
  }

  @override
  Future<ConceptTreePage> fetchTreePage(
    String repoId, {
    required int offset,
  }) async {
    treeCalls++;
    final callThrowable = treeThrowOnCall[treeCalls];
    if (callThrowable != null) throw callThrowable;
    final held = heldTrees[repoId];
    if (held != null) return held.future;
    final throwable = treeThrows[repoId];
    if (throwable != null) throw throwable;
    return pagesByRepo[repoId]!;
  }

  @override
  Future<ConceptCard> fetchCard(
    String repoId,
    String conceptId, {
    String? bundleVersion,
  }) async {
    cardCalls++;
    cardPins.add(bundleVersion);
    final held = heldCards[conceptId];
    if (held != null) return held.future;
    final throwable = cardThrows[conceptId];
    if (throwable != null) throw throwable;
    return cardsByRepo[repoId]![conceptId]!;
  }

  @override
  Future<String?> resolveRepo(String conceptId) async {
    resolveCalls++;
    final throwable = resolveThrows[conceptId];
    if (throwable != null) throw throwable;
    final held = heldResolves[conceptId];
    if (held != null) return held.future;
    // An unknown concept resolves to nothing — the honest "no visible
    // repository holds it" answer.
    return repoByConcept[conceptId];
  }
}

ConceptTreePage page(int total, List<ConceptTreeRow> rows) => ConceptTreePage(
  total: total,
  offset: 0,
  limit: conceptBrowserPageSize,
  concepts: rows,
);

ConceptTreeRow row(String id, {bool isIndex = false}) => ConceptTreeRow(
  conceptId: id,
  title: 'Title $id',
  isIndex: isIndex,
  indexStatus: 'indexed',
);

ConceptCard card(
  String repoId,
  String id, {
  String? body,
  List<String>? links,
  List<ConceptCardLink> objectLinks = const [],
  int? bundleVersion,
  ConceptCardBundleVersionMismatch? mismatch,
}) => ConceptCard(
  repoId: repoId,
  conceptId: id,
  title: 'Title $id',
  body: body ?? 'Body of $id',
  bundleVersion: bundleVersion,
  bundleVersionMismatch: mismatch,
  // String links keep the string-id shape the tree serves; objectLinks
  // build the author-link rows the CARD serves ({to_concept_id, label}).
  links: [
    ...?links?.map((id) => ConceptCardLink(toConceptId: id)),
    ...objectLinks,
  ],
);

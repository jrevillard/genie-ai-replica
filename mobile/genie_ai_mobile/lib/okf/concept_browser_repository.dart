import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:openapi/api.dart';

import '../providers/api_providers.dart';

/// Page size for the concept-tree index — the server's default (the route
/// clamps 1..500); Show-more pages at the loaded count.
const int conceptBrowserPageSize = 200;

/// Thin seam over the generated [OkfApi] for the concept browser: the two
/// citizen reads plus the repository resolution, and nothing else. The
/// generated client is the only HTTP idiom (the drift gate must keep seeing
/// one client) — tests fake THIS class, never the generated API.
class ConceptBrowserRepository {
  ConceptBrowserRepository(this._api);

  final OkfApi _api;

  // Session cache for [#1938]: the citation surfaces resolve the same
  // concept independently (the sidebar's origin rows at render, the shared
  // open path at tap) and a fast tap can race the render-time resolution —
  // one resolved answer serves both. Successes only: a failure re-resolves
  // (the open path's resolve is its fresh attempt). Deliberately NOT the
  // web's shape: the web meta cache (okfTitleCache) also caches definitive
  // nulls and keys by repo+concept; this cache is a success-only
  // concept->repo memo whose staleness costs one redundant GET, never a
  // stale serving set.
  final Map<String, String> _resolveCache = {};

  Future<ConceptTreePage> fetchTreePage(
    String repoId, {
    required int offset,
  }) async {
    final page = await _api.apiOkfReposRepoIdConceptTreeGet(
      repoId,
      offset: offset,
      limit: conceptBrowserPageSize,
    );
    return page!;
  }

  Future<ConceptCard> fetchCard(
    String repoId,
    String conceptId, {
    String? bundleVersion,
  }) async {
    final card = await _api.apiOkfReposRepoIdConceptsConceptIdGet(
      repoId,
      conceptId,
      bundleVersion: bundleVersion,
    );
    return card!;
  }

  /// The repository that serves a concept whose citation row lost its
  /// repository identity (a pre-CAP-1 saved row): okf-server resolves the
  /// concept against every candidate repository and answers the
  /// caller-visible serving one.
  ///
  /// The resolved version is deliberately NOT carried: the resolver reads
  /// the same meta row the pinned read compares against, so pinning to it
  /// could never produce a drift verdict — the row's own cited version is
  /// the only pin that means anything.
  ///
  /// Null when no visible repository holds the concept — the route answers
  /// 404 CONCEPT_NOT_FOUND (foreign and fenced are indistinguishable), which
  /// the generated client raises as an [ApiException].
  Future<String?> resolveRepo(String conceptId) async {
    final cached = _resolveCache[conceptId];
    if (cached != null) return cached;
    final resolved = await _api.apiOkfConceptsResolveRepoGet(conceptId);
    final repoId = resolved?.repoId.trim() ?? '';
    if (repoId.isEmpty) return null;
    _resolveCache[conceptId] = repoId;
    return repoId;
  }
}

final conceptBrowserRepositoryProvider = Provider<ConceptBrowserRepository>((
  ref,
) {
  return ConceptBrowserRepository(ref.watch(okfApiProvider));
});

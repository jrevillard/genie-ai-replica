import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:openapi/api.dart';

import '../providers/api_providers.dart';

/// Page size for the concept-tree index — the server's default (the route
/// clamps 1..500); Show-more pages at the loaded count.
const int conceptBrowserPageSize = 200;

/// The serving identity of a concept whose citation row lost its
/// repository: the repository that serves it and the bundle that
/// repository serves (#1817 answers both).
class ResolvedConcept {
  const ResolvedConcept({required this.repoId, this.bundleVersion});

  final String repoId;

  /// The bundle the serving repository currently serves — the repository's
  /// version COUNTER, stringified for the pin (the query parameter is a
  /// string; the server normalizes both sides). Null when the
  /// repository's rows carry no version.
  final String? bundleVersion;
}

/// Thin seam over the generated [OkfApi] for the concept browser: the two
/// citizen reads plus the repository resolution, and nothing else. The
/// generated client is the only HTTP idiom (the drift gate must keep seeing
/// one client) — tests fake THIS class, never the generated API.
class ConceptBrowserRepository {
  ConceptBrowserRepository(this._api);

  final OkfApi _api;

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
  /// caller-visible serving one — with the bundle it serves, so the
  /// resolved read can be pinned to it.
  ///
  /// Null when no visible repository holds the concept — the route answers
  /// 404 CONCEPT_NOT_FOUND (foreign and fenced are indistinguishable), which
  /// the generated client raises as an [ApiException].
  Future<ResolvedConcept?> resolveRepo(String conceptId) async {
    final resolved = await _api.apiOkfConceptsResolveRepoGet(conceptId);
    final repoId = resolved?.repoId.trim() ?? '';
    if (repoId.isEmpty) return null;
    return ResolvedConcept(
      repoId: repoId,
      // The counter is a number on the wire; the pin is a query
      // parameter (a string) — the server compares both sides normalized.
      bundleVersion: resolved?.bundleVersion?.toString(),
    );
  }
}

final conceptBrowserRepositoryProvider = Provider<ConceptBrowserRepository>((
  ref,
) {
  return ConceptBrowserRepository(ref.watch(okfApiProvider));
});

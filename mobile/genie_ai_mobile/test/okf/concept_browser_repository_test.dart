import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/okf/concept_browser_repository.dart';
import 'package:openapi/api.dart';

/// The ONE seam test for the repository's pass-through (audit finding: the
/// pin chain's only unowned link — every other test fakes THIS class, so a
/// silently dropped `bundleVersion` argument here keeps the whole suite
/// green while the feature dies). The generated client itself is
/// regenerated code (the drift gate owns its spec parity); what this file
/// owns is the argument contract between the app and that client.
class RecordingOkfApi extends OkfApi {
  RecordingOkfApi();

  String? cardPin;
  String? resolvedConceptId;
  ResolveRepoResponse? resolved;

  @override
  Future<ConceptCard?> apiOkfReposRepoIdConceptsConceptIdGet(
    String repoId,
    String conceptId, {
    String? bundleVersion,
  }) async {
    cardPin = bundleVersion;
    return ConceptCard(repoId: repoId, conceptId: conceptId, title: 'T');
  }

  @override
  Future<ResolveRepoResponse?> apiOkfConceptsResolveRepoGet(
    String conceptId,
  ) async {
    resolvedConceptId = conceptId;
    return resolved;
  }
}

void main() {
  group('ConceptBrowserRepository — the generated-call argument contract', () {
    test('fetchCard forwards the pin to the generated read', () async {
      final api = RecordingOkfApi();
      final repo = ConceptBrowserRepository(api);
      await repo.fetchCard('repo-a', 'c1', bundleVersion: '7');
      expect(api.cardPin, '7');
    });

    test('an unpinned fetch carries no pin', () async {
      final api = RecordingOkfApi();
      final repo = ConceptBrowserRepository(api);
      await repo.fetchCard('repo-a', 'c1');
      expect(api.cardPin, isNull);
    });

    test('resolveRepo answers the serving repository id', () async {
      final api = RecordingOkfApi();
      api.resolved = ResolveRepoResponse(repoId: 'repo-7', bundleVersion: 7);
      final repo = ConceptBrowserRepository(api);
      expect(await repo.resolveRepo('c1'), 'repo-7');
    });

    test(
      'a blank repo_id resolves to nothing (the anti-enumeration shape)',
      () async {
        final api = RecordingOkfApi();
        api.resolved = ResolveRepoResponse(repoId: '  ');
        final repo = ConceptBrowserRepository(api);
        expect(await repo.resolveRepo('c1'), isNull);
      },
    );
  });
}

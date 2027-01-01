// #1938 — the sidebar's document rung was DEAD: main.dart passed
// accessToken '' and the hand-built `?access_token=` URL would 401 anyway
// (doc-repo reads the Authorization header only). What must hold now:
//
// 1. a document row fetches the file through the AUTHENTICATED CLIENT —
//    the /viewbrowser endpoint, no access_token query parameter;
// 2. CAP-4 origin rows render under an OKF concept card that names its
//    sources (the Vue citizen surface's rows, mirrored);
// 3. tapping a working origin fetches it through the same client;
// 4. a gone origin answers the honest unavailable notice, never a dead tap.
//
// The OS-open verb past the fetch (temp file + OpenFilex on Android/iOS)
// is platform glue the harness cannot execute — the tests cover the fetch
// contract and the response ladder; the glue is analyze-verified.
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/right_sidebar_component.dart';
import 'package:genie_ai_mobile/okf/concept_browser_repository.dart';
import 'package:genie_ai_mobile/services/auth/auth_interceptor.dart';
import 'package:genie_ai_mobile/services/auth/token_storage.dart';
import 'package:genie_ai_mobile/services/i18n_service.dart';
import 'package:http/http.dart' as http;
import 'package:openapi/api.dart';

import '../../okf/helpers/browser_fakes.dart';

/// Records the requests it is handed and answers a canned PDF body.
class FakeRepositoryClient extends http.BaseClient {
  final List<Uri> requested = [];
  final List<String?> authorizationHeaders = [];
  int status = 200;
  Uint8List body = Uint8List.fromList(utf8.encode('%PDF-1.4 fake'));
  String contentType = 'application/pdf';

  /// When set, the client throws instead of answering — the interceptor's
  /// expired-session shape (it throws AuthException, never returns a 401).
  Object? throwOnSend;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    requested.add(request.url);
    authorizationHeaders.add(request.headers['Authorization']);
    final thrown = throwOnSend;
    if (thrown != null) throw thrown;
    return http.StreamedResponse(
      Stream.value(body),
      status,
      headers: {'content-type': contentType},
    );
  }
}

void main() {
  late FakeConceptBrowserRepository fake;
  late FakeRepositoryClient client;
  late ProviderContainer container;

  setUp(() {
    fake = FakeConceptBrowserRepository();
    client = FakeRepositoryClient();
    container = ProviderContainer(
      overrides: [conceptBrowserRepositoryProvider.overrideWithValue(fake)],
    );
    addTearDown(container.dispose);
  });

  /// The sidebar under test rides the REAL AuthInterceptor over the fake
  /// transport — the suite's contract ("the authenticated client") proves
  /// the whole chain: the storage's token injected as the Authorization
  /// header, the fetch shape, the notice ladder.
  Future<void> pumpSidebar(
    WidgetTester tester, {
    List<Map> documents = const [],
  }) async {
    final storage = InMemoryTokenStorage()
      ..saveTokens(
        accessToken: 'test-token',
        idToken: '',
        refreshToken: 'r',
        accessTokenExpiration: DateTime.now().add(const Duration(hours: 1)),
      );
    final interceptor = AuthInterceptor(
      tokenStorage: storage,
      onRefreshToken: () async {},
      inner: client,
    );
    addTearDown(interceptor.close);
    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: ThemeData(splashFactory: NoSplash.splashFactory),
          home: Scaffold(
            body: RightSidebarComponent(
              relatedDocuments: documents,
              httpClient: interceptor,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();
  }

  /// Bounded settle: pump until [done] turns true or [maxPumps] frames —
  /// pumpAndSettle only drains frames (and never settles past a pending
  /// fetch future), so the condition, not frame quiescence, ends the wait.
  Future<void> settleUntil(
    WidgetTester tester,
    bool Function() done, {
    int maxPumps = 30,
  }) async {
    for (var i = 0; i < maxPumps; i++) {
      await tester.pump(const Duration(milliseconds: 50));
      if (done()) return;
    }
    fail('settleUntil exhausted $maxPumps pumps');
  }

  testWidgets('a document row fetches through the authenticated client — '
      'viewbrowser, no token in the URL', (tester) async {
    const doc = {
      'id': 'file-1',
      'fileName': 'report.pdf',
      'title': 'The report',
    };
    await pumpSidebar(tester, documents: [doc]);
    expect(find.text('The report'), findsOneWidget);

    await tester.tap(find.text('The report'));
    await settleUntil(tester, () => client.requested.isNotEmpty);

    expect(client.requested, hasLength(1));
    final url = client.requested.single;
    expect(url.path, contains('/api/files/file-1/viewbrowser'));
    expect(
      url.queryParameters.containsKey('access_token'),
      isFalse,
      reason:
          'The raw ?access_token= URL param is the bearer-leak the issue '
          'retires — the token rides the Authorization header.',
    );
    expect(
      client.authorizationHeaders.single,
      startsWith('Bearer '),
      reason:
          'The contract named "authenticated client" must actually prove '
          'the Authorization header rides the fetch (a plain http.Client '
          'would keep this suite green while the real app 401s).',
    );
  });

  testWidgets('CAP-4 origin rows render under an OKF concept card', (
    tester,
  ) async {
    const doc = {
      'source': 'okf-concept',
      'repo_id': 'repo-9',
      'concept_id': 'svc',
      'document_name': 'Service Directory',
      'okfSources': [
        {'kind': 'file', 'file_id': 'f-1', 'file_name': 'source.pdf'},
        {'resource': 'https://example.test/gone.txt', 'missing': true},
      ],
    };
    await pumpSidebar(tester, documents: [doc]);

    expect(find.text('source.pdf'), findsOneWidget);
    expect(
      find.textContaining('example.test'),
      findsOneWidget,
      reason: 'the origin label falls back to the resource',
    );
    expect(
      find.text(tr('chatbot.okfOriginMissing')),
      findsOneWidget,
      reason: 'a missing origin is named, not clickable',
    );
  });

  testWidgets('tapping a working origin fetches it through the client', (
    tester,
  ) async {
    const doc = {
      'source': 'okf-concept',
      'repo_id': 'repo-9',
      'concept_id': 'svc',
      'document_name': 'Service Directory',
      'okfSources': [
        {'kind': 'file', 'file_id': 'f-1', 'file_name': 'source.pdf'},
      ],
    };
    await pumpSidebar(tester, documents: [doc]);

    await tester.tap(find.text('source.pdf'));
    await settleUntil(tester, () => client.requested.isNotEmpty);

    expect(client.requested, hasLength(1));
    expect(
      client.requested.single.path,
      contains('/api/files/f-1/viewbrowser'),
    );
  });

  testWidgets('a gone origin answers the honest unavailable notice', (
    tester,
  ) async {
    client.status = 404;
    const doc = {
      'source': 'okf-concept',
      'repo_id': 'repo-9',
      'concept_id': 'svc',
      'document_name': 'Service Directory',
      'okfSources': [
        {'kind': 'file', 'file_id': 'f-gone', 'file_name': 'gone.pdf'},
      ],
    };
    await pumpSidebar(tester, documents: [doc]);

    await tester.tap(find.text('gone.pdf'));
    await settleUntil(
      tester,
      () => find.text(tr('chatbot.sourceUnavailable')).evaluate().isNotEmpty,
    );

    expect(client.requested, hasLength(1));
    expect(tr('chatbot.sourceUnavailable'), isNot('chatbot.sourceUnavailable'));
    expect(find.text(tr('chatbot.sourceUnavailable')), findsOneWidget);
  });

  testWidgets(
    'origin rows resolve LIVE from the concept meta when the row carries '
    'none',
    (tester) async {
      // Backend citation rows never carry okfSources; the web twin's store
      // patches the CAP-2 projection from the concept meta — the sidebar
      // resolves it live, once per concept per session.
      fake.repoByConcept['svc'] = 'repo-9';
      fake.cardsByRepo['repo-9'] = {
        'svc': ConceptCard(
          repoId: 'repo-9',
          conceptId: 'svc',
          title: 'Service Directory',
          sources: [
            ConceptCardSource(
              kind: 'file',
              fileId: 'f-1',
              fileName: 'origin.pdf',
            ),
          ],
        ),
      };
      const doc = {
        'source': 'okf-concept',
        'concept_id': 'svc',
        'document_name': 'Service Directory',
      };
      await pumpSidebar(tester, documents: [doc]);
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('origin.pdf'), findsOneWidget);
      expect(fake.cardCalls, 1);

      // A second row naming the SAME concept reuses the session cache.
      const doc2 = {
        'source': 'okf-concept',
        'concept_id': 'svc',
        'document_name': 'Service Directory (again)',
      };
      await pumpSidebar(tester, documents: [doc2]);
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.text('origin.pdf'), findsOneWidget);
      expect(fake.cardCalls, 1, reason: 'one fetch per concept per session');
    },
  );

  testWidgets(
    'a failed meta resolution leaves no origin rows (honest absence)',
    (tester) async {
      fake.repoByConcept['svc'] = 'repo-9';
      fake.cardThrows['svc'] = Exception('404');
      const doc = {
        'source': 'okf-concept',
        'concept_id': 'svc',
        'document_name': 'Service Directory',
      };
      await pumpSidebar(tester, documents: [doc]);
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('origin.pdf'), findsNothing);
    },
  );

  testWidgets('an expired session answers the auth notice, not the generic '
      'open error', (tester) async {
    client.throwOnSend = AuthException('Session expired');
    const doc = {
      'id': 'file-1',
      'fileName': 'report.pdf',
      'title': 'The report',
    };
    await pumpSidebar(tester, documents: [doc]);

    await tester.tap(find.text('The report'));
    await settleUntil(
      tester,
      () => find.text(tr('auth.sessionExpired')).evaluate().isNotEmpty,
    );

    expect(client.requested, hasLength(1));
    // The notice text must RESOLVE — a raw key rendering would pass this
    // assertion with the key string on both sides.
    expect(tr('auth.sessionExpired'), isNot('auth.sessionExpired'));
    expect(find.text(tr('auth.sessionExpired')), findsOneWidget);
  });

  testWidgets(
    'two repositories serving the same concept slug resolve their OWN '
    'origin rows',
    (tester) async {
      // The session caches key the OkfConceptRef identity (repo included):
      // the same concept id can live in two repositories, and a
      // concept-id-only key would render one repo's rows under the other's
      // card — and tap through to the other repo's file.
      fake.repoByConcept['svc'] = 'repo-a';
      fake.cardsByRepo['repo-a'] = {
        'svc': ConceptCard(
          repoId: 'repo-a',
          conceptId: 'svc',
          title: 'A',
          sources: [
            ConceptCardSource(
              kind: 'file',
              fileId: 'fa-1',
              fileName: 'origin-a.pdf',
            ),
          ],
        ),
      };
      fake.cardsByRepo['repo-b'] = {
        'svc': ConceptCard(
          repoId: 'repo-b',
          conceptId: 'svc',
          title: 'B',
          sources: [
            ConceptCardSource(
              kind: 'file',
              fileId: 'fb-1',
              fileName: 'origin-b.pdf',
            ),
          ],
        ),
      };
      final docA = {
        'source': 'okf-concept',
        'concept_id': 'svc',
        'document_name': 'Card A',
      };
      final docB = {
        'source': 'okf-concept',
        'repo_id': 'repo-b',
        'concept_id': 'svc',
        'document_name': 'Card B',
      };
      await pumpSidebar(tester, documents: [docA, docB]);
      await settleUntil(
        tester,
        () => find.text('origin-b.pdf').evaluate().isNotEmpty,
      );

      expect(find.text('origin-a.pdf'), findsOneWidget);
      expect(find.text('origin-b.pdf'), findsOneWidget);
      expect(fake.cardCalls, 2, reason: 'one fetch per concept IDENTITY');
    },
  );

  testWidgets('a rebuild during either in-flight window does not refetch', (
    tester,
  ) async {
    // The requested-set guard holds TWO windows: the repository RESOLUTION
    // leg (keyed by the row's raw identity) and the card FETCH leg (keyed
    // by the resolved identity the graft shifts the row to). Both are held
    // pending and rebuilt through explicitly — the fake's resolve is
    // otherwise instant, and a green run could not discriminate the two
    // guards.
    fake.repoByConcept['svc'] = 'repo-9';
    final heldResolve = fake.holdResolve('svc');
    final doc = {
      'source': 'okf-concept',
      'concept_id': 'svc',
      'document_name': 'Service Directory',
    };
    await pumpSidebar(tester, documents: [doc]);
    await tester.pump(const Duration(milliseconds: 50));

    // Window 1: the resolve leg pending. FORCED rebuilds (production gets
    // them from the FAQ block's setStates; here they are deterministic)
    // re-run _sourcesFor — the raw-identity key must hold.
    final sidebarElement = tester.element(find.byType(RightSidebarComponent));
    for (var i = 0; i < 3; i++) {
      sidebarElement.markNeedsBuild();
      await tester.pump(const Duration(milliseconds: 50));
    }
    expect(fake.cardCalls, 0, reason: 'the resolve-leg window held');
    expect(fake.resolveCalls, 1, reason: 'the resolution fired once');

    // Resolve answers; the card fetch registers BEFORE the resolver's
    // microtask reaches it (hold-then-complete, never the reverse).
    final heldCard = fake.holdCard('svc');
    heldResolve.complete('repo-9');
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.cardCalls, 1);

    // Window 2: the card fetch pending, the row grafted to repo-9 — the
    // resolved-identity key must hold.
    for (var i = 0; i < 3; i++) {
      sidebarElement.markNeedsBuild();
      await tester.pump(const Duration(milliseconds: 50));
    }
    expect(fake.cardCalls, 1, reason: 'the fetch-leg window held');

    heldCard.complete(
      ConceptCard(
        repoId: 'repo-9',
        conceptId: 'svc',
        title: 'Service Directory',
        sources: [
          ConceptCardSource(kind: 'file', fileId: 'f-1', fileName: 'late.pdf'),
        ],
      ),
    );
    await settleUntil(
      tester,
      () => find.text('late.pdf').evaluate().isNotEmpty,
    );
    expect(find.text('late.pdf'), findsOneWidget);
  });

  testWidgets('a malformed entry in a caller-supplied okfSources list is '
      'skipped, not thrown mid-build', (tester) async {
    const doc = {
      'source': 'okf-concept',
      'repo_id': 'repo-9',
      'concept_id': 'svc',
      'document_name': 'Service Directory',
      'okfSources': [
        'garbage',
        {'kind': 'file', 'file_id': 'f-2', 'file_name': 'valid.pdf'},
      ],
    };
    await pumpSidebar(tester, documents: [doc]);

    expect(tester.takeException(), isNull);
    expect(find.text('valid.pdf'), findsOneWidget);
  });
}

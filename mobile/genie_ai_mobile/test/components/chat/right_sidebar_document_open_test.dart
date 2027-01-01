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
import 'dart:io';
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
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';

import '../../okf/helpers/browser_fakes.dart';

/// The path_provider fake the temp-file assertions need — the open path
/// writes the fetched document into the OS temp dir, which the tests point
/// at a real host temp directory so the written files are readable.
class FakePathProviderPlatform extends PathProviderPlatform {
  FakePathProviderPlatform(this.tempPath);

  final String tempPath;

  @override
  Future<String?> getTemporaryPath() async => tempPath;
}

/// Records the requests it is handed and answers a canned PDF body.
class FakeRepositoryClient extends http.BaseClient {
  final List<Uri> requested = [];
  final List<String?> authorizationHeaders = [];
  int status = 200;
  Uint8List body = Uint8List.fromList(utf8.encode('%PDF-1.4 fake'));
  String contentType = 'application/pdf';

  /// Per-file-id bodies, keyed by the id in the `/api/files/<id>/viewbrowser`
  /// path — lets one client serve several documents distinct bytes.
  final Map<String, String> bodyByFileId = {};

  /// Per-file-id streamed bodies emitted as successive chunks — a body
  /// larger than one chunk, the shape a streaming consumer must assemble.
  final Map<String, List<String>> chunkBodiesByFileId = {};

  /// When set, the streamed body errors after the chunks were delivered —
  /// the connection died mid-download, not before it.
  Object? streamError;

  /// When set, the client throws instead of answering — the interceptor's
  /// expired-session shape (it throws AuthException, never returns a 401).
  Object? throwOnSend;

  String? _fileIdOf(Uri url) {
    final segments = url.pathSegments;
    final i = segments.indexOf('files');
    return (i >= 0 && segments.length > i + 1) ? segments[i + 1] : null;
  }

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    requested.add(request.url);
    authorizationHeaders.add(request.headers['Authorization']);
    final thrown = throwOnSend;
    if (thrown != null) throw thrown;
    final fileId = _fileIdOf(request.url);
    final chunks = chunkBodiesByFileId[fileId];
    if (chunks != null) {
      final error = streamError;
      return http.StreamedResponse(
        error == null
            ? Stream.fromIterable(chunks.map(utf8.encode))
            : () async* {
                for (final chunk in chunks) {
                  yield utf8.encode(chunk);
                }
                throw error;
              }(),
        status,
        headers: {'content-type': contentType},
      );
    }
    final specific = bodyByFileId[fileId];
    return http.StreamedResponse(
      Stream.value(specific == null ? body : utf8.encode(specific)),
      status,
      headers: {'content-type': contentType},
    );
  }
}

void main() {
  late FakeConceptBrowserRepository fake;
  late FakeRepositoryClient client;
  late ProviderContainer container;
  late Directory tmpDir;

  setUp(() {
    fake = FakeConceptBrowserRepository();
    client = FakeRepositoryClient();
    container = ProviderContainer(
      overrides: [conceptBrowserRepositoryProvider.overrideWithValue(fake)],
    );
    addTearDown(container.dispose);
    // The temp-file assertions need a real directory: the open path writes
    // the fetched document there, and the tests read the result back.
    tmpDir = Directory.systemTemp.createTempSync('sidebar-open-test');
    final previousPlatform = PathProviderPlatform.instance;
    PathProviderPlatform.instance = FakePathProviderPlatform(tmpDir.path);
    addTearDown(() {
      PathProviderPlatform.instance = previousPlatform;
      try {
        tmpDir.deleteSync(recursive: true);
      } on FileSystemException catch (_) {}
    });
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

  List<File> tempFiles() => tmpDir.listSync().whereType<File>().toList();

  /// The temp-file write chain is REAL async I/O (dart:io) interleaved
  /// with fake-zone microtasks: the write only lands when BOTH run — a
  /// pump advances the fake zone's steps, a `tester.runAsync` window lets
  /// the real I/O complete (the house pattern from the OKF browser
  /// download suite). Bounded loop, hard failure naming the wait.
  Future<void> pumpUntilRealIo(
    WidgetTester tester,
    bool Function() done, {
    String? reason,
  }) async {
    for (var i = 0; i < 40; i++) {
      await tester.pump(const Duration(milliseconds: 50));
      await tester.runAsync(() async {
        await Future<void>.delayed(const Duration(milliseconds: 50));
      });
      if (done()) return;
    }
    fail(reason ?? 'pumpUntilRealIo exhausted its bound');
  }

  /// Captures the rung's debugPrint lines — the completion markers the
  /// runAsync windows wait for (the write chain itself is invisible to
  /// the fake zone).
  List<String> captureLogs() {
    final List<String> logs = [];
    final previousPrint = debugPrint;
    debugPrint = (String? message, {int? wrapWidth}) {
      logs.add(message ?? '');
    };
    addTearDown(() => debugPrint = previousPrint);
    return logs;
  }

  testWidgets('two same-named documents land in distinct temp files with '
      'their own bytes', (tester) async {
    // The temp file used to be the raw metadata name in the SHARED temp
    // dir: two docs named report.pdf raced one path, the second write
    // clobbered the first, and a viewer could open the other document's
    // bytes. Each document gets its own temp name.
    client.bodyByFileId
      ..['file-1'] = 'PDF-A body'
      ..['file-2'] = 'PDF-B body';
    await pumpSidebar(
      tester,
      documents: const <Map<String, dynamic>>[
        {'id': 'file-1', 'fileName': 'report.pdf', 'title': 'Doc A'},
        {'id': 'file-2', 'fileName': 'report.pdf', 'title': 'Doc B'},
      ],
    );

    await tester.tap(find.text('Doc A'));
    await settleUntil(tester, () => client.requested.length == 1);
    await tester.tap(find.text('Doc B'));
    await settleUntil(tester, () => client.requested.length == 2);
    await pumpUntilRealIo(
      tester,
      () =>
          tempFiles().length == 2 &&
          tempFiles().every((f) => f.lengthSync() > 0),
    );

    final files = tempFiles();
    expect(
      files,
      hasLength(2),
      reason:
          'both documents must survive their own temp names — '
          'the raw name let report.pdf overwrite report.pdf',
    );
    expect(
      files.map((f) => f.readAsStringSync()).toSet(),
      containsAll(['PDF-A body', 'PDF-B body']),
    );
  });

  testWidgets('a name without an extension takes it from the served '
      'content-type', (tester) async {
    client.contentType = 'text/markdown; charset=utf-8';
    await pumpSidebar(
      tester,
      documents: const <Map<String, dynamic>>[
        {'id': 'file-3', 'fileName': 'notes', 'title': 'No extension'},
      ],
    );

    await tester.tap(find.text('No extension'));
    await pumpUntilRealIo(tester, () => tempFiles().isNotEmpty);

    final files = tempFiles();
    expect(files, hasLength(1));
    expect(
      files.single.path,
      endsWith('.md'),
      reason:
          'the served Content-Type carries the type the metadata '
          'name lacks — <id>.bin hides it from the OS viewer',
    );
  });

  testWidgets('a markdown document renders in-app, not through the OS '
      'viewer', (tester) async {
    // OpenFilex finds no markdown viewer on stock Android/iOS: the fetch
    // succeeded and the rung then answered "could not open". The rung
    // renders .md itself instead of handing it to the OS.
    client.body = Uint8List.fromList(
      utf8.encode('# Service Report\n\nBody text.'),
    );
    client.contentType = 'text/markdown';
    await pumpSidebar(
      tester,
      documents: const <Map<String, dynamic>>[
        {'id': 'file-4', 'fileName': 'notes.md', 'title': 'Md doc'},
      ],
    );
    final logs = captureLogs();

    await tester.tap(find.text('Md doc'));
    await pumpUntilRealIo(
      tester,
      () => logs.any((l) => l.contains('markdown_pushed')),
    );
    await tester.pump();
    await tester.pump();

    expect(
      find.text('Service Report'),
      findsOneWidget,
      reason:
          'the markdown renders in-app — no OS viewer exists for '
          '.md on stock Android/iOS',
    );
    expect(
      find.text(tr('sidebar.documentOpenError')),
      findsNothing,
      reason:
          'the OS-open verb was skipped for markdown — its failure '
          'notice must not answer a document that did render',
    );
  });

  testWidgets('a mid-stream failure answers the notice and leaves no '
      'partial temp file', (tester) async {
    // The streamed fetch owns the temp file: when the connection dies
    // mid-download the partial file must not survive as a truncated
    // document a viewer could open. Regression pin for the cleanup rung
    // (it passes on the buffering implementation too — that one never
    // reached the write).
    client.chunkBodiesByFileId['file-5'] = ['%PDF-1.4 partial '];
    client.streamError = Exception('connection reset mid-stream');
    await pumpSidebar(
      tester,
      documents: const <Map<String, dynamic>>[
        {'id': 'file-5', 'fileName': 'truncated.pdf', 'title': 'Cut doc'},
      ],
    );
    final logs = captureLogs();

    await tester.tap(find.text('Cut doc'));
    await pumpUntilRealIo(
      tester,
      () => logs.any((l) => l.contains('stream_failed')),
    );
    await tester.pump();

    expect(
      tempFiles(),
      isEmpty,
      reason:
          'the partial download must be cleaned up, not left as a '
          'truncated document',
    );
  });

  testWidgets('the markdown temp file is deleted when the viewer page '
      'pops', (tester) async {
    // The unique temp name made every open a fresh file nothing removed —
    // repeated browsing accumulated one copy per tap in the shared temp
    // dir (#3379 review). The in-app markdown viewer holds no external
    // reader: its file goes when the route pops.
    client.body = Uint8List.fromList(
      utf8.encode('# Service Report\n\nBody text.'),
    );
    client.contentType = 'text/markdown';
    await pumpSidebar(
      tester,
      documents: const <Map<String, dynamic>>[
        {'id': 'file-8', 'fileName': 'notes.md', 'title': 'Pop doc'},
      ],
    );
    final logs = captureLogs();

    await tester.tap(find.text('Pop doc'));
    await pumpUntilRealIo(
      tester,
      () => logs.any((l) => l.contains('markdown_pushed')),
    );
    await tester.pump();
    expect(find.text('Service Report'), findsOneWidget);
    expect(tempFiles(), isNotEmpty);

    final NavigatorState nav = tester.state(find.byType(Navigator));
    nav.pop();
    await pumpUntilRealIo(tester, () => tempFiles().isEmpty);
    await tester.pump();
    expect(
      tempFiles(),
      isEmpty,
      reason:
          'the markdown viewer owns its temp file — popped, it is '
          'removed, not left to accumulate',
    );
  });

  testWidgets('stale temp files are swept at the next open — fresh and '
      'foreign files are untouched', (tester) async {
    // The OS-open handoff cannot be awaited: deleting the file when
    // OpenFilex returns races the external viewer still reading it. The
    // growth bound is a staleness sweep instead — only the rung's OWN
    // naming pattern, only past the staleness age.
    final stale = File('${tmpDir.path}/old-doc_1700000000000000_report.pdf')
      ..writeAsStringSync('stale bytes')
      ..setLastModifiedSync(DateTime.now().subtract(const Duration(hours: 25)));
    final fresh = File('${tmpDir.path}/new-doc_1900000000000000_report.pdf')
      ..writeAsStringSync('fresh bytes');
    final foreign = File('${tmpDir.path}/unrelated.txt')
      ..writeAsStringSync('not ours')
      ..setLastModifiedSync(DateTime.now().subtract(const Duration(hours: 25)));
    await pumpSidebar(
      tester,
      documents: const <Map<String, dynamic>>[
        {'id': 'file-7', 'fileName': 'recent.pdf', 'title': 'Sweep doc'},
      ],
    );

    await tester.tap(find.text('Sweep doc'));
    await pumpUntilRealIo(
      tester,
      () => tempFiles().any((f) => f.path.contains('file-7_')),
      reason:
          'the fetch wrote its own temp file — the sweep ran before '
          'it, so the assertions below read the post-sweep state',
    );
    await tester.pump();

    expect(
      tempFiles().map((f) => f.path),
      isNot(contains(stale.path)),
      reason: 'the swept pattern + past the staleness age → gone',
    );
    expect(
      File(fresh.path).existsSync(),
      isTrue,
      reason: 'a fresh temp file may still be a live viewer payload',
    );
    expect(
      File(foreign.path).existsSync(),
      isTrue,
      reason: 'the sweep never touches files outside its own pattern',
    );
  });

  testWidgets('markdown served under a misnamed extension still renders '
      'in-app', (tester) async {
    // A metadata name with a wrong-but-present extension (report.txt)
    // keeps that name — but the server knows better: text/markdown. The
    // OS-open handoff would answer "could not open" for a document the
    // web twin renders; the served type decides.
    client.body = Uint8List.fromList(
      utf8.encode('# Misnamed Report\n\nBody text.'),
    );
    client.contentType = 'text/markdown';
    await pumpSidebar(
      tester,
      documents: const <Map<String, dynamic>>[
        {'id': 'file-9', 'fileName': 'report.txt', 'title': 'Misnamed'},
      ],
    );
    final logs = captureLogs();

    await tester.tap(find.text('Misnamed'));
    await pumpUntilRealIo(
      tester,
      () => logs.any((l) => l.contains('markdown_pushed')),
    );
    await tester.pump();
    await tester.pump();

    expect(
      find.text('Misnamed Report'),
      findsOneWidget,
      reason:
          'the served text/markdown type routes to the in-app '
          'viewer despite the .txt name',
    );
    expect(find.text(tr('sidebar.documentOpenError')), findsNothing);
  });

  testWidgets('a temp-dir failure answers the notice, not a crash', (
    tester,
  ) async {
    // The streaming fetch owns the temp write; the temp directory it
    // opens can fail (the plugin absent, the dir unwritable) — the rung
    // answers the honest notice like every other failure, never an
    // uncaught throw from a tap handler.
    PathProviderPlatform.instance = ThrowingPathProviderPlatform();
    await pumpSidebar(
      tester,
      documents: const <Map<String, dynamic>>[
        {'id': 'file-6', 'fileName': 'report.pdf', 'title': 'Tmp doc'},
      ],
    );

    await tester.tap(find.text('Tmp doc'));
    await settleUntil(
      tester,
      () => find.text(tr('sidebar.documentOpenError')).evaluate().isNotEmpty,
    );

    expect(tester.takeException(), isNull);
  });
}

/// A platform fake whose temp path answers with a throw — the temp dir is
/// unavailable, the shape the open rung must survive honestly.
class ThrowingPathProviderPlatform extends PathProviderPlatform {
  @override
  Future<String?> getTemporaryPath() async {
    throw Exception('temp dir unavailable');
  }
}

import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_markdown/flutter_markdown.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/design_system/components/ds_button.dart';
import 'package:genie_ai_mobile/design_system/components/ds_spinner.dart';
import 'package:genie_ai_mobile/okf/concept_browser_controller.dart';
import 'package:genie_ai_mobile/okf/concept_browser_repository.dart';
import 'package:genie_ai_mobile/okf/markdown_chunker.dart';
import 'package:genie_ai_mobile/okf/concept_browser_screen.dart';
import 'package:genie_ai_mobile/services/i18n_service.dart';
import 'package:genie_ai_mobile/utils/theme_manager.dart';
import 'package:openapi/api.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';

import 'helpers/browser_fakes.dart';

class FakePathProviderPlatform extends PathProviderPlatform {
  final String documentsPath;
  FakePathProviderPlatform(this.documentsPath);

  @override
  Future<String?> getApplicationDocumentsPath() async => documentsPath;
}

void main() {
  late FakeConceptBrowserRepository fake;
  late ProviderContainer container;
  late Directory docsDir;

  setUpAll(() async {
    docsDir = await Directory.systemTemp.createTemp('okf-browser-test');
    PathProviderPlatform.instance = FakePathProviderPlatform(docsDir.path);
  });

  tearDownAll(() async {
    // Best-effort: the AV can hold the fresh .md long enough to fail an
    // eager delete; leftover temp files are harmless.
    try {
      await docsDir.delete(recursive: true);
    } on FileSystemException catch (_) {}
  });

  setUp(() {
    fake = FakeConceptBrowserRepository();
    container = ProviderContainer(
      overrides: [conceptBrowserRepositoryProvider.overrideWithValue(fake)],
    );
    addTearDown(container.dispose);
    final tm = ThemeManager();
    tm.setTheme('light');
    tm.setFontSize(50.0);
    tm.setConfiguration({});
  });

  Future<void> pumpBrowser(
    WidgetTester tester, {
    String? initialConceptId,
    String? initialBundleVersion,
  }) async {
    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        // NoSplash: this host's GPU cannot verify the ink_sparkle fragment
        // ("Runtime stages buffer failed verification") — the known
        // machine-level flake that hits whichever test taps hardest.
        // Every contract in this file is tap → state, not ripple decoration.
        child: MaterialApp(
          theme: ThemeData(splashFactory: NoSplash.splashFactory),
          home: ConceptBrowserScreen(
            repoId: 'repo-a',
            initialConceptId: initialConceptId,
            initialBundleVersion: initialBundleVersion,
          ),
        ),
      ),
    );
    await tester.pump(); // the post-frame open fires on the first frame's tail
    await tester.pump(); // the loading state rebuilds
  }

  /// Wires ONE concept carrying [body] into the fake, opens its card
  /// pane, and returns the concatenated markdown source the pane
  /// renders — the shared half of every preview-bound test below (the
  /// rendered `MarkdownBody.data` is the preview text the bound
  /// produced, so a soft space inside a run is visible in it).
  Future<String> renderConceptBody(WidgetTester tester, String body) async {
    fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
    fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1', body: body)};
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    return tester
        .widgetList<MarkdownBody>(find.byType(MarkdownBody))
        .map((b) => b.data)
        .join();
  }

  testWidgets(
    'while the first page is in flight the screen answers the spinner arm',
    (tester) async {
      fake.holdTree('repo-a');
      await pumpBrowser(tester);
      expect(find.byType(DsSpinner), findsOneWidget);
    },
  );

  testWidgets('a loaded tree with no selection answers the select-hint arm', (
    tester,
  ) async {
    fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
    await pumpBrowser(tester);
    expect(find.text(tr('okfBrowser.selectHint')), findsOneWidget);
  });

  testWidgets(
    // The Vue browser's tree is the editor's own OkfConceptList: index.md is
    // the ROOT row (twist + index badge) and every other concept renders as
    // its child (2026-11-20, David: "THE TREE VIEW MUST BE THE INDEX.MD AND
    // CONCEPTS FROM THE REPOSITORY BEING BROWSED"). The old mobile screen
    // rendered a flat paged list instead.
    'the tree renders the index root with its badge and the concepts under it',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(3, [
        row('kenya-gov', isIndex: true),
        row('c1'),
        row('c2'),
      ]);
      await pumpBrowser(tester);
      expect(find.text('Title kenya-gov'), findsOneWidget);
      expect(find.text(tr('okfBrowser.indexBadge')), findsOneWidget);
      expect(find.text('Title c1'), findsOneWidget);
      expect(find.text('Title c2'), findsOneWidget);
    },
  );

  testWidgets('the twist collapses and re-expands the index children', (
    tester,
  ) async {
    fake.pagesByRepo['repo-a'] = page(2, [
      row('the-index', isIndex: true),
      row('c1'),
    ]);
    await pumpBrowser(tester);
    expect(find.text('Title c1'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('okf-browser-twist')));
    await tester.pump();
    expect(find.text('Title c1'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('okf-browser-twist')));
    await tester.pump();
    expect(find.text('Title c1'), findsOneWidget);
  });

  testWidgets(
    // The Vue browser is a dialog with a CLOSE action (2026-11-20, David:
    // "once you are in the browser you cannot get out"). The mobile screen
    // carries the same explicit close in its app bar.
    //
    // NoSplash: this host's GPU cannot verify the ink_sparkle fragment
    // ("Runtime stages buffer failed verification" — the known machine-level
    // flake), and a route push + tap here exercises the ripple every run.
    // The contract under test is tap → pop, not the ripple's decoration.
    'the app-bar close pops the browser back to what opened it',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: ThemeData(splashFactory: NoSplash.splashFactory),
            home: Scaffold(body: const Text('underneath')),
          ),
        ),
      );
      final nav = tester.state<NavigatorState>(find.byType(Navigator));
      nav.push(
        MaterialPageRoute<void>(
          builder: (_) => const ConceptBrowserScreen(repoId: 'repo-a'),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('underneath'), findsNothing);
      await tester.tap(find.byKey(const ValueKey('okf-browser-close')));
      await tester.pumpAndSettle();
      expect(find.text('underneath'), findsOneWidget);
    },
  );

  testWidgets('the tree filter narrows the rows by title', (tester) async {
    fake.pagesByRepo['repo-a'] = page(3, [
      row('the-index', isIndex: true),
      row('payments'),
      row('health'),
    ]);
    await pumpBrowser(tester);
    await tester.enterText(
      find.byKey(const ValueKey('okf-browser-filter')),
      'pay',
    );
    await tester.pump();
    expect(find.text('Title payments'), findsOneWidget);
    expect(find.text('Title health'), findsNothing);
    expect(
      container.read(conceptBrowserControllerProvider).rows.length,
      3,
    ); // the filter is view-local: the loaded rows stay loaded
  });

  testWidgets(
    'a loaded tree renders its rows and Show-more while the tree is incomplete',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(
        conceptBrowserPageSize + 5,
        List.generate(conceptBrowserPageSize, (i) => row('c$i')),
      );
      await pumpBrowser(tester);
      expect(
        find.text('Title c0'),
        findsOneWidget,
      ); // ListView builds lazily: top rows only
      expect(
        find.byKey(const ValueKey('okf-browser-show-more')),
        findsOneWidget,
      );
      expect(
        container.read(conceptBrowserControllerProvider).rows.length,
        conceptBrowserPageSize,
      );
    },
  );

  testWidgets('a complete tree hides Show-more', (tester) async {
    fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
    await pumpBrowser(tester);
    expect(find.byKey(const ValueKey('okf-browser-show-more')), findsNothing);
  });

  testWidgets('tapping a row shows the markdown title and body', (
    tester,
  ) async {
    fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
    fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1')};
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    expect(find.text('Title c1'), findsWidgets); // row + pane title
    expect(find.text('Body of c1'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('okf-browser-back-to-list')),
      findsOneWidget,
    );
  });

  testWidgets('duplicate links dedupe to one chip', (tester) async {
    fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
    fake.cardsByRepo['repo-a'] = {
      'c1': card('repo-a', 'c1', links: ['c2', 'c2', 'c3']),
    };
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    expect(find.byKey(const ValueKey('okf-browser-chip-c2')), findsOneWidget);
    expect(find.byKey(const ValueKey('okf-browser-chip-c3')), findsOneWidget);
  });

  testWidgets(
    'an author-link object renders its label and taps to its target',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
      fake.cardsByRepo['repo-a'] = {
        'c1': card(
          'repo-a',
          'c1',
          objectLinks: [
            ConceptCardLink(
              toConceptId: 'c2',
              label: 'Voyager 1 Saturn Encounter',
            ),
          ],
        ),
        'c2': card('repo-a', 'c2'),
      };
      await pumpBrowser(tester);
      await tester.tap(find.text('Title c1'));
      await tester.pump();
      // The chip's TEXT is the link's label, not the tree title, and the key
      // is the resolved target — the Vue browser's contract.
      expect(find.text('Voyager 1 Saturn Encounter'), findsOneWidget);
      expect(find.byKey(const ValueKey('okf-browser-chip-c2')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('okf-browser-chip-c2')));
      await tester.pump();
      expect(
        container.read(conceptBrowserControllerProvider).selected?.conceptId,
        'c2',
      );
    },
  );

  testWidgets(
    'a legacy target link strips .md and falls back to the tree title',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
      fake.cardsByRepo['repo-a'] = {
        'c1': card(
          'repo-a',
          'c1',
          objectLinks: [ConceptCardLink(target: 'c2.md')],
        ),
      };
      await pumpBrowser(tester);
      await tester.tap(find.text('Title c1'));
      await tester.pump();
      expect(find.byKey(const ValueKey('okf-browser-chip-c2')), findsOneWidget);
      // The stacked panes render the tree row AND the chip (labelled by the
      // tree-title fallback) — the Vue browser renders the same pair.
      expect(find.text('Title c2'), findsNWidgets(2));
    },
  );

  testWidgets('a self-link renders no chip', (tester) async {
    fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
    fake.cardsByRepo['repo-a'] = {
      'c1': card(
        'repo-a',
        'c1',
        objectLinks: [ConceptCardLink(toConceptId: 'c1', label: 'Myself')],
      ),
    };
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    expect(find.text('Myself'), findsNothing);
    expect(find.byType(ActionChip), findsNothing);
  });

  testWidgets(
    // The 2026-11-20 emulator wedge: a serving card carried a 249k-char
    // body and one whole-document MarkdownBody wedged the raster pipeline
    // (the card pane painted nothing for minutes). The body now renders
    // through chunked lazy items — the full content, parsed by the
    // viewport.
    'a large body renders as bounded lazy chunks with the chips tail',
    (tester) async {
      final body = List.generate(
        120,
        (i) => '## Heading $i\n\nParagraph $i ${'z' * 130}.\n\n',
      ).join(); // ~19k chars -> ~5 chunks at 4096 (under the 20k preview cap)
      fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
      fake.cardsByRepo['repo-a'] = {
        'c1': card(
          'repo-a',
          'c1',
          body: body,
          objectLinks: [ConceptCardLink(toConceptId: 'c2', label: 'Related')],
        ),
      };
      await pumpBrowser(tester);
      await tester.tap(find.text('Title c1'));
      await tester.pump();

      final chunks = chunkMarkdownBody(body);
      expect(chunks.length, greaterThan(3));
      // The first chunk is on screen and keyed; the viewport only ever
      // parses the visible slice of a 19k body.
      expect(
        find.byKey(const ValueKey('okf-browser-md-chunk-0')),
        findsOneWidget,
      );
      expect(find.text('Heading 0', findRichText: true), findsOneWidget);
      // LAZY: the LAST heading is far off-viewport and not built yet — a
      // whole-document MarkdownBody would have it in the tree immediately.
      expect(find.text('Heading 119', findRichText: true), findsNothing);
      // Scrolling reaches it — the FULL body is in the list, nothing
      // truncated — and the chips tail follows it.
      var scrolled = false;
      for (var drag = 0; drag < 60 && !scrolled; drag++) {
        await tester.drag(
          find.byKey(const ValueKey('okf-browser-card-list')),
          const Offset(0, -500),
        );
        await tester.pump();
        scrolled = find
            .text('Related', findRichText: true)
            .evaluate()
            .isNotEmpty;
      }
      expect(scrolled, isTrue, reason: 'the chips tail follows the full body');
      expect(find.text('Heading 119', findRichText: true), findsOneWidget);
      // Under the preview cap: nothing was dropped, so no notice.
      expect(
        find.byKey(const ValueKey('okf-browser-truncated-notice')),
        findsNothing,
      );
    },
  );

  testWidgets(
    // #2169: the pane renders a BOUNDED preview. A concept may carry up to
    // the deployment's ceiling (~250 000 characters); the pane shows the
    // first 20 000 and says so — the user learns the document continues
    // instead of believing it ended here.
    'an over-long body renders a bounded preview with the truncation notice',
    (tester) async {
      final body = List.generate(
        100,
        (i) => 'Paragraph $i ${'z' * 280}.\n\n',
      ).join(); // ~30k chars -> past the 20k preview cap
      fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
      fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1', body: body)};
      await pumpBrowser(tester);
      await tester.tap(find.text('Title c1'));
      await tester.pump();

      expect(
        find.byKey(const ValueKey('okf-browser-truncated-notice')),
        findsOneWidget,
      );
    },
  );

  testWidgets('a fenced code block is never broken by the preview bound', (
    tester,
  ) async {
    // The runs inside a fenced block are DATA (a base64 blob, a hex
    // digest): a soft space every 500 characters makes the blob
    // undecodable, and the truncation notice does not say the preview
    // rewrote it.
    final blob = 'A' * 1200;
    final body = 'Intro\n\n```\n$blob\n```\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains(blob));
  });

  testWidgets('an inline code span is never broken by the preview bound', (
    tester,
  ) async {
    // #2114: a code span's content is parsed LITERALLY by the markdown
    // reader — a soft space inside `sha256=<600 hex chars>` corrupts the
    // checksum the user copies from the rendered document. The span is a
    // literal region like a fenced block: its runs stay whole.
    final blob = 'A' * 1200;
    final body = 'Intro\n\n`sha256=$blob`\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains('sha256=$blob'));
  });

  testWidgets('a link destination is never broken by the preview bound', (
    tester,
  ) async {
    // #2114: the `]( … )` destination is parsed LITERALLY too — a soft
    // space inside a long URL is a broken URL and the image never loads.
    final blob = 'A' * 1200;
    final url = 'https://cdn/x/$blob.png';
    final body = 'Intro\n\n![c]($url)\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains(url));
  });

  testWidgets('a long prose run outside literal regions is still broken', (
    tester,
  ) async {
    // The defence itself: one unbroken run in PROSE is what makes the
    // markdown inline parser backtrack quadratically, so the soft space
    // must keep firing there — exempting the literal regions must not
    // disable the bound.
    final run = 'A' * 1200;
    final body = 'Intro\n\n$run tail\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered.contains(run), isFalse, reason: 'prose run got a break');
  });

  testWidgets('an autolink destination is never broken by the preview bound', (
    tester,
  ) async {
    // Global review round 2: `<scheme:…>` autolinks are literal regions
    // too — the reader carries the URL verbatim, so a soft space inside
    // one corrupts exactly the data #2114 says must survive.
    final run = 'A' * 1200;
    final url = 'https://cdn/x/$run.png';
    final body = 'Intro\n\n<$url>\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains(url));
  });

  testWidgets('an inline HTML tag is never broken by the preview bound', (
    tester,
  ) async {
    // Raw HTML rides the body verbatim (the no-HTML extension keeps it
    // from EXECUTING, not from displaying) — a soft space inside an
    // attribute's base64 blob rewrites the text the reader is shown.
    final run = 'A' * 1200;
    final body = 'Intro\n\n<img src="data:image/png;base64,$run">\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains('base64,$run'));
  });

  testWidgets('a label carrying a code span still exempts its destination', (
    tester,
  ) async {
    // Global review round 2: brackets inside a code span are literal —
    // the bundled reader parses [`x]`y](dest) as a real link, but the
    // backscan took the span's `]` for a real inner closer, consumed the
    // label's opener and answered false → the bound broke the URL.
    final run = 'A' * 1200;
    final url = 'https://cdn/x/$run.png';
    final body = 'Intro\n\n[`x]`y]($url)\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains(url));
  });

  testWidgets('an escape before whitespace does not extend a destination', (
    tester,
  ) async {
    // CommonMark escapes apply only before ASCII punctuation: `\ ` is a
    // literal backslash and the space still ENDS a bare destination —
    // the reader renders prose, so the run after it must stay bound.
    // The scanner skipped the space as an escape pair and closed on a
    // later `)`, exempting prose (over-exemption the divergence list did
    // not name).
    final run = 'A' * 1200;
    final body = 'Intro\n\n[a](b\\ $run)x)\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(
      rendered.contains(run),
      isFalse,
      reason: 'escaped-space prose run got a break',
    );
  });

  testWidgets('a code span crossing the scan window stays whole', (
    tester,
  ) async {
    // The scan window pins the window invariant: the consumer never
    // consults offsets at or past the 20k preview cap, and a region
    // whose opener sits inside but whose closer lies beyond records to
    // the edge. The span here opens at 19 298 and closes at 20 499:
    // 701 A's sit inside the window and the run bound's candidate break
    // lands at the 500th — deleting the edge-record leaves that break
    // in, splitting the prefix and turning this red (`end - 1` by
    // contrast is behavior-inert: the candidate break stays inside the
    // shrunken record and the last in-window A can never host a break).
    // The lead is punctuation so the lead inserts no breaks of its own
    // and the preview cut sits exactly at the cap.
    const cap = 20000;
    final lead = '- ' * 9648; // 19 296 non-alnum chars
    final blob = 'A' * 1200;
    final body = '$lead\n\n`$blob`\n\nTail';
    final openerAt = body.indexOf('`');
    final blobStart = openerAt + 1;
    final inWindow = cap - blobStart;
    expect(openerAt, lessThan(cap), reason: 'test setup: opener inside');
    expect(
      blobStart + blob.length,
      greaterThan(cap),
      reason: 'test setup: closer beyond the window',
    );
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains(blob.substring(0, inWindow)));
  });

  testWidgets('a ]( … ) with no link label is not a literal region', (
    tester,
  ) async {
    // The global review of this fix: CommonMark renders `](x)` in bare
    // prose as TEXT — no `[label` opener, no link. Exempting its run
    // would let the quadratic backtrack the bound exists to prevent come
    // back through ordinary prose. The run must still get its break.
    final run = 'A' * 1200;
    final body = 'Intro\n\nsee ](https://cdn/x/$run).png\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered.contains(run), isFalse, reason: 'no label, no exemption');
  });

  testWidgets('an escaped ]( is not a destination', (tester) async {
    // `\](` is a literal bracket pair in CommonMark — the destination
    // scan must not open on it (and the run inside stays prose).
    final run = 'A' * 1200;
    final body = 'Intro\n\nsee \\](https://cdn/x/$run).png\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered.contains(run), isFalse, reason: 'escaped ]( stays prose');
  });

  testWidgets('a label with an escaped ] still exempts its destination', (
    tester,
  ) async {
    // The bundled reader parses `[a\]b](dest)` as a real link (the `\]`
    // is literal label content) — the exemption must reach the
    // destination too, or the bound corrupts a URL the reader keeps
    // whole (the fix-review round-1 finding).
    final run = 'A' * 1200;
    final url = 'https://cdn/x/$run.png';
    final body = 'Intro\n\n[a\\]b]($url)\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains(url));
  });

  testWidgets('a label with a nested [ still exempts its destination', (
    tester,
  ) async {
    // The bundled reader parses `[a[b]](dest)` as a real link too —
    // the backscan must skip the balanced inner bracket pair, not
    // abort on the first unescaped `]`.
    final run = 'A' * 1200;
    final url = 'https://cdn/x/$run.png';
    final body = 'Intro\n\n[a[b]]($url)\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains(url));
  });

  testWidgets(
    'a label with an escaped bracket inside a nested pair still exempts',
    (tester) async {
      // The fix-review round-2 finding: walking BACKWARD, a backslash
      // escapes the character AFTER it — one already passed — so the
      // skip must consume the backslash alone. The bundled reader
      // parses `[x[\*]y](dest)` as a real link; a skip that also ate
      // the inner `[` answered "no label" and the bound corrupted the
      // destination.
      final run = 'A' * 1200;
      final url = 'https://cdn/x/$run.png';
      final body = 'Intro\n\n[x[\\*]y]($url)\n\nTail';
      final rendered = await renderConceptBody(tester, body);
      expect(rendered, contains(url));
    },
  );

  testWidgets('an angle-bracket destination is never broken', (tester) async {
    // CommonMark allows SPACES inside a `<…>` destination, so the bare
    // scan's whitespace termination would leave a long run inside one
    // unexempted — the corruption #2114 set out to prevent. The `<…>`
    // shape is its own literal region.
    final run = 'A' * 1200;
    final url = 'https://cdn/x/$run b.png';
    final body = 'Intro\n\n![c](<$url>)\n\nTail';
    final rendered = await renderConceptBody(tester, body);
    expect(rendered, contains(url));
  });

  testWidgets('a single-paragraph body still renders exactly one chunk', (
    tester,
  ) async {
    fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
    fake.cardsByRepo['repo-a'] = {
      'c1': card('repo-a', 'c1', body: 'Body of c1'),
    };
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    expect(
      find.byKey(const ValueKey('okf-browser-md-chunk-0')),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('okf-browser-md-chunk-1')), findsNothing);
  });

  testWidgets(
    // The 2026-11-20 review finding: a failed CARD fetch used to swap the
    // WHOLE screen for an error page — the tree vanished and nothing could
    // recover it. The Vue browser keeps the tree and shows the error inside
    // the content pane; the mobile mirror does the same, and a later
    // successful select clears the stale failure.
    'a failed card fetch keeps the tree and the error clears on the next read',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
      fake.cardsByRepo['repo-a'] = {'c2': card('repo-a', 'c2')};
      fake.cardThrows['c1'] = Exception('backend 500');
      await pumpBrowser(tester);
      await tester.tap(find.text('Title c1'));
      await tester.pump();
      // The tree is still here (the finding: it used to vanish)...
      expect(find.text('Title c2'), findsOneWidget);
      // ...and the pane shows the failure.
      expect(find.textContaining('backend 500'), findsOneWidget);
      // A later successful read clears it.
      fake.cardThrows.remove('c1');
      fake.cardsByRepo['repo-a']!['c1'] = card('repo-a', 'c1');
      await tester.tap(find.text('Title c2'));
      await tester.pump();
      await tester.tap(find.text('Title c1'));
      await tester.pump();
      expect(find.textContaining('backend 500'), findsNothing);
      expect(find.text('Body of c1'), findsOneWidget);
    },
  );

  testWidgets(
    // The 2026-11-20 review finding: Show-more fired extend() fire-and-
    // forget and extend rethrows 401 — an unhandled zone error on a live
    // path. The press is _guarded like every other entry point.
    'a session-expired Show-more press stays a guarded no-op',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(
        conceptBrowserPageSize + 5,
        List.generate(conceptBrowserPageSize, (i) => row('c$i')),
      );
      fake.treeThrowOnCall[2] = ApiException(401, 'session dead');
      await pumpBrowser(tester);
      expect(
        find.byKey(const ValueKey('okf-browser-show-more')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const ValueKey('okf-browser-show-more')));
      await tester.pump(); // the guarded catch swallows the rethrow
      final s = container.read(conceptBrowserControllerProvider);
      expect(s.extending, isFalse);
    },
  );

  testWidgets(
    // The smoke seeds legacy relative targets: './beta.md' strips to 'beta'
    // — './beta' is an id nothing holds and the chip would tap into the
    // unavailable arm.
    'a legacy dot-slash-prefixed target resolves to its concept id',
    (tester) async {
      fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('beta')]);
      fake.cardsByRepo['repo-a'] = {
        'c1': card(
          'repo-a',
          'c1',
          objectLinks: [ConceptCardLink(target: './beta.md')],
        ),
        'beta': card('repo-a', 'beta'),
      };
      await pumpBrowser(tester);
      await tester.tap(find.text('Title c1'));
      await tester.pump();
      expect(
        find.byKey(const ValueKey('okf-browser-chip-beta')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const ValueKey('okf-browser-chip-beta')));
      await tester.pump();
      expect(
        container.read(conceptBrowserControllerProvider).selected?.conceptId,
        'beta',
      );
    },
  );

  testWidgets(
    // The 2026-11-20 review finding: the WRITE-failure catch toasted the
    // empty-body message — a disk-full or locked file told the user the
    // concept has no content, which is false.
    'a failed download says so — not that the concept is empty',
    (tester) async {
      final previous = PathProviderPlatform.instance;
      addTearDown(() => PathProviderPlatform.instance = previous);
      // A documents path under a missing directory: every write throws.
      PathProviderPlatform.instance = FakePathProviderPlatform(
        '${docsDir.path}/no-such-dir',
      );
      fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
      fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1')};
      await pumpBrowser(tester);
      await tester.tap(find.text('Title c1'));
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('okf-browser-download')));
      // The failing write is REAL async I/O — it completes (and fires the
      // catch) only in real time, outside the fake zone.
      await tester.runAsync(() async {
        for (var i = 0; i < 40; i++) {
          await Future<void>.delayed(const Duration(milliseconds: 50));
        }
      });
      // The catch ran in real time; the toast renders on the next frame.
      await tester.pump();
      await tester.pump();
      expect(find.text(tr('okfBrowser.downloadFailed')), findsOneWidget);
      await tester.pump(const Duration(seconds: 5));
    },
  );

  testWidgets('tapping a chip is a forward visit — history grows', (
    tester,
  ) async {
    fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
    fake.cardsByRepo['repo-a'] = {
      'c1': card('repo-a', 'c1', links: ['c2']),
      'c2': card('repo-a', 'c2'),
    };
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('okf-browser-chip-c2')));
    await tester.pump();
    final s = container.read(conceptBrowserControllerProvider);
    expect(s.selected?.conceptId, 'c2');
    expect(s.history.map((h) => h.conceptId), ['c1', 'c2']);
    expect(s.historyIndex, 1);
  });

  testWidgets('back and forward enable per history boundaries', (tester) async {
    fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
    fake.cardsByRepo['repo-a'] = {
      'c1': card('repo-a', 'c1', links: ['c2']),
      'c2': card('repo-a', 'c2'),
    };
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    DsButton back() =>
        tester.widget<DsButton>(find.byKey(const ValueKey('okf-browser-back')));
    DsButton forward() => tester.widget<DsButton>(
      find.byKey(const ValueKey('okf-browser-forward')),
    );
    expect(back().disabled, isTrue); // first entry: nothing behind
    expect(forward().disabled, isTrue); // also the last entry: nothing ahead
    await tester.tap(find.byKey(const ValueKey('okf-browser-chip-c2')));
    await tester.pump();
    expect(back().disabled, isFalse);
    expect(forward().disabled, isTrue);
    await tester.tap(find.byKey(const ValueKey('okf-browser-back')));
    await tester.pump();
    expect(
      container.read(conceptBrowserControllerProvider).selected?.conceptId,
      'c1',
    );
    expect(forward().disabled, isFalse);
    expect(back().disabled, isTrue);
  });

  testWidgets(
    'a fenced or missing repo answers the unavailable arm, never a toast',
    (tester) async {
      fake.treeThrows['repo-a'] = ApiException(404, 'REPO_NOT_FOUND');
      await pumpBrowser(tester);
      expect(find.text(tr('okfBrowser.unavailable')), findsOneWidget);
      expect(find.byType(SnackBar), findsNothing);
    },
  );

  testWidgets('downloading an empty body is an honest no-op with a notice', (
    tester,
  ) async {
    fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
    fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1', body: '')};
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('okf-browser-download')));
    await tester.pump();
    expect(find.byType(SnackBar), findsOneWidget);
    final markdownFiles = docsDir.listSync().whereType<File>().where(
      (f) => f.path.endsWith('.md'),
    );
    expect(markdownFiles, isEmpty); // no zero-byte artifact
    await tester.pump(
      const Duration(seconds: 5),
    ); // let the snack dismiss (no pending timer)
  });

  testWidgets('downloading a body lands a local .md file', (tester) async {
    fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
    fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1')};
    await pumpBrowser(tester);
    await tester.tap(find.text('Title c1'));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('okf-browser-download')));
    await tester.pump();
    // The write is REAL async I/O: outside the test's FakeAsync it only
    // lands via tester.runAsync. The empty-body test above already pins the
    // zero-byte class the honest way (an empty body writes NO file at all);
    // a body-length assertion here would fight the harness — dart:io's
    // write chain is gated by the fake zone and the fresh file is AV-locked
    // on this host — so the widget-level contract is the existence delta:
    // non-empty body -> exactly one .md file. The content equals
    // `selected.body` verbatim by construction and is exercised live at the
    // emulator gate.
    List<File> markdownFiles = [];
    await tester.runAsync(() async {
      final deadline = DateTime.now().add(const Duration(seconds: 5));
      while (DateTime.now().isBefore(deadline)) {
        markdownFiles = docsDir
            .listSync()
            .whereType<File>()
            .where((f) => f.path.endsWith('.md'))
            .toList();
        if (markdownFiles.isNotEmpty) return;
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }
    });
    expect(markdownFiles, hasLength(1));
    await tester.pump(const Duration(seconds: 5));
  });

  group('the cited version pin', () {
    testWidgets('a deep-open with a pin reads that concept pinned', (
      tester,
    ) async {
      fake.pagesByRepo['repo-a'] = page(1, [row('svc')]);
      fake.cardsByRepo['repo-a'] = {'svc': card('repo-a', 'svc')};
      await pumpBrowser(
        tester,
        initialConceptId: 'svc',
        initialBundleVersion: 'v7',
      );
      expect(fake.cardPins, ['v7']);
    });

    testWidgets('a tree tap reads unpinned (the tree lives at HEAD)', (
      tester,
    ) async {
      fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
      fake.cardsByRepo['repo-a'] = {
        'c1': card('repo-a', 'c1'),
        'c2': card('repo-a', 'c2'),
      };
      await pumpBrowser(
        tester,
        initialConceptId: 'c1',
        initialBundleVersion: 'v7',
      );
      final pinsBefore = List<String?>.from(fake.cardPins);
      await tester.tap(find.byKey(const ValueKey('okf-browser-row-c2')));
      await tester.pump();
      expect(fake.cardPins.sublist(pinsBefore.length), [null]);
    });

    testWidgets('a mismatching card raises the drift banner with both tokens', (
      tester,
    ) async {
      fake.pagesByRepo['repo-a'] = page(1, [row('svc')]);
      fake.cardsByRepo['repo-a'] = {
        'svc': card(
          'repo-a',
          'svc',
          bundleVersion: 9,
          mismatch: ConceptCardBundleVersionMismatch(
            requested: 'v7',
            served: 9,
          ),
        ),
      };
      await pumpBrowser(
        tester,
        initialConceptId: 'svc',
        initialBundleVersion: 'v7',
      );
      expect(
        find.byKey(const ValueKey('okf-browser-version-drift')),
        findsOneWidget,
      );
      expect(
        find.text(
          tr(
            'okfBrowser.versionDrift',
            args: {'requested': 'v7', 'served': '9'},
          ),
        ),
        findsOneWidget,
      );
    });

    testWidgets(
      'a versionless served row renders the dash, never the raw token',
      (tester) async {
        fake.pagesByRepo['repo-a'] = page(1, [row('svc')]);
        fake.cardsByRepo['repo-a'] = {
          'svc': card(
            'repo-a',
            'svc',
            mismatch: ConceptCardBundleVersionMismatch(
              requested: 'v7',
              served: null,
            ),
          ),
        };
        await pumpBrowser(
          tester,
          initialConceptId: 'svc',
          initialBundleVersion: 'v7',
        );
        expect(
          find.text(
            tr(
              'okfBrowser.versionDrift',
              args: {'requested': 'v7', 'served': '—'},
            ),
          ),
          findsOneWidget,
        );
      },
    );

    testWidgets(
      'back-to-list then re-tapping the cited entry restores the verdict',
      (tester) async {
        // The visit state owns the pin: the history caches the PINNED
        // card, so leaving the pane and re-tapping the cited row restores
        // it — the refetched-unpinned card must not silently replace the
        // verdict (the mobile twin of the web's #2326 hop).
        fake.pagesByRepo['repo-a'] = page(2, [row('svc'), row('c2')]);
        fake.cardsByRepo['repo-a'] = {
          'svc': card(
            'repo-a',
            'svc',
            bundleVersion: 9,
            mismatch: ConceptCardBundleVersionMismatch(
              requested: 'v7',
              served: 9,
            ),
          ),
          'c2': card('repo-a', 'c2'),
        };
        await pumpBrowser(
          tester,
          initialConceptId: 'svc',
          initialBundleVersion: 'v7',
        );
        expect(
          find.byKey(const ValueKey('okf-browser-version-drift')),
          findsOneWidget,
        );
        await tester.tap(
          find.byKey(const ValueKey('okf-browser-back-to-list')),
        );
        await tester.pump();
        expect(
          find.byKey(const ValueKey('okf-browser-version-drift')),
          findsNothing,
        );
        await tester.tap(find.byKey(const ValueKey('okf-browser-row-svc')));
        await tester.pump();
        expect(
          find.byKey(const ValueKey('okf-browser-version-drift')),
          findsOneWidget,
        );
        // The restore served the cached card — no second fetch.
        expect(fake.cardCalls, 1);
      },
    );

    testWidgets('an unpinned read never raises the banner', (tester) async {
      fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
      fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1')};
      await pumpBrowser(tester);
      await tester.tap(find.text('Title c1'));
      await tester.pump();
      expect(
        find.byKey(const ValueKey('okf-browser-version-drift')),
        findsNothing,
      );
    });

    testWidgets('the banner wears the warning token, not a literal', (
      tester,
    ) async {
      // The house rule (visual fidelity): assert the RESOLVED token, not a
      // copied hex — a palette change must move the banner with it, and a
      // banner demoted to the informational colour must fail here.
      fake.pagesByRepo['repo-a'] = page(1, [row('svc')]);
      fake.cardsByRepo['repo-a'] = {
        'svc': card(
          'repo-a',
          'svc',
          mismatch: ConceptCardBundleVersionMismatch(
            requested: 'v7',
            served: 9,
          ),
        ),
      };
      await pumpBrowser(
        tester,
        initialConceptId: 'svc',
        initialBundleVersion: 'v7',
      );
      final banner = find.byKey(const ValueKey('okf-browser-version-drift'));
      expect(banner, findsOneWidget);
      final text = tester.widget<Text>(
        find.descendant(of: banner, matching: find.byType(Text)),
      );
      expect(text.style?.color, ThemeManager().tokens.warning);
    });
  });
}

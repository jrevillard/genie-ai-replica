import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_markdown/flutter_markdown.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';
import 'package:openapi/api.dart';

import '../design_system/components/ds_button.dart';
import '../design_system/components/ds_input.dart';
import '../design_system/components/ds_spinner.dart';
import '../design_system/components/ds_state_display.dart';
import '../design_system/tokens/app_tokens.dart';
import '../design_system/tokens/radii.dart';
import '../design_system/tokens/spacing.dart';
import '../services/i18n_service.dart';
import '../utils/theme_manager.dart';
import 'concept_browser_controller.dart';
import 'markdown_chunker.dart';
import 'okf_browser_log.dart';

// The link-target normalizer's patterns, compiled ONCE (the /simplify
// review: three RegExp constructions per link per rebuild).
final RegExp _mdSuffixRe = RegExp(r'\.md$', caseSensitive: false);
final RegExp _conceptsPrefixRe = RegExp(r'^concepts/');
final RegExp _dotSlashPrefixRe = RegExp(r'^\./');
final RegExp _unsafeIdCharsRe = RegExp(r'[^A-Za-z0-9._-]');

/// The longest concept body the pane renders. A concept may carry up to the
/// deployment's ceiling (~250 000 characters); the pane shows a bounded
/// PREVIEW and says so (the truncation notice).
const int _maxPreviewChars = 20000;

/// The longest run of letters and digits a preview shows before a soft
/// space is inserted inside it.
///
/// One unbroken run (a base64 blob, a hex digest, a long identifier) is
/// what makes the markdown inline parser backtrack quadratically: on the
/// pinned markdown version, 20 000 characters in one run cost ~1.4 s on
/// the UI thread, the same characters broken every 500 cost ~4 ms. A run
/// inside a LITERAL region (fenced block, inline code span, link
/// destination) is exempt — see [_inlineLiteralRanges].
const int _previewRunWidth = 500;

/// The body the pane shows: the concept's markdown, bounded, and whether
/// the bound dropped anything.
///
/// The bound has two halves, and both matter:
///  - the LENGTH: a concept may carry up to the deployment's ceiling
///    (~250 000 characters), which freezes the UI thread on a phone;
///  - the longest unbroken run of letters and digits: the markdown inline
///    parser backtracks quadratically over one, and a naive cut CREATES
///    that shape (cutting a long line leaves a long run).
///
/// The cut never leaves an ill-formed string: a surrogate is not a letter
/// or a digit, so the run resets at one and a break can never land inside
/// a surrogate pair; a trailing lone high surrogate is dropped.
({String text, bool truncated}) _boundedPreview(String body) {
  if (body.length <= _maxPreviewChars && !_hasLongRun(body)) {
    return (text: body, truncated: false);
  }
  final fenced = _fencedCodeRanges(body);
  final inline = _inlineLiteralRanges(body, _maxPreviewChars);
  final buffer = StringBuffer();
  int run = 0;
  // The body characters the preview keeps — the breaks the preview inserts
  // count against the bound, so they cannot be the measure of what was
  // dropped.
  int kept = 0;
  for (var i = 0; i < body.length; i++) {
    if (buffer.length >= _maxPreviewChars) break;
    final int unit = body.codeUnitAt(i);
    buffer.writeCharCode(unit);
    kept++;
    if (!_isAlnum(unit)) {
      run = 0;
      continue;
    }
    run++;
    // A LITERAL region is never broken. A fenced block's content is
    // copied verbatim (a base64 blob or a hex digest broken by a soft
    // space decodes to nothing, and the truncation notice does not say
    // the preview rewrote it); an inline code span's checksum or a link
    // destination's URL corrupted the same way is the data the user
    // copies (#2114). The parser reads all three literally — an unbroken
    // run inside them costs no backtracking, so leaving them whole keeps
    // the renderer fast. The run continues across the region, so the
    // prose after it is still broken when it needs it.
    if (run >= _previewRunWidth &&
        buffer.length < _maxPreviewChars &&
        !_insideRanges(fenced, i) &&
        !_insideRanges(inline, i)) {
      buffer.write(' ');
      run = 0;
    }
  }
  String text = buffer.toString();
  if (text.isNotEmpty) {
    final int last = text.codeUnitAt(text.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) {
      text = text.substring(0, text.length - 1);
      kept--;
    }
  }
  // Truncated EXACTLY when body characters were dropped: the breaks the
  // preview inserts count against the bound, so the flag cannot be derived
  // from the body's length alone.
  return (text: text, truncated: kept < body.length);
}

/// The fenced code blocks' ranges (the ``` and ~~~ fences), as
/// (start, end) offsets into the body.
///
/// The preview must not alter a fenced block's content: the runs inside it
/// are data (a base64 blob, a hex digest), not prose.
List<(int, int)> _fencedCodeRanges(String body) {
  final ranges = <(int, int)>[];
  int? fenceStart;
  String? fenceMarker;
  var offset = 0;
  for (final line in body.split('\n')) {
    final trimmed = line.trimLeft();
    final isFence = trimmed.startsWith('```') || trimmed.startsWith('~~~');
    if (isFence) {
      if (fenceStart == null) {
        fenceStart = offset;
        fenceMarker = trimmed.substring(0, 3);
      } else if (trimmed.startsWith(fenceMarker!)) {
        ranges.add((fenceStart, offset + line.length));
        fenceStart = null;
        fenceMarker = null;
      }
    }
    offset += line.length + 1; // the newline the split consumed
  }
  if (fenceStart != null) {
    // An unterminated fence: everything from it on is code.
    ranges.add((fenceStart, body.length));
  }
  return ranges;
}

/// Whether the offset sits inside one of the given ranges.
bool _insideRanges(List<(int, int)> ranges, int offset) {
  for (final range in ranges) {
    if (offset >= range.$1 && offset < range.$2) return true;
  }
  return false;
}

/// The inline literal regions' ranges — CommonMark code spans (a backtick
/// run closed by a run of the SAME length) and inline link/image
/// destinations (the `]( … )` run of a `[label]( … )` construct: bare
/// destinations end at whitespace, balanced parens nest, `<…>`-wrapped
/// destinations may carry spaces) — as (start, end) offsets into the
/// body.
///
/// Their content is parsed LITERALLY by the markdown reader, so the
/// preview must not alter it (#2114: a soft space inside a code span's
/// checksum or a link's URL corrupts exactly the data the user copies).
/// A reader that never closes is not a region: an unmatched backtick
/// run, a `](` with no `[label` before it (bare prose like `see ](x)`
/// renders as TEXT — exempting it would let the quadratic backtrack back
/// in), a backslash-escaped bracket, or a destination without its closer
/// stays prose, and its runs still get the bound's break.
///
/// The scanner is deliberately a SUPERSET of the reader's regions where
/// the two disagree, and every divergence is over-exemption only (a run
/// left whole that the reader would parse as prose — bounded jank, never
/// corruption):
///  - escapes are delimiter-blind inside code spans (the reader closes a
///    span AT an escaped backtick, CommonMark having no escapes there),
///  - a newline inside a `<…>` destination does not end the region (the
///    reader refuses the link — CommonMark forbids the break),
///  - a `<` followed by a letter opens a region to its `>` whenever one
///    exists, so prose comparisons like `List<String>` over-exempt when
///    the bracket balances (the reader may parse them as text),
///  - the label backscan is bracket-blind across BLOCKS (an unmatched
///    `[` in an earlier paragraph opens a region the reader would not);
///    it is code-span-AWARE — brackets inside a span the scan already
///    closed are literal ([`x]`y](dest) parses as a link and exempts).
/// Under-exemption — breaking a run the reader kept literal — is the
/// corruption class, and the label scan closes it (escaped and nested
/// labels included, see [_hasLinkLabelBefore]).
///
/// [limit] bounds the scan: the consumer never consults offsets at or
/// past it ([_boundedPreview] stops buffering there), so scanning a
/// ceiling-size body past it would be pure waste — and worse, an
/// unclosed shape's close search would walk the whole remaining body
/// per opener (k unclosed runs of distinct widths = O(k·n), measured
/// 10 s on a 2M body). A region whose opener sits inside the window but
/// whose closer does not is recorded to the window edge — every
/// consulted offset inside it stays exempt.
List<(int, int)> _inlineLiteralRanges(String body, int limit) {
  final ranges = <(int, int)>[];
  final codeSpans = <(int, int)>[];
  const backtick = 0x60;
  const backslash = 0x5C;
  // Per backtick-run width: the earliest position a failed close search
  // proved to hold no closer, so a later run of the same width skips the
  // re-walk.
  final spanlessFrom = <int, int>{};
  // The highest boundary proven to hold NO unescaped `[`: a failed label
  // backscan walked [floor, close) and found none, so the next backscan
  // never re-walks that stretch — the whole pass stays amortized-linear
  // (without it, `](x)` fragments sharing a long `[`-free prefix make
  // every backscan re-walk the same text: measured quadratic, ~35 s on a
  // 250k body — the exact freeze this module exists to prevent).
  var floor = 0;
  final end = limit > 0 && limit < body.length ? limit : body.length;
  var i = 0;
  while (i < end) {
    final unit = body.codeUnitAt(i);
    if (unit == backslash) {
      // An escape pair is two literal characters — the escaped backtick
      // or bracket behind it is never a delimiter. CommonMark escapes
      // apply only before ASCII punctuation: before anything else the
      // backslash is literal and the next char keeps its own meaning
      // (skipping `\ ` made a bare destination swallow the space that
      // ends it, exempting the prose run behind it).
      if (_isAsciiPunct(_charOrNul(body, i + 1))) {
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (unit == 0x3C /* < */ &&
        i + 1 < end &&
        _isAsciiLetter(body.codeUnitAt(i + 1))) {
      // An autolink (`<scheme:…>`) or a raw HTML tag: the reader carries
      // the shape verbatim, so its content is literal to the closing
      // `>` — quoted attribute values may hold one, a nested `<` makes
      // the whole shape prose.
      var j = i + 1;
      var quote = 0;
      var nested = false;
      while (j < end) {
        final u = body.codeUnitAt(j);
        if (quote != 0) {
          if (u == quote) quote = 0;
        } else if (u == 0x22 || u == 0x27) {
          quote = u;
        } else if (u == 0x3C) {
          nested = true;
          break;
        } else if (u == 0x3E /* > */ ) {
          break;
        }
        j++;
      }
      if (!nested && j < end) {
        ranges.add((i, j + 1));
        i = j + 1;
        continue;
      }
      // Unterminated (or nested) at the window edge: the reader MIGHT
      // close it beyond the window — the window tail stays exempt.
      if (!nested) {
        ranges.add((i, end));
      }
      i++;
      continue;
    }
    if (unit == backtick) {
      final open = i;
      while (i < end && body.codeUnitAt(i) == backtick) {
        i++;
      }
      final n = i - open;
      final barrenFrom = spanlessFrom[n] ?? 0;
      if (open + n >= barrenFrom && barrenFrom > 0) {
        // A previous search of this width already proved the tail holds
        // no closer — this run stays unclosed.
        continue;
      }
      var j = i;
      var closed = false;
      while (j < end) {
        if (body.codeUnitAt(j) == backslash) {
          j += 2; // an escaped backtick cannot close the span
          continue;
        }
        if (body.codeUnitAt(j) != backtick) {
          j++;
          continue;
        }
        final closeStart = j;
        while (j < end && body.codeUnitAt(j) == backtick) {
          j++;
        }
        if (j - closeStart == n) {
          codeSpans.add((open, j));
          closed = true;
          break;
        }
      }
      if (!closed) {
        spanlessFrom[n] = open + n;
        if (j >= end) {
          // The shape may close beyond the window: the window tail after
          // the opener stays exempt (the reader reads it as span
          // content).
          codeSpans.add((open, end));
        }
      }
      continue;
    }
    if (unit == 0x5D /* ] */ &&
        i + 1 < end &&
        body.codeUnitAt(i + 1) == 0x28 /* ( */ ) {
      final hasLabel = _hasLinkLabelBefore(body, i, floor, codeSpans);
      if (!hasLabel) {
        // The backscan proved [floor, i) holds no label opener — later
        // backscans need not walk it again.
        floor = i;
      }
      if (hasLabel) {
        var j = i + 2;
        final angle = j < end && body.codeUnitAt(j) == 0x3C /* < */;
        var depth = 1;
        while (j < end) {
          final u = body.codeUnitAt(j);
          if (u == backslash) {
            // CommonMark escapes only precede ASCII punctuation: before
            // anything else the backslash is literal and the space that
            // follows still ENDS a bare destination.
            if (_isAsciiPunct(_charOrNul(body, j + 1))) {
              j += 2;
            } else {
              j++;
            }
            continue;
          }
          if (angle) {
            if (u == 0x3E /* > */ ) {
              break; // the wrapped destination's closer
            }
          } else {
            if (u == 0x28) {
              depth++;
            } else if (u == 0x29) {
              depth--;
              if (depth == 0) break;
            } else if (u == 0x20 || u == 0x09 || u == 0x0A || u == 0x0D) {
              break; // whitespace ends a bare destination
            }
          }
          j++;
        }
        if (j >= end) {
          // The shape may close beyond the window: the window tail after
          // the opener stays exempt (the reader may read it as a live
          // destination).
          ranges.add((i + 2, end));
          i = end;
          continue;
        }
        if (angle || depth == 0) {
          // The closer rides the range: a break right before it would sit
          // inside the destination too. The `](<` opener stays outside —
          // none of it is alnum, so the run counter resets there anyway.
          ranges.add((i + 2, j + 1));
          i = j + 1;
          continue;
        }
      }
      i += 2;
      continue;
    }
    i++;
  }
  // Code spans ride the same return: the consumer treats them as literal
  // exactly like the destination shapes.
  ranges.addAll(codeSpans);
  return ranges;
}

bool _isAsciiPunct(int unit) =>
    (unit >= 0x21 && unit <= 0x2F) ||
    (unit >= 0x3A && unit <= 0x40) ||
    (unit >= 0x5B && unit <= 0x60) ||
    (unit >= 0x7B && unit <= 0x7E);

bool _isAsciiLetter(int unit) =>
    (unit >= 0x41 && unit <= 0x5A) || (unit >= 0x61 && unit <= 0x7A);

int _charOrNul(String body, int at) =>
    at < body.length ? body.codeUnitAt(at) : 0;

/// Whether the `]` at [close] opens a CommonMark inline link/image
/// destination: the bracket must be unescaped and a `[label` must sit
/// before it. The label may carry ESCAPED brackets (`\]` is literal
/// content — the bundled reader parses `[a\]b](dest)` as a real link)
/// and nested balanced pairs (`[a[b]](dest)` parses as a link too), so
/// the backscan skips a balanced `] … [` pair instead of aborting on
/// the first `]`. An UNMATCHED `]` closes the label first (`[x] earlier
/// text ](dest)` renders as prose, and the intervening-`]` guard keeps
/// its run bound).
///
/// [floor] is the boundary the caller has already proven to hold no
/// unescaped `[` (a prior failed backscan's start): all three backward
/// walks — the main scan, the balanced-pair skip, and the [escaped]
/// backslash count — stop there instead of at 0, which is what keeps
/// the caller's whole pass amortized-linear — a `](` fragment sharing a
/// long `[`-free prefix with others must not re-walk that prefix for
/// each occurrence.
///
/// [codeSpans] are the spans the caller's forward pass already closed:
/// brackets inside one are LITERAL (CommonMark parses no inline
/// constructs there, and the reader resolves [`x]`y](dest) as a real
/// link), so both loops step over span positions instead of taking
/// their brackets for label delimiters.
bool _hasLinkLabelBefore(
  String body,
  int close,
  int floor,
  List<(int, int)> codeSpans,
) {
  // Odd backslashes behind a bracket mean the bracket is escaped.
  bool escaped(int at) {
    var slashes = 0;
    var k = at - 1;
    while (k >= floor && body.codeUnitAt(k) == 0x5C) {
      slashes++;
      k--;
    }
    return slashes.isOdd;
  }

  var j = close - 1;
  while (j >= floor) {
    if (_insideRanges(codeSpans, j)) {
      j--; // literal content inside a closed span, keep scanning
      continue;
    }
    final unit = body.codeUnitAt(j);
    if (unit == 0x5D /* ] */ ) {
      if (escaped(j)) {
        j--; // literal content, keep scanning
        continue;
      }
      // Skip this closer's own opener: the balanced inner pair of a
      // nested label. No opener at all = the label was already closed —
      // no link here. Walking BACKWARD, a backslash escapes the
      // character AFTER it — one this scan has already passed — so the
      // skip consumes the backslash alone: eating the char behind it
      // too would swallow a real inner opener ([x[\*]y](dest) parses
      // as a link for the reader).
      var k = j - 1;
      while (k >= floor) {
        if (_insideRanges(codeSpans, k)) {
          k--; // literal content inside a closed span
          continue;
        }
        if (body.codeUnitAt(k) == 0x5C) {
          k--;
          continue;
        }
        if (body.codeUnitAt(k) == 0x5B /* [ */ && !escaped(k)) {
          break;
        }
        k--;
      }
      if (k < floor) return false;
      j = k - 1;
      continue;
    }
    if (unit == 0x5B /* [ */ ) {
      // An ESCAPED opener is literal label content, not the label's
      // start — keep scanning ([a\[b](dest) parses as a link); an
      // unescaped one IS the opener.
      if (escaped(j)) {
        j--;
        continue;
      }
      return true;
    }
    if (unit == 0x5C) {
      j--; // the backslash escapes the char after it — already passed
      continue;
    }
    j--;
  }
  return false;
}

bool _isAlnum(int unit) =>
    (unit >= 0x30 && unit <= 0x39) ||
    (unit >= 0x41 && unit <= 0x5A) ||
    (unit >= 0x61 && unit <= 0x7A);

bool _hasLongRun(String body) {
  int run = 0;
  for (var i = 0; i < body.length; i++) {
    if (_isAlnum(body.codeUnitAt(i))) {
      run++;
      if (run >= _previewRunWidth) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

/// The mobile OKF concept-tree browser (#1939 — the W9 browser's mobile
/// mirror). Citizen-scoped reads only: the tree list, the concept pane,
/// back/forward over visited concepts, related-concept chips, download.
/// Bodies render through flutter_markdown's DEFAULTS — the no-HTML
/// extension is never enabled, so raw HTML in a concept body never
/// executes (the mobile counterpart of the web's DOMPurify pipeline).
class ConceptBrowserScreen extends ConsumerStatefulWidget {
  const ConceptBrowserScreen({
    super.key,
    required this.repoId,
    this.initialConceptId,
    this.initialBundleVersion,
  });

  final String repoId;

  /// A concept to deep-open (#1938): after the tree's first page loads, the
  /// browser selects it — a citation tap lands on the cited concept without
  /// a manual tree walk. The concept fetch is by id, so it need not be on
  /// the first page.
  final String? initialConceptId;

  /// The bundle version the CITATION carried: the deep-open read is pinned
  /// to it (?bundle_version=) and a mismatching card raises the drift
  /// banner. Manual tree taps stay unpinned — the reader browsing freely
  /// reads the repository as it is now.
  final String? initialBundleVersion;

  @override
  ConsumerState<ConceptBrowserScreen> createState() =>
      _ConceptBrowserScreenState();
}

class _ConceptBrowserScreenState extends ConsumerState<ConceptBrowserScreen> {
  final _log = okfBrowserLog;
  String? _openedRepoId;
  bool _deepOpened = false;

  // The tree pane's view state (the editor's OkfConceptList carries the same
  // two: the root twist starts OPEN and the filter starts empty).
  bool _treeExpanded = true;
  String _filter = '';

  // The card's lazy chunks, memoized per concept id — chunkMarkdownBody is
  // a pure function of the body, and _cardView runs on every rebuild (the
  // /simplify review: re-walking a 250k body per filter keystroke wasted
  // the exact UI thread the chunking exists to protect).
  String? _chunksFor;
  List<String> _chunks = const [''];

  // Whether the bounded preview dropped part of the body — the pane says
  // so instead of pretending the document ended here.
  bool _truncated = false;

  @override
  void initState() {
    super.initState();
    // Riverpod forbids modifying a provider inside a life-cycle; the open
    // mutates state synchronously, so it rides the first frame's tail.
    WidgetsBinding.instance.addPostFrameCallback((_) => _openIfNeeded());
  }

  @override
  void didUpdateWidget(ConceptBrowserScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    WidgetsBinding.instance.addPostFrameCallback((_) => _openIfNeeded());
  }

  void _openIfNeeded() {
    // The post-frame callback can fire after the route was popped in the
    // same frame — a ref.read on a disposed ConsumerState throws.
    if (!mounted) return;
    if (_openedRepoId == widget.repoId) return;
    _openedRepoId = widget.repoId;
    _deepOpened = false;
    _guarded(_openAndDeepSelect());
  }

  /// Opens the repo, then deep-selects [ConceptBrowserScreen.initialConceptId]
  /// once — the fetch is by id so the concept need not sit on page one. A
  /// failed deep-open (restricted/deleted concept) leaves the tree view; the
  /// concept-unavailable arm answers a manual retry instead.
  Future<void> _openAndDeepSelect() async {
    final controller = ref.read(conceptBrowserControllerProvider.notifier);
    // The card select only needs state.repoId — which open() sets
    // synchronously before its first await — so the card round trip runs
    // CONCURRENTLY with the tree page + its title translation instead of
    // serialized behind them (the /simplify round's deep-open finding).
    // select's repoGen/gen guards make the interleave safe; both futures'
    // 401s reach the same _guarded swallow.
    final openFuture = controller.open(widget.repoId);
    final initial = widget.initialConceptId;
    if (initial == null || _deepOpened) {
      await openFuture;
      return;
    }
    _deepOpened = true;
    await controller.select(
      initial,
      bundleVersion: widget.initialBundleVersion,
    );
    await openFuture;
  }

  /// The controller rethrows 401 (session dead app-wide) for the app's
  /// re-auth flow; this screen swallows exactly that — no local retry, no
  /// arm of its own, and the fire-and-forget open never becomes an
  /// unhandled zone error.
  Future<void> _guarded(Future<void> work) async {
    try {
      await work;
    } on ApiException catch (e) {
      if (e.code == 401) {
        _log.warning('okf.browser.session_expired repo_id=${widget.repoId}');
        return;
      }
      rethrow;
    }
  }

  void _select(String conceptId) {
    _guarded(
      ref.read(conceptBrowserControllerProvider.notifier).select(conceptId),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(conceptBrowserControllerProvider);
    final tokens = ThemeManager().tokens;

    return Scaffold(
      backgroundColor: tokens.bg,
      appBar: AppBar(
        backgroundColor: tokens.navbarBg,
        foregroundColor: tokens.navbarFg,
        title: Text(tr('okfBrowser.title')),
        // The Vue browser is a DsDialog with an explicit CLOSE action — the
        // mobile mirror carries the same exit in its app bar (the system back
        // gesture stays too).
        actions: [
          IconButton(
            key: const ValueKey('okf-browser-close'),
            icon: const Icon(Icons.close),
            tooltip: tr('okfBrowser.close'),
            onPressed: () => Navigator.of(context).maybePop(),
          ),
        ],
      ),
      body: _body(state, tokens),
    );
  }

  Widget _body(ConceptBrowserState state, AppTokens tokens) {
    if (state.unavailable) {
      // The honest unavailable arm: "cannot be browsed right now" — never
      // an error toast (anti-enumeration: foreign and fenced are the same
      // 404/403 to the citizen).
      return DsStateDisplay(
        type: DsStateType.empty,
        icon: Icons.folder_off_outlined,
        message: tr('okfBrowser.unavailable'),
      );
    }
    if (state.loading && state.rows.isEmpty) {
      return const DsStateDisplay(type: DsStateType.loading);
    }
    // The OPEN failure (the tree never loaded) owns the whole screen; a
    // SELECT failure must not — the Vue browser keeps the tree and shows
    // the error inside the content pane (the 2026-11-20 review finding:
    // one failed card fetch bricked the whole browser with no way back).
    if (state.error != null && state.rows.isEmpty) {
      return DsStateDisplay(type: DsStateType.error, message: state.error);
    }
    // The Vue browser's NARROW layout, mirrored: both panes STACKED on one
    // screen (the tree above, the reading pane below — "stacked with
    // Back-to-list on narrow viewports", D8 §2). Back-to-list clears the
    // selection so the pane below answers the select-hint arm again; the
    // history survives it (issue #1836). Each pane keeps its OWN viewport —
    // the card's lazy chunks need one to parse only the visible slice.
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(flex: 5, child: _treeList(state, tokens)),
        Container(
          height: 1,
          color: tokens.border,
          margin: const EdgeInsets.symmetric(horizontal: DsSpacing.md),
        ),
        Expanded(flex: 5, child: _detailPane(state, tokens)),
      ],
    );
  }

  /// The tree pane — the mobile mirror of the Vue browser's own tree: the
  /// editor's OkfConceptList, read-only (2026-11-20, David: "the tree view
  /// must be the index.md and the concepts of the repository being
  /// browsed"). index.md is the ROOT row (twist + index badge) and every
  /// other loaded concept renders as its child; the filter narrows the
  /// loaded rows view-locally; Show-more pages beneath.
  Widget _treeList(ConceptBrowserState state, AppTokens tokens) {
    if (state.rows.isEmpty) {
      return DsStateDisplay(
        type: DsStateType.empty,
        message: tr('okfBrowser.selectHint'),
      );
    }
    final lines = _treeLines(state.rows);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(
            DsSpacing.md,
            DsSpacing.sm,
            DsSpacing.md,
            0,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                tr('okfBrowser.currentNotice'),
                style: TextStyle(color: tokens.muted, fontSize: tokens.textSm),
              ),
              // #2595 — the honest fallback notice: SOME content in this
              // session could not be translated, so the citizen reads the
              // English original there. The controller's sticky flag says
              // so; a fresh open clears it.
              if (state.translationFailed)
                Text(
                  key: const ValueKey('okf-browser-translation-fallback'),
                  tr('okfBrowser.translationFallback'),
                  style: TextStyle(
                    color: tokens.muted,
                    fontSize: tokens.textSm,
                  ),
                ),
              const SizedBox(height: DsSpacing.sm),
              // The list header + filter: the editor's OkfConceptList chrome,
              // read-only (Files + count, then the filter input).
              Row(
                children: [
                  Text(
                    tr('okfBrowser.filesLabel'),
                    style: TextStyle(
                      color: tokens.fg,
                      fontSize: tokens.textSm,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(width: DsSpacing.sm),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: DsSpacing.sm,
                      vertical: 1,
                    ),
                    decoration: BoxDecoration(
                      color: tokens.accentMuted,
                      borderRadius: BorderRadius.circular(100),
                    ),
                    child: Text(
                      '${lines.length}',
                      style: TextStyle(
                        color: tokens.accent,
                        fontSize: tokens.textXs,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: DsSpacing.sm),
              DsInput(
                key: const ValueKey('okf-browser-filter'),
                size: DsInputSize.sm,
                placeholder: tr('okfBrowser.filterHint'),
                onChanged: (value) => setState(() => _filter = value),
              ),
            ],
          ),
        ),
        Expanded(
          child: lines.isEmpty
              ? DsStateDisplay(
                  type: DsStateType.empty,
                  message: tr('okfBrowser.selectHint'),
                )
              : ListView.builder(
                  itemCount: lines.length,
                  itemBuilder: (context, i) {
                    final line = lines[i];
                    return line.isRoot
                        ? _rootRow(line.row, tokens)
                        : _childRow(line.row, tokens);
                  },
                ),
        ),
        if (!state.treeComplete)
          Padding(
            padding: const EdgeInsets.all(DsSpacing.md),
            child: state.extending
                ? const Center(child: DsSpinner(size: DsSpinnerSize.sm))
                : DsButton(
                    key: const ValueKey('okf-browser-show-more'),
                    label: tr('okfBrowser.showMore'),
                    variant: DsButtonVariant.secondary,
                    // extend() rethrows 401 (session dead app-wide); the
                    // fire-and-forget press is guarded like every other
                    // entry point, or the rejection escapes as an unhandled
                    // zone error.
                    onPressed: () => _guarded(
                      ref
                          .read(conceptBrowserControllerProvider.notifier)
                          .extend(),
                    ),
                  ),
          ),
      ],
    );
  }

  /// The flattened tree the list builds from — the Vue `tree()` computed:
  /// the first `is_index` row is the ROOT, every other row its child, the
  /// filter narrowed first (title + id, the fields the tree page serves).
  List<_TreeLine> _treeLines(List<ConceptTreeRow> rows) {
    final query = _filter.trim().toLowerCase();
    Iterable<ConceptTreeRow> visible = rows;
    if (query.isNotEmpty) {
      visible = rows.where((r) {
        final hay = '${r.title ?? ''} ${r.conceptId}'.toLowerCase();
        return hay.contains(query);
      });
    }
    final list = visible.toList();
    final indexAt = list.indexWhere((r) => r.isIndex == true);
    if (indexAt < 0) {
      return [for (final r in list) _TreeLine(r, isRoot: false)];
    }
    final indexRow = list[indexAt];
    final rest = [...list.sublist(0, indexAt), ...list.sublist(indexAt + 1)];
    return [
      _TreeLine(indexRow, isRoot: true),
      if (_treeExpanded) ...[for (final r in rest) _TreeLine(r, isRoot: false)],
    ];
  }

  /// The index.md ROOT row: twist (toggles the children), status dot, title,
  /// and the index badge — the editor's own root chrome, read-only.
  Widget _rootRow(ConceptTreeRow row, AppTokens tokens) {
    return InkWell(
      key: ValueKey('okf-browser-row-${row.conceptId}'),
      onTap: () => _select(row.conceptId),
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: DsSpacing.md,
          vertical: DsSpacing.sm,
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            GestureDetector(
              key: const ValueKey('okf-browser-twist'),
              behavior: HitTestBehavior.opaque,
              onTap: () => setState(() => _treeExpanded = !_treeExpanded),
              child: Padding(
                padding: const EdgeInsets.only(
                  right: DsSpacing.xs,
                  top: 2,
                  bottom: 2,
                ),
                child: Icon(
                  _treeExpanded
                      ? Icons.keyboard_arrow_down
                      : Icons.keyboard_arrow_right,
                  size: 18,
                  color: tokens.muted,
                ),
              ),
            ),
            _statusDot(row, tokens),
            const SizedBox(width: DsSpacing.sm),
            Expanded(
              child: Text(
                row.title ?? row.conceptId,
                style: TextStyle(
                  color: tokens.fg,
                  fontSize: tokens.textBase,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            Container(
              padding: const EdgeInsets.symmetric(
                horizontal: DsSpacing.sm,
                vertical: 1,
              ),
              decoration: BoxDecoration(
                color: tokens.accentMuted,
                borderRadius: BorderRadius.circular(100),
              ),
              child: Text(
                tr('okfBrowser.indexBadge'),
                style: TextStyle(color: tokens.accent, fontSize: tokens.textXs),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// A concept CHILD row: indented under the index root, status dot + title.
  Widget _childRow(ConceptTreeRow row, AppTokens tokens) {
    return InkWell(
      key: ValueKey('okf-browser-row-${row.conceptId}'),
      onTap: () => _select(row.conceptId),
      child: Padding(
        padding: const EdgeInsets.only(
          left: DsSpacing.xl,
          right: DsSpacing.md,
          top: DsSpacing.sm,
          bottom: DsSpacing.sm,
        ),
        child: Row(
          children: [
            _statusDot(row, tokens),
            const SizedBox(width: DsSpacing.sm),
            Expanded(
              child: Text(
                row.title ?? row.conceptId,
                style: TextStyle(color: tokens.fg, fontSize: tokens.textBase),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// The drain-status dot the tree rows carry (the editor's status dots,
  /// citizen-read shapes): indexed greens, failures red, anything else the
  /// pending amber.
  Widget _statusDot(ConceptTreeRow row, AppTokens tokens) {
    final status = row.indexStatus;
    final color = switch (status) {
      'indexed' || 'drained' || 'complete' => tokens.success,
      'failed' || 'error' => tokens.danger,
      _ => tokens.warning,
    };
    return Icon(Icons.circle, size: 10, color: color);
  }

  Widget _detailPane(ConceptBrowserState state, AppTokens tokens) {
    final controller = ref.read(conceptBrowserControllerProvider.notifier);
    final card = state.selected;
    final canBack = state.historyIndex > 0;
    final canForward =
        state.historyIndex >= 0 &&
        state.historyIndex < state.history.length - 1;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(
            DsSpacing.sm,
            DsSpacing.sm,
            DsSpacing.sm,
            0,
          ),
          child: Row(
            children: [
              DsButton(
                key: const ValueKey('okf-browser-back'),
                icon: Icons.arrow_back,
                iconOnly: true,
                small: true,
                disabled: !canBack,
                onPressed: canBack ? controller.goBack : null,
              ),
              DsButton(
                key: const ValueKey('okf-browser-forward'),
                icon: Icons.arrow_forward,
                iconOnly: true,
                small: true,
                disabled: !canForward,
                onPressed: canForward ? controller.goForward : null,
              ),
              const Spacer(),
              DsButton(
                key: const ValueKey('okf-browser-back-to-list'),
                label: tr('okfBrowser.backToList'),
                variant: DsButtonVariant.ghost,
                small: true,
                onPressed: controller.backToList,
              ),
            ],
          ),
        ),
        Expanded(
          child: state.selectedLoading
              ? const DsStateDisplay(type: DsStateType.loading)
              : state.selectedUnavailable
              ? DsStateDisplay(
                  type: DsStateType.empty,
                  icon: Icons.help_outline,
                  message: tr('okfBrowser.conceptUnavailable'),
                )
              // A failed card fetch (500/timeout): the pane carries the
              // failure — the tree above stays alive, the next row tap is
              // the retry (the Vue browser's error paragraph, mirrored).
              : state.error != null
              ? DsStateDisplay(type: DsStateType.error, message: state.error)
              : card == null
              // The Vue browser's EMPTY arm: nothing selected yet — the
              // tree above is the invitation.
              ? DsStateDisplay(
                  type: DsStateType.empty,
                  message: tr('okfBrowser.selectHint'),
                )
              : _cardView(state, card, controller, tokens),
        ),
      ],
    );
  }

  Widget _cardView(
    ConceptBrowserState state,
    ConceptCard card,
    ConceptBrowserController controller,
    AppTokens tokens,
  ) {
    // Related-concept chips: deduped — a repeated link renders once. A
    // link row carries the author-link OBJECT shape ({to_concept_id,
    // label}; legacy rows a {target} .md path), read with the Vue
    // browser's contract: to_concept_id first, then target, stripping a
    // trailing .md / concepts/ prefix. The label falls back to the id
    // when the linked row is not in the loaded tree.
    final titles = <String, String>{
      for (final row in state.rows) row.conceptId: (row.title ?? row.conceptId),
    };
    String linkTarget(ConceptCardLink link) =>
        (link.toConceptId ?? link.target ?? '')
            .replaceFirst(_mdSuffixRe, '')
            .replaceFirst(_conceptsPrefixRe, '')
            // Legacy relative targets ('./beta.md') strip the './' too —
            // './beta' is an id nothing holds and the chip would dead-end.
            .replaceFirst(_dotSlashPrefixRe, '')
            .trim();
    final seen = <String>{};
    final chips = <Widget>[];
    for (final link in card.links) {
      final target = linkTarget(link);
      if (target.isEmpty || target == card.conceptId || !seen.add(target)) {
        continue;
      }
      final labelText = (link.label?.trim().isNotEmpty ?? false)
          ? link.label!.trim()
          : (titles[target] ?? target);
      chips.add(
        ActionChip(
          key: ValueKey('okf-browser-chip-$target'),
          label: Text(labelText),
          onPressed: () => _select(target),
        ),
      );
    }

    // The body renders through chunked lazy items (2026-11-20): a serving
    // repo's citizen card carried a 249,557-char body and one
    // whole-document MarkdownBody wedged the render pipeline — the card
    // pane painted nothing. The chunker cuts at paragraph boundaries and
    // the ListView builds only the visible slice. MarkdownBody DEFAULTS
    // — no HTML extension. A concept body's raw HTML renders as text; it
    // never executes. The chunk list is memoized per concept id (the
    // /simplify review: _cardView runs on every rebuild — a 250k re-walk
    // per filter keystroke was the exact UI-thread work the chunking
    // exists to protect).
    //
    // The chunking is the RENDER strategy; the preview bound is the
    // CONTENT bound (#2169): the pane shows a bounded preview of the
    // concept and says so when the bound dropped something — the user
    // learns the document continues instead of believing it ended.
    //
    // The memo key carries the LOCALE too: a locale switch mid-session
    // re-opens the repository fresh (#2595) and the SAME conceptId now
    // carries a different body — keying on the id alone would render the
    // old locale's cached chunks under the new locale's title.
    final chunkKey =
        '${card.conceptId}:${I18nService().currentLocale.languageCode}';
    if (_chunksFor != chunkKey) {
      _chunksFor = chunkKey;
      final preview = _boundedPreview(card.body ?? '');
      _truncated = preview.truncated;
      _chunks = chunkMarkdownBody(preview.text);
    }
    final chunks = _chunks;
    final truncated = _truncated;
    // Hoisted so the drift banner reads the promoted local (the generated
    // model's field is non-final — the null check on `card` promotes
    // nothing).
    final mismatch = card.bundleVersionMismatch;
    final hasChips = chips.isNotEmpty;

    Widget buildItem(BuildContext context, int index) {
      if (index == 0) {
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: Text(
                    card.title,
                    style: TextStyle(
                      color: tokens.fg,
                      fontSize: tokens.textLg,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                DsButton(
                  key: const ValueKey('okf-browser-download'),
                  icon: Icons.download,
                  iconOnly: true,
                  small: true,
                  onPressed: () => _download(card),
                ),
              ],
            ),
            const SizedBox(height: DsSpacing.sm),
            // The pinned read's verdict (#2113): a non-null mismatch = the
            // repository moved past the cited version — the drift banner
            // speaks. A WARNING tint over the notice shape (the web
            // mirror's contract): "this is not the cited text" is an
            // alert, not the soft informational line it escalates. The
            // body is ALWAYS served — the reader learns the drift, never
            // a dead link. A versionless served row renders the dash —
            // the interpolation never sees null.
            if (card.bundleVersionMismatch != null) ...[
              Container(
                key: const ValueKey('okf-browser-version-drift'),
                width: double.infinity,
                padding: const EdgeInsets.all(DsSpacing.sm),
                decoration: BoxDecoration(
                  color: tokens.warning.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(DsRadii.sm),
                ),
                child: Text(
                  tr(
                    'okfBrowser.versionDrift',
                    args: {
                      'requested': mismatch?.requested ?? '',
                      'served': mismatch?.served ?? '—',
                    },
                  ),
                  style: TextStyle(
                    color: tokens.warning,
                    fontSize: tokens.textSm,
                  ),
                ),
              ),
              const SizedBox(height: DsSpacing.sm),
            ],
            if (truncated) ...[
              Text(
                tr('sidebar.okfConceptTruncated'),
                key: const ValueKey('okf-browser-truncated-notice'),
                style: TextStyle(color: tokens.muted, fontSize: tokens.textSm),
              ),
              const SizedBox(height: DsSpacing.sm),
            ],
          ],
        );
      }
      final chunkIndex = index - 1;
      if (chunkIndex < chunks.length) {
        return Padding(
          key: ValueKey('okf-browser-md-chunk-$chunkIndex'),
          padding: const EdgeInsets.only(bottom: DsSpacing.sm),
          child: MarkdownBody(data: chunks[chunkIndex]),
        );
      }
      return Wrap(
        spacing: DsSpacing.sm,
        runSpacing: DsSpacing.sm,
        children: chips,
      );
    }

    return ListView.builder(
      key: const ValueKey('okf-browser-card-list'),
      padding: const EdgeInsets.all(DsSpacing.md),
      itemCount: 1 + chunks.length + (hasChips ? 1 : 0),
      itemBuilder: buildItem,
    );
  }

  Future<void> _download(ConceptCard card) async {
    final body = card.body ?? '';
    if (body.isEmpty) {
      _log.info('okf.browser.download_empty concept_id=${card.conceptId}');
      _toast(tr('okfBrowser.downloadEmpty'));
      return;
    }
    try {
      final dir = await getApplicationDocumentsDirectory();
      final safeId = card.conceptId.replaceAll(_unsafeIdCharsRe, '_');
      final file = File('${dir.path}${Platform.pathSeparator}$safeId.md');
      await file.writeAsString(body);
      _log.info(
        'okf.browser.download concept_id=${card.conceptId} bytes=${body.length}',
      );
      _toast(file.uri.pathSegments.last);
    } catch (e) {
      _log.error('okf.browser.download_failed error=$e');
      // A WRITE failure is not an empty concept — the message names the
      // failure (the 2026-11-20 review finding).
      _toast(tr('okfBrowser.downloadFailed'));
    }
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }
}

/// One rendered line of the tree list: the index root or one of its
/// children (the OkfConceptList tree is exactly these two levels — the
/// /simplify review dropped the never-read depth field).
class _TreeLine {
  const _TreeLine(this.row, {required this.isRoot});

  final ConceptTreeRow row;
  final bool isRoot;
}

import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown/flutter_markdown.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;
import 'package:url_launcher/url_launcher.dart';
import 'package:openapi/api.dart' as openapi;
import 'package:genie_ai_mobile/utils/theme_manager.dart';
import 'package:genie_ai_mobile/services/i18n_service.dart';
import 'package:genie_ai_mobile/design_system/tokens/app_tokens.dart';
import 'package:genie_ai_mobile/design_system/tokens/spacing.dart';
import 'package:genie_ai_mobile/design_system/tokens/radii.dart';
import 'package:genie_ai_mobile/design_system/components/ds_card.dart';
import 'package:genie_ai_mobile/okf/okf_citation_open.dart';
import 'package:genie_ai_mobile/okf/concept_browser_repository.dart';
import 'package:genie_ai_mobile/utils/okf_citation.dart';
import 'package:genie_ai_mobile/providers/api_providers.dart';

// --- CONDITIONAL IMPORT ---
import 'package:genie_ai_mobile/components/chat/stub_file_utils.dart'
    if (dart.library.html) 'package:genie_ai_mobile/components/chat/web_file_utils.dart';

class RightSidebarComponent extends ConsumerStatefulWidget {
  final List<dynamic> relatedDocuments;

  /// The authenticated HTTP client (#1938): the AuthInterceptor injects
  /// the Authorization header (and refreshes + retries on a 401), so the
  /// document rung never carries a token in a URL. Null = the doc rung
  /// answers the auth notice — the fetch would not be authenticated.
  final http.Client? httpClient;

  const RightSidebarComponent({
    super.key,
    required this.relatedDocuments,
    this.httpClient,
  });

  @override
  ConsumerState<RightSidebarComponent> createState() =>
      _RightSidebarComponentState();
}

final RegExp _leadingSchemeRe = RegExp(r'^https?://');

class _RightSidebarComponentState extends ConsumerState<RightSidebarComponent> {
  List<Map<String, String>> _faqItems = [];
  bool _isLoadingFaq = false;
  // Whether the FAQ could not be translated into the interface language. The
  // FAQ then shows the English original, and the user is told: an English FAQ
  // presented as a translated one is the failure this flag exists to prevent.
  bool _faqTranslationFailed = false;
  String _currentLangCode = 'en';

  // CAP-4 (W5): the origin documents an OKF concept card names. Backend
  // citation rows NEVER carry `okfSources` — the web twin's store patches
  // the same narrowed projection from the concept meta at load time; the
  // mobile surface has no store, so the rows resolve the meta LIVE (one
  // fetch per concept per session: the cache plus the requested-set guard,
  // both checked in _sourcesFor) and a failure leaves no rows — the
  // honest absence. Both maps key on the OkfConceptRef identity
  // (`openKey` — repository included): the same concept slug can live in
  // two repositories, and a concept-id-only key would render one repo's
  // origin rows under the other's card.
  final Map<String, List<Map<String, dynamic>>> _originSourcesByConcept = {};
  final Set<String> _originSourcesRequested = {};

  @override
  void initState() {
    super.initState();
    _currentLangCode = I18nService().currentLocale.languageCode;
    _loadAndProcessFAQ();
    I18nService().addListener(_onLanguageChange);
  }

  @override
  void dispose() {
    I18nService().removeListener(_onLanguageChange);
    super.dispose();
  }

  void _onLanguageChange() {
    final newCode = I18nService().currentLocale.languageCode;
    if (newCode != _currentLangCode) {
      setState(() {
        _currentLangCode = newCode;
      });
      _loadAndProcessFAQ();
    }
  }

  Future<void> _loadAndProcessFAQ() async {
    if (!mounted) return;
    setState(() => _isLoadingFaq = true);

    String markdownContent = "";
    bool translationFailed = false;

    try {
      final String baseMarkdown = await rootBundle.loadString('assets/FAQ.md');

      if (_currentLangCode == 'en') {
        markdownContent = baseMarkdown;
      } else {
        try {
          final translationApi = ref.read(translationApiProvider);
          final request = openapi.ApiTranslateMarkdownPostRequest(
            markdown: baseMarkdown,
            sourceLang: 'en',
            targetLang: _currentLangCode,
          );

          final response = await translationApi
              .apiTranslateMarkdownPostWithHttpInfo(request);

          if (response.statusCode == 200 || response.statusCode == 201) {
            final data = jsonDecode(response.body);
            final dynamic translated = data['translated_markdown'];
            if (translated is List) {
              markdownContent = translated.join('\n');
            } else if (translated is String && translated.isNotEmpty) {
              markdownContent = translated;
            } else {
              // A translation is a non-empty string. Anything else is not a
              // translation: the English original is kept and the user is
              // told, instead of an empty FAQ standing in for one.
              markdownContent = baseMarkdown;
              translationFailed = true;
            }
          } else {
            markdownContent = baseMarkdown;
            translationFailed = true;
          }
        } catch (e) {
          markdownContent = baseMarkdown;
          translationFailed = true;
        }
      }

      final parsedFaqs = _parseFaqMarkdown(markdownContent);

      if (mounted) {
        setState(() {
          _faqItems = parsedFaqs;
          _faqTranslationFailed = translationFailed;
          _isLoadingFaq = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          // No FAQ at all: the empty state says so, in the interface language.
          _faqItems = [];
          _faqTranslationFailed = false;
          _isLoadingFaq = false;
        });
      }
    }
  }

  List<Map<String, String>> _parseFaqMarkdown(String markdown) {
    final List<Map<String, String>> faqs = [];
    final lines = markdown.split('\n');

    String? currentQuestion;
    StringBuffer currentAnswer = StringBuffer();

    for (var line in lines) {
      if (line.trim().startsWith('## ')) {
        if (currentQuestion != null) {
          faqs.add({
            'question': currentQuestion,
            'answer': currentAnswer.toString().trim(),
          });
          currentAnswer.clear();
        }
        currentQuestion = line.substring(3).trim();
      } else {
        if (currentQuestion != null) {
          currentAnswer.writeln(line);
        }
      }
    }

    if (currentQuestion != null) {
      faqs.add({
        'question': currentQuestion,
        'answer': currentAnswer.toString().trim(),
      });
    }

    return faqs;
  }

  // ===========================================================================
  // DATA HELPERS
  // ===========================================================================

  dynamic _getDocValue(Map<String, dynamic> doc, List<String> keys) {
    for (var key in keys) {
      if (doc.containsKey(key) && doc[key] != null) return doc[key];
      if (doc['metadata'] is Map && doc['metadata'][key] != null) {
        return doc['metadata'][key];
      }
    }
    return null;
  }

  IconData _getDocumentIcon(Map<String, dynamic> doc) {
    final String url = _getDocValue(doc, ['url'])?.toString() ?? "";
    final bool isExternal = url.startsWith('http') && !url.contains('<HOST>');
    if (isExternal) return Icons.public;

    final String type =
        _getDocValue(doc, ['type', 'fileType'])?.toString().toLowerCase() ?? '';
    final String name =
        (_getDocValue(doc, ['fileName', 'document_name', 'title']) ?? '')
            .toString()
            .toLowerCase();

    if (type == 'pdf' || name.endsWith('.pdf')) {
      return Icons.picture_as_pdf;
    }
    if (type.contains('word') || name.contains('.doc')) {
      return Icons.description;
    }
    if (type.contains('excel') || name.contains('.xls')) {
      return Icons.table_chart;
    }
    if (type.contains('powerpoint') || name.contains('.ppt')) {
      return Icons.slideshow;
    }
    if (type.contains('image') ||
        name.contains('.jpg') ||
        name.contains('.png')) {
      return Icons.image;
    }
    if (type.contains('video')) {
      return Icons.videocam;
    }
    if (type.contains('audio')) {
      return Icons.audiotrack;
    }
    if (name.endsWith('.md') || name.endsWith('.txt')) {
      return Icons.text_snippet;
    }

    return Icons.insert_drive_file;
  }

  String _formatScore(dynamic score) {
    if (score == null || score is! num) return tr('sidebar.unknown');
    return "${(score * 100).toStringAsFixed(2)}%";
  }

  String _formatFileSize(Map<String, dynamic> doc) {
    final val = _getDocValue(doc, [
      'size',
      'fileSize',
      'length',
      'contentLength',
      'file_size',
    ]);

    num bytes = 0;
    if (val is num) {
      bytes = val;
    } else if (val is String) {
      bytes = num.tryParse(val) ?? 0;
    }

    if (bytes <= 0) return tr('sidebar.unknown');

    const suffixes = ["B", "KB", "MB", "GB"];
    var i = (log(bytes) / log(1024)).floor();
    return '${(bytes / pow(1024, i)).toStringAsFixed(1)} ${suffixes[i]}';
  }

  String _getFileFormat(Map<String, dynamic> doc) {
    // An OKF concept is not a file: it has no extension and no size, so the
    // extension fallback would render the first four characters of its name.
    // The badge names the FAMILY instead — the same badge the web shows.
    if (isOkfConceptCitation(doc)) return 'OKF';

    final type = _getDocValue(doc, ['fileType', 'mimeType', 'type', 'format']);
    if (type != null) {
      final s = type.toString();
      if (s.contains('/')) {
        return s.split('/').last.toUpperCase();
      }
      return s.toUpperCase();
    }

    final String name = (_getDocValue(doc, ['fileName', 'document_name']) ?? '')
        .toString();
    if (name.contains('.')) {
      return name.split('.').last.toUpperCase();
    }

    return "FILE";
  }

  String _formatLabels(Map<String, dynamic> doc) {
    final Set<String> allLabels = {};

    final cat = _getDocValue(doc, ['categoryLabel', 'category']);
    if (cat != null) {
      if (cat is List) {
        allLabels.addAll(cat.map((e) => e.toString()));
      } else {
        allLabels.add(cat.toString());
      }
    }

    final srv = _getDocValue(doc, ['serviceLabels', 'services']);
    if (srv != null) {
      if (srv is List) {
        allLabels.addAll(srv.map((e) => e.toString()));
      } else {
        allLabels.add(srv.toString());
      }
    }

    final lbl = _getDocValue(doc, ['labels', 'tags', 'keywords']);
    if (lbl != null) {
      if (lbl is List) {
        allLabels.addAll(lbl.map((e) => e.toString()));
      } else {
        allLabels.add(lbl.toString());
      }
    }

    if (allLabels.isEmpty) return tr('sidebar.unknown');
    return allLabels.join(", ");
  }

  // The ONE opening ladder (#1938): the OKF action lives in the shared
  // opener, the external-URL rung keeps its `<HOST>` guard, and the
  // doc-repository rung fetches through the AUTHENTICATED client — no
  // `?access_token=` in a URL (doc-repo reads the Authorization header
  // only; a URL-carried bearer leaks into history and process lists).
  Future<void> _openDocument(Map<String, dynamic> doc) async {
    // CAP-3 (chat-source resolution): the OKF action lives in the ONE
    // shared opener (`openOkfCitation` — browse push + the themed
    // unavailable notice, the /simplify review's unified ladder; an OKF
    // row without repo identity or a restricted one gets the notice, never
    // a dead link). What remains here is this surface's own legacy
    // external-URL rung (with the `<HOST>` placeholder guard) and the
    // doc-repository file resolution.
    //
    // The opener resolves a concept's repository LIVE when the citation row
    // carries none, so it is asynchronous: the external-URL rung runs after
    // that resolution answered.
    final handled = await openOkfCitation(
      context,
      doc,
      logTag: 'sidebar.citation',
      repository: ref.read(conceptBrowserRepositoryProvider),
    );
    if (!mounted) return;
    if (handled) {
      return;
    }

    final String url = _getDocValue(doc, ['url'])?.toString() ?? "";

    if (url.startsWith('http') && !url.contains('<HOST>')) {
      launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
      return;
    }

    final String? fileId = _getDocValue(doc, [
      'id',
      '_id',
      'fileId',
      'document_id',
    ])?.toString();

    if (fileId == null) {
      // `sidebar.docIdNotFound` never existed in any locale (global review
      // #2) — the row cannot be opened, which is exactly what the
      // existing documentOpenError key says.
      final tokens = ThemeManager().tokens;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          backgroundColor: tokens.surface,
          content: Text(
            tr('sidebar.documentOpenError'),
            style: TextStyle(color: tokens.fg),
          ),
        ),
      );
      return;
    }

    if (!mounted) return;
    await openRepositoryFile(
      context: context,
      client: widget.httpClient,
      fileId: fileId,
      docMetadata: doc,
      logTag: 'sidebar.docOpen',
    );
  }

  /// CAP-4 (W5): an origin document an OKF concept card names — the same
  /// secondary rows the Vue citizen surface renders. A row without a file
  /// id is a FACT, not a click (the web twin's missing-note row).
  Future<void> _openOriginDocument(Map<String, dynamic> origin) async {
    final String? fileId = origin['file_id']?.toString();
    if (fileId == null || fileId.isEmpty) {
      final tokens = ThemeManager().tokens;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          backgroundColor: tokens.surface,
          content: Text(
            tr('chatbot.okfOriginMissing'),
            style: TextStyle(color: tokens.fg),
          ),
        ),
      );
      return;
    }
    if (!mounted) return;
    await openRepositoryFile(
      context: context,
      client: widget.httpClient,
      fileId: fileId,
      docMetadata: origin,
      logTag: 'sidebar.originOpen',
    );
  }

  // ===========================================================================
  // CONTENT BUILDER (Abstracted to support Drawer vs Panel)
  // ===========================================================================

  Widget _buildRightSidebarContent(
    BuildContext context,
    ThemeData theme,
    AppTokens tokens,
    bool isDark,
  ) {
    return Material(
      // The test handle the web declares on the same surface
      // (sidebar-right). One instance is mounted at a time: the panel on
      // wide screens, the drawer on narrow ones share this content root.
      key: const ValueKey('sidebar-right'),
      color: tokens.bg,
      child: Container(
        decoration: BoxDecoration(
          border: Border(left: BorderSide(color: tokens.border)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // Header
            Container(
              padding: const EdgeInsets.all(DsSpacing.md),
              decoration: BoxDecoration(
                border: Border(bottom: BorderSide(color: tokens.border)),
              ),
              child: Text(
                tr('sidebar.title'),
                style: theme.textTheme.titleMedium?.copyWith(
                  fontWeight: FontWeight.bold,
                  color: tokens.fg,
                ),
              ),
            ),

            // #1939: the browser's entries are the CITATION paths — the
            // answer's sources bar and the sidebar's citation rows (the Vue
            // citizen surface's own entries; the typed-repo-id prompt that
            // stood in for them is gone with them landed).
            Expanded(
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(DsSpacing.md),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    _buildSectionTitle(
                      tr('sidebar.relatedDocs'),
                      Icons.description_outlined,
                      tokens,
                    ),
                    const SizedBox(height: DsSpacing.sm),
                    if (widget.relatedDocuments.isEmpty)
                      _buildEmptyState(tr('sidebar.noDocuments'), tokens)
                    else
                      ...widget.relatedDocuments.map(
                        (doc) => _buildDocItem(doc, tokens, isDark),
                      ),
                    const SizedBox(height: DsSpacing.xl),
                    _buildSectionTitle(
                      tr('sidebar.faq'),
                      Icons.help_outline,
                      tokens,
                    ),
                    const SizedBox(height: DsSpacing.sm),
                    if (_isLoadingFaq)
                      const Center(
                        child: Padding(
                          padding: EdgeInsets.all(DsSpacing.lg),
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      )
                    else if (_faqItems.isEmpty)
                      _buildEmptyState(tr('sidebar.faqError'), tokens)
                    else ...[
                      if (_faqTranslationFailed) ...[
                        _buildTranslationNotice(tokens),
                        const SizedBox(height: DsSpacing.sm),
                      ],
                      ..._faqItems.map(
                        (item) => _buildFaqItem(item, tokens, isDark),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  // ===========================================================================
  // MAIN BUILD METHOD (Responsive Logic with Full Screen Drawer Fix)
  // ===========================================================================
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = ThemeManager().tokens;
    final isDark = ThemeManager().isDarkMode;

    // Check screen width to determine layout mode
    final bool isWideScreen = MediaQuery.of(context).size.width > 1200;

    // 1. Desktop/Tablet Persistent Panel
    if (isWideScreen) {
      return SizedBox(
        width: 360,
        child: _buildRightSidebarContent(context, theme, tokens, isDark),
      );
    }

    // 2. Mobile Drawer
    // FIX: FULL WIDTH DRAWER FOR MOBILE
    // Use full screen width instead of a percentage or capped width
    final double drawerWidth = MediaQuery.of(context).size.width;

    return SizedBox(
      width: drawerWidth, // FORCE FULL WIDTH
      child: Drawer(
        elevation: 16,
        backgroundColor: Colors.transparent, // Avoid double backgrounds
        child: SafeArea(
          top: false,
          bottom: true,
          child: Column(
            children: [
              // Spacer for AppBar with Tap-to-Close
              // ADDED: GestureDetector to capture taps on the transparent header area
              GestureDetector(
                onTap: () {
                  Navigator.of(context).pop();
                },
                behavior: HitTestBehavior
                    .translucent, // Catches taps even on transparent areas
                child: SizedBox(
                  height: kToolbarHeight + MediaQuery.of(context).padding.top,
                  width: double.infinity,
                ),
              ),
              // Actual Content
              Expanded(
                child: _buildRightSidebarContent(
                  context,
                  theme,
                  tokens,
                  isDark,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  // ===========================================================================
  // WIDGET HELPERS
  // ===========================================================================

  Widget _buildSectionTitle(String title, IconData icon, AppTokens tokens) {
    return Row(
      children: [
        Icon(icon, size: 18, color: tokens.muted),
        const SizedBox(width: DsSpacing.sm),
        Text(
          title,
          style: TextStyle(
            fontSize: tokens.textBase,
            fontWeight: FontWeight.bold,
            color: tokens.fg70,
          ),
        ),
      ],
    );
  }

  Widget _buildEmptyState(String message, AppTokens tokens) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(DsSpacing.md),
      decoration: BoxDecoration(
        color: tokens.surface,
        borderRadius: BorderRadius.circular(DsRadii.md),
        border: Border.all(color: tokens.border),
      ),
      child: Text(
        message,
        style: TextStyle(
          color: tokens.mutedSoft,
          fontSize: tokens.textSm,
          fontStyle: FontStyle.italic,
        ),
        textAlign: TextAlign.center,
      ),
    );
  }

  Widget _buildTranslationNotice(AppTokens tokens) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(DsSpacing.sm),
      decoration: BoxDecoration(
        color: tokens.surface,
        borderRadius: BorderRadius.circular(DsRadii.md),
        border: Border.all(color: tokens.warning),
      ),
      child: Row(
        children: [
          Icon(Icons.translate, size: 16, color: tokens.warning),
          const SizedBox(width: DsSpacing.sm),
          Expanded(
            child: Text(
              tr('sidebar.faqTranslationUnavailable'),
              style: TextStyle(
                color: tokens.warning,
                fontSize: tokens.textXs,
                fontStyle: FontStyle.italic,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildDocItem(
    Map<String, dynamic> doc,
    AppTokens tokens,
    bool isDark,
  ) {
    final String title =
        _getDocValue(doc, [
          'title',
          'document_name',
          'documentName',
          'fileName',
          'name',
        ])?.toString() ??
        tr('sidebar.unknown');

    final String fileName =
        _getDocValue(doc, ['fileName', 'document_name'])?.toString() ?? "";
    final String fileSize = _formatFileSize(doc);
    final String fileFormat = _getFileFormat(doc);
    final String labels = _formatLabels(doc);
    final String confidence = _formatScore(doc['score'] ?? doc['confidence']);
    final String id =
        _getDocValue(doc, ['id', '_id', 'document_id', 'fileId'])?.toString() ??
        "";

    return Padding(
      padding: const EdgeInsets.only(bottom: DsSpacing.md),
      child: InkWell(
        onTap: () => _openDocument(doc),
        borderRadius: BorderRadius.circular(DsRadii.md),
        child: DsCard(
          variant: DsCardVariant.outline,
          overrideBorderColor: tokens.border,
          overrideBg: tokens.surface,
          radius: DsRadii.md,
          padding: const EdgeInsets.all(DsSpacing.sm),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(_getDocumentIcon(doc), size: 20, color: tokens.accent),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      title,
                      style: TextStyle(
                        fontWeight: FontWeight.w600,
                        fontSize: tokens.textSm,
                        color: tokens.fg,
                      ),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ),
              const Padding(
                padding: EdgeInsets.symmetric(vertical: DsSpacing.xs),
                child: Divider(height: 1),
              ),
              if (fileName.isNotEmpty && fileName != title)
                _buildDetailRow("File Name", fileName, tokens),
              Row(
                children: [
                  Expanded(
                    child: _buildDetailRow("Format", fileFormat, tokens),
                  ),
                  Expanded(child: _buildDetailRow("Size", fileSize, tokens)),
                ],
              ),
              if (id.isNotEmpty) _buildDetailRow(tr('sidebar.id'), id, tokens),
              _buildDetailRow(tr('sidebar.labels'), labels, tokens),
              _buildDetailRow(tr('sidebar.confidence'), confidence, tokens),
              ..._buildOriginRows(doc, tokens),
            ],
          ),
        ),
      ),
    );
  }

  /// CAP-4 (W5): the origin documents an OKF concept card names — the same
  /// secondary rows the Vue citizen surface renders under the answer cards
  /// and this sidebar. The row's own `okfSources` wins (a caller that
  /// carries them hands them in); otherwise the session cache, else the
  /// live meta resolution fires. A row the store settled as MISSING is a
  /// fact, not a click: the muted row names it, the working file keeps its
  /// tap.
  List<Widget> _buildOriginRows(Map<String, dynamic> doc, AppTokens tokens) {
    if (!isOkfConceptCitation(doc)) return const [];
    final List<Map<String, dynamic>>? sources = _sourcesFor(doc);
    if (sources == null || sources.isEmpty) return const [];
    return [
      for (var i = 0; i < sources.length; i++)
        _buildOriginRow(sources[i], i, tokens),
    ];
  }

  /// The row's origin sources: the row's own `okfSources` when it carries
  /// one, else the session cache — and a null return means "not resolved
  /// yet", which fires the live resolution.
  List<Map<String, dynamic>>? _sourcesFor(Map<String, dynamic> doc) {
    final dynamic direct = doc['okfSources'];
    if (direct is List) {
      return [
        for (final entry in direct)
          if (entry is Map) Map<String, dynamic>.from(entry),
      ];
    }
    final conceptRef = okfConceptRef(doc);
    if (conceptRef == null) return null;
    // The cache and the in-flight guard both key the ROW's identity
    // (repository included). A repo-less row looks the cache up through
    // the resolution's graft (repo_id lands on the row), so its cache hit
    // carries the resolved repository's key too.
    final cached = _originSourcesByConcept[conceptRef.openKey];
    if (cached != null) return cached;
    // In-flight: the resolution owns this identity this session — a
    // rebuild during the fetch window re-fires nothing (one fetch per
    // concept identity).
    if (_originSourcesRequested.contains(conceptRef.openKey)) return null;
    _originSourcesRequested.add(conceptRef.openKey);
    _resolveOriginSources(doc, conceptRef);
    return null;
  }

  /// Resolves one concept's origin sources through okf-server (the same
  /// narrowing the CAP-2 projection serves the web store) and lands them in
  /// the session cache. A failure caches an EMPTY list — the rows stay
  /// absent, and the concept is never re-fetched this session.
  ///
  /// A resolution that ANSWERED also grafts the repo id onto the row, so
  /// the shared open path (`openOkfCitation`) reuses it instead of running
  /// a second resolve for the same concept. A resolution that fails at the
  /// resolve leg grafts nothing (the open path's own resolve is its fresh
  /// attempt); a fetchCard failure leaves the graft in place — harmless,
  /// the requested set holds the resolved key.
  Future<void> _resolveOriginSources(
    Map<String, dynamic> doc,
    OkfConceptRef conceptRef,
  ) async {
    final conceptId = conceptRef.conceptId;
    List<Map<String, dynamic>> sources = const [];
    try {
      final repository = ref.read(conceptBrowserRepositoryProvider);
      String? repoId = conceptRef.repoId.isEmpty ? null : conceptRef.repoId;
      repoId ??= await repository.resolveRepo(conceptId);
      if (repoId != null) {
        // The graft serves the shared open path (one resolve per concept).
        // An immutable row (a const test fixture) cannot carry it — the
        // open path's own resolve answers instead.
        try {
          doc['repo_id'] = repoId;
        } catch (_) {}
        // The graft shifts the row's identity ('/svc' -> 'repo-9/svc'): a
        // rebuild re-derives the ref from the grafted doc, so the resolved
        // key must be held too or the mid-window leg refetches.
        _originSourcesRequested.add('$repoId/$conceptId');
        final card = await repository.fetchCard(repoId, conceptId);
        sources = [
          for (final s in card.sources)
            {
              if (s.kind != null) 'kind': s.kind,
              if (s.fileId != null) 'file_id': s.fileId,
              if (s.fileName != null) 'file_name': s.fileName,
              if (s.resource != null) 'resource': s.resource,
              if (s.missing != null) 'missing': s.missing,
            },
        ];
        if (!mounted) return;
        setState(() {
          _originSourcesByConcept['$repoId/$conceptId'] = sources;
          // A repo-less row can only compute its RAW key (the resolved
          // repository is not on it until the graft) — and a second row
          // with the same identity is a DIFFERENT map the graft never
          // reached, so the raw key carries the answer for it. Same
          // caller, same concept: resolveRepo answers one serving
          // repository, so the aliasing is sound.
          final rawKey = conceptRef.openKey;
          if (rawKey != '$repoId/$conceptId') {
            _originSourcesByConcept[rawKey] = sources;
          }
        });
        return;
      }
    } catch (e) {
      debugPrint(
        'sidebar.originSources resolve_failed concept=$conceptId error=$e',
      );
    }
    if (!mounted) return;
    // A failure caches the empty list under the row's OWN identity key —
    // the same key the lookup reads — so the next render hits the cache
    // (absent rows, no refire). One sub-case reads elsewhere: a fetchCard
    // failure after the graft finds the row's identity already shifted to
    // the resolved key, whose refire the requested set holds instead.
    setState(() => _originSourcesByConcept[conceptRef.openKey] = sources);
  }

  Widget _buildOriginRow(
    Map<String, dynamic> origin,
    int index,
    AppTokens tokens,
  ) {
    final String label = _originLabel(origin);
    final bool missing =
        origin['missing'] == true ||
        origin['file_id'] == null ||
        origin['file_id'].toString().isEmpty;
    return Padding(
      padding: const EdgeInsets.only(top: DsSpacing.xs),
      child: InkWell(
        onTap: missing ? null : () => _openOriginDocument(origin),
        borderRadius: BorderRadius.circular(DsRadii.sm),
        child: Padding(
          padding: const EdgeInsets.all(DsSpacing.xs),
          child: Row(
            children: [
              Icon(
                Icons.description,
                size: 14,
                color: missing ? tokens.muted : tokens.accent,
              ),
              const SizedBox(width: DsSpacing.xs),
              Expanded(
                child: Text(
                  label,
                  style: TextStyle(
                    fontSize: tokens.textXs,
                    color: missing ? tokens.muted : tokens.fg,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (missing)
                Text(
                  tr('chatbot.okfOriginMissing'),
                  style: TextStyle(
                    fontSize: tokens.textXs,
                    fontStyle: FontStyle.italic,
                    color: tokens.muted,
                  ),
                )
              else
                Icon(Icons.open_in_new, size: 14, color: tokens.muted),
            ],
          ),
        ),
      ),
    );
  }

  /// The web twin's originLabel: the file name, else the resource, else
  /// the localized "original source" label. Scheme stripped, bounded.
  String _originLabel(Map origin) {
    final String name =
        (origin['file_name'] ?? origin['resource'])?.toString() ?? '';
    if (name.isNotEmpty) {
      final String stripped = name.replaceFirst(_leadingSchemeRe, '');
      if (stripped.length <= 60) return stripped;
      // A raw code-unit cut splits UTF-16 surrogate pairs — an emoji/CJK
      // name truncated at the boundary would end in a lone surrogate.
      var cut = 60;
      while (cut > 0 &&
          stripped.codeUnitAt(cut - 1) >= 0xD800 &&
          stripped.codeUnitAt(cut - 1) <= 0xDBFF) {
        cut--;
      }
      return stripped.substring(0, cut);
    }
    return tr('chatbot.okfOriginalSource');
  }

  Widget _buildDetailRow(String label, String value, AppTokens tokens) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            "$label: ",
            style: TextStyle(
              fontSize: tokens.textXs,
              fontWeight: FontWeight.w600,
              color: tokens.fg70,
            ),
          ),
          Expanded(
            child: Text(
              value,
              style: TextStyle(fontSize: tokens.textXs, color: tokens.fg),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildFaqItem(
    Map<String, String> item,
    AppTokens tokens,
    bool isDark,
  ) {
    return Container(
      margin: const EdgeInsets.only(bottom: DsSpacing.sm),
      decoration: BoxDecoration(
        color: tokens.surface,
        border: Border.all(color: tokens.border),
        borderRadius: BorderRadius.circular(DsRadii.md),
      ),
      child: Theme(
        data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
        // The ExpansionTile paints its ListTiles on the nearest Material —
        // this Container's colored decoration would hide them (the framework
        // flags it: "ListTile background color or ink splashes may be
        // invisible"). Own transparent Material restores the tile chrome.
        child: Material(
          type: MaterialType.transparency,
          child: ExpansionTile(
            title: MarkdownBody(
              data: item['question'] ?? '',
              styleSheet: MarkdownStyleSheet(
                p: TextStyle(
                  fontSize: tokens.textSm,
                  fontWeight: FontWeight.w600,
                  color: tokens.fg,
                ),
              ),
            ),
            iconColor: tokens.fg50,
            collapsedIconColor: tokens.fg50,
            backgroundColor: isDark ? tokens.fg30 : tokens.muted20,
            childrenPadding: const EdgeInsets.fromLTRB(
              DsSpacing.md,
              0,
              DsSpacing.md,
              DsSpacing.md,
            ),
            children: [
              MarkdownBody(
                data: item['answer'] ?? '',
                styleSheet: MarkdownStyleSheet(
                  p: TextStyle(
                    fontSize: tokens.textSm,
                    color: tokens.fg70,
                    height: 1.4,
                  ),
                ),
                onTapLink: (text, href, title) {
                  if (href != null) {
                    launchUrl(
                      Uri.parse(href),
                      mode: LaunchMode.externalApplication,
                    );
                  }
                },
              ),
            ],
          ),
        ),
      ),
    );
  }
}

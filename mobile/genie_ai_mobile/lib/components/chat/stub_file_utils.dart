// lib/components/chat/stub_file_utils.dart
//
// The NON-WEB half of the file_utils conditional import pair (the web half
// is web_file_utils.dart). It carries the open verbs for the citation
// surfaces.

import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_markdown/flutter_markdown.dart';
import 'package:http/http.dart' as http;
import 'package:open_filex/open_filex.dart';
import 'package:path_provider/path_provider.dart';

import '../../config/keycloak_config.dart';
import '../../design_system/tokens/radii.dart';
import '../../design_system/tokens/spacing.dart';
import '../../services/auth/auth_interceptor.dart' show AuthException;
import '../../services/i18n_service.dart';
import '../../utils/theme_manager.dart';

/// The fetched temp file (the response body streamed to disk — the whole
/// file is never held in RAM), or null when a notice was already shown
/// (every fetch failure answers an honest themed notice, never a dead tap
/// — #1938). The token rides the Authorization header the AuthInterceptor
/// injects, never the URL.
///
/// 403/404 are the D4 serve-refusal families (the web twin's
/// openOkfSource maps exactly these two): they answer the unavailable
/// notice. 401 after the interceptor's own refresh+retry answers the
/// auth notice — the session is over, not the document.
Future<({File file, String fileName})?> fetchRepositoryFile({
  required BuildContext context,
  required http.Client? client,
  required String fileId,
  required Map<String, dynamic> docMetadata,
  String logTag = 'file.open',
}) async {
  if (client == null) {
    debugPrint('$logTag no_authenticated_client');
    _notice(context, tr('auth.sessionExpired'));
    return null;
  }

  final String viewUrl =
      '${getConfig().backendUrl}/api/files/$fileId/viewbrowser';
  debugPrint('$logTag fetching file_id=$fileId');

  final http.StreamedResponse response;
  try {
    // Streamed on purpose (#3379): the body pipes to the temp file as it
    // arrives — a whole crawl-sourced document buffered in RAM could
    // OOM-kill a low-memory device before the temp write ever happened.
    response = await client.send(http.Request('GET', Uri.parse(viewUrl)));
  } on AuthException {
    // The interceptor's refresh also failed — the session is over, not
    // the document (the ladder's honest expired-session rung).
    debugPrint('$logTag session_expired exception');
    if (!context.mounted) return null;
    _notice(context, tr('auth.sessionExpired'));
    return null;
  } catch (e) {
    debugPrint('$logTag fetch_failed error=$e');
    if (!context.mounted) return null;
    _notice(context, tr('sidebar.documentOpenError'));
    return null;
  }

  if (response.statusCode != 200) {
    // The body of a refusal is never read — drain it so the connection
    // returns to the pool clean.
    try {
      await response.stream.drain<void>();
    } catch (_) {}
    debugPrint('$logTag status=${response.statusCode}');
    if (!context.mounted) return null;
    if (response.statusCode == 403 || response.statusCode == 404) {
      // The D4 serve-refusal families (the web twin's openOkfSource maps
      // exactly these two) — the unavailable notice.
      _notice(context, tr('chatbot.sourceUnavailable'));
    } else if (response.statusCode == 401) {
      _notice(context, tr('auth.sessionExpired'));
    } else {
      _notice(context, tr('sidebar.documentOpenError'));
    }
    return null;
  }

  final String fileName = _resolveFileName(
    docMetadata,
    fileId,
    response.headers['content-type'] ?? '',
  );

  final File file;
  final IOSink sink;
  try {
    final Directory tmp = await getTemporaryDirectory();
    file = File('${tmp.path}/${_uniqueTempName(fileId, fileName)}');
    sink = file.openWrite();
  } catch (e) {
    debugPrint('$logTag temp_open_failed error=$e');
    if (!context.mounted) return null;
    _notice(context, tr('sidebar.documentOpenError'));
    return null;
  }
  try {
    await response.stream.pipe(sink);
  } catch (e) {
    // The connection died mid-download: close the sink and remove the
    // partial file — a truncated document must never reach a viewer.
    try {
      await sink.close();
    } catch (_) {}
    try {
      await file.delete();
    } catch (_) {}
    debugPrint('$logTag stream_failed error=$e');
    if (!context.mounted) return null;
    _notice(context, tr('sidebar.documentOpenError'));
    return null;
  }

  return (file: file, fileName: fileName);
}

/// Opens a doc-repository document on a Mobile/Desktop target: fetch
/// through the authenticated client, then either render markdown in-app
/// (no OS viewer exists for it on stock Android/iOS — #3379) or hand the
/// temp file to the OS viewer. The OS-open verb is platform glue
/// (OpenFilex on Android/iOS; a real viewer process on desktop) — the
/// harness cannot run it, so its failure answers the same notice as any
/// other open failure.
Future<void> openRepositoryFile({
  required BuildContext context,
  required http.Client? client,
  required String fileId,
  required Map<String, dynamic> docMetadata,
  String logTag = 'file.open',
}) async {
  final fetched = await fetchRepositoryFile(
    context: context,
    client: client,
    fileId: fileId,
    docMetadata: docMetadata,
    logTag: logTag,
  );
  if (fetched == null) return;
  if (!context.mounted) return;

  if (_isMarkdownDocument(docMetadata, fetched.fileName)) {
    try {
      final String text = await fetched.file.readAsString();
      if (!context.mounted) return;
      final Future<void> pushed = Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => _MarkdownDocumentPage(
            title: fetched.fileName,
            markdownText: text,
          ),
        ),
      );
      // The viewer lives past this verb — the route pop is the user's,
      // not the open's.
      debugPrint('$logTag markdown_rendered file=${fetched.fileName}');
      await pushed;
    } catch (e) {
      debugPrint('$logTag markdown_render_failed error=$e');
      if (!context.mounted) return;
      _notice(context, tr('sidebar.documentOpenError'));
    }
    return;
  }

  try {
    final result = await OpenFilex.open(fetched.file.path);
    if (result.type != ResultType.done) {
      debugPrint(
        '$logTag open_failed type=${result.type} message=${result.message}',
      );
      if (!context.mounted) return;
      _notice(context, tr('sidebar.documentOpenError'));
    }
  } catch (e) {
    debugPrint('$logTag open_failed error=$e');
    if (!context.mounted) return;
    _notice(context, tr('sidebar.documentOpenError'));
  }
}

/// The name the temp file carries — the metadata's file name when it has
/// one (the OS viewer picks the application by extension), the file id
/// otherwise. Path separators never survive into it. When the name has no
/// extension the served Content-Type supplies one (#3379): the viewer
/// routes on it, and `.bin` would hide a served markdown or pdf from it.
/// OKF origin rows carry the snake_case `file_name` (the CAP-2
/// projection's shape).
String _resolveFileName(
  Map<String, dynamic> docMetadata,
  String fileId,
  String contentType,
) {
  final dynamic raw =
      docMetadata['fileName'] ??
      docMetadata['document_name'] ??
      docMetadata['file_name'];
  final String name = raw?.toString() ?? '';
  final String safe = name.replaceAll(RegExp(r'[/\\]'), '_');
  if (safe.isEmpty) {
    return '$fileId${_extensionForContentType(contentType)}';
  }
  if (!safe.contains('.')) {
    return '$safe${_extensionForContentType(contentType)}';
  }
  return safe;
}

/// The file extension the served Content-Type names, `.bin` when the
/// server answers none this app recognises. Parameters (charset=…) are
/// not part of the type.
String _extensionForContentType(String contentType) {
  final String mime = contentType.split(';').first.trim().toLowerCase();
  const Map<String, String> byMime = {
    'application/pdf': '.pdf',
    'text/markdown': '.md',
    'text/x-markdown': '.md',
    'text/html': '.html',
    'text/plain': '.txt',
    'text/csv': '.csv',
    'application/json': '.json',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
        '.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
        '.xlsx',
    'application/zip': '.zip',
  };
  return byMime[mime] ?? '.bin';
}

/// The temp file name: the document's own name behind a file-id +
/// timestamp prefix (#3379) — the raw name alone in the SHARED temp dir
/// let two same-named documents race one path and a viewer could open the
/// other document's bytes.
String _uniqueTempName(String fileId, String fileName) {
  final String safeId = fileId.replaceAll(RegExp(r'[/\\]'), '_');
  final String stamp = DateTime.now().microsecondsSinceEpoch.toString();
  return '${safeId}_${stamp}_$fileName';
}

/// Markdown is a first-class ingest type, but OpenFilex finds no viewer
/// for it on stock Android/iOS — the file fetches and then answers "could
/// not open". Mirror of the web twin's `_isMarkdown`: the metadata type
/// field or the (possibly content-type-derived) extension.
bool _isMarkdownDocument(Map<String, dynamic> docMetadata, String fileName) {
  final String? type = docMetadata['type']?.toString().toLowerCase();
  if (type == 'markdown' || type == 'md') return true;
  final String lower = fileName.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

/// The in-app markdown surface (#3379): the fetched .md rendered in a
/// themed page instead of a doomed OS-open handoff.
class _MarkdownDocumentPage extends StatelessWidget {
  const _MarkdownDocumentPage({
    required this.title,
    required this.markdownText,
  });

  final String title;
  final String markdownText;

  @override
  Widget build(BuildContext context) {
    final tokens = ThemeManager().tokens;
    return Scaffold(
      backgroundColor: tokens.bg,
      appBar: AppBar(
        backgroundColor: tokens.surface,
        foregroundColor: tokens.fg,
        title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
      ),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(DsSpacing.md),
        child: MarkdownBody(
          data: markdownText,
          styleSheet: MarkdownStyleSheet(
            p: TextStyle(
              color: tokens.fg,
              fontSize: tokens.textMd,
              height: 1.5,
            ),
            h1: TextStyle(
              color: tokens.fg,
              fontSize: tokens.textLg,
              fontWeight: FontWeight.w700,
            ),
            h2: TextStyle(
              color: tokens.fg,
              fontSize: tokens.textMd,
              fontWeight: FontWeight.w700,
            ),
            codeblockDecoration: BoxDecoration(
              color: tokens.muted20,
              borderRadius: BorderRadius.circular(DsRadii.md),
            ),
          ),
        ),
      ),
    );
  }
}

void _notice(BuildContext context, String message) {
  final tokens = ThemeManager().tokens;
  ScaffoldMessenger.of(context).showSnackBar(
    SnackBar(
      backgroundColor: tokens.surface,
      content: Text(message, style: TextStyle(color: tokens.fg)),
    ),
  );
}

import 'dart:async';
import 'dart:convert';
// ignore: avoid_web_libraries_in_flutter, deprecated_member_use
import 'dart:html' as html;
import 'dart:typed_data';
import 'package:flutter/material.dart';
// ignore: depend_on_referenced_packages
import 'package:markdown/markdown.dart' as md;
import 'package:http/http.dart' as http;

import 'package:genie_ai_mobile/config/keycloak_config.dart';
import 'package:genie_ai_mobile/services/auth/auth_interceptor.dart'
    show AuthException;
import 'package:genie_ai_mobile/services/i18n_service.dart';
import 'package:genie_ai_mobile/utils/theme_manager.dart';

/// WEB implementation.
/// This file is ONLY imported when the app runs on the browser.
///
/// #1938: the bytes are fetched THROUGH the authenticated client — the
/// token rides the Authorization header the AuthInterceptor injects; the
/// old `?access_token=` URL form is gone. The failure ladder matches the
/// non-web half: 403/404 are the honest unavailable families, 401 the
/// expired-session notice, everything else the generic open error.
Future<void> openRepositoryFile({
  required BuildContext context,
  required http.Client? client,
  required String fileId,
  required Map<String, dynamic> docMetadata,
  String logTag = 'file.open',
}) async {
  if (client == null) {
    debugPrint('$logTag no_authenticated_client');
    _notice(context, tr('auth.sessionExpired'));
    return;
  }

  final String viewUrl =
      '${getConfig().backendUrl}/api/files/$fileId/viewbrowser';
  debugPrint("[WEB_UTILS] Opening web window for: $viewUrl");

  // 1. Open the window IMMEDIATELY to bypass popup blockers.
  final html.WindowBase openedWindow = html.window.open('', '_blank');

  http.Response response;
  try {
    // 2. Fetch the content through the authenticated client.
    response = await client.get(Uri.parse(viewUrl));
  } on AuthException {
    // The interceptor's refresh also failed — the session is over, not
    // the document (the ladder's honest expired-session rung).
    debugPrint("[WEB_UTILS] session expired");
    _closeQuietly(openedWindow);
    if (!context.mounted) return;
    _notice(context, tr('auth.sessionExpired'));
    return;
  } catch (e) {
    debugPrint("[WEB_UTILS] Network error: $e");
    _closeQuietly(openedWindow);
    if (!context.mounted) return;
    _notice(context, tr('sidebar.documentOpenError'));
    return;
  }

  try {
    if (response.statusCode == 403 || response.statusCode == 404) {
      debugPrint("[WEB_UTILS] unavailable: ${response.statusCode}");
      _closeQuietly(openedWindow);
      if (!context.mounted) return;
      _notice(context, tr('chatbot.sourceUnavailable'));
      return;
    }
    if (response.statusCode == 401) {
      debugPrint("[WEB_UTILS] session expired: 401");
      _closeQuietly(openedWindow);
      if (!context.mounted) return;
      _notice(context, tr('auth.sessionExpired'));
      return;
    }
    if (response.statusCode != 200) {
      debugPrint("[WEB_UTILS] Server error: ${response.statusCode}");
      _closeQuietly(openedWindow);
      if (!context.mounted) return;
      _notice(context, tr('sidebar.documentOpenError'));
      return;
    }

    // Determine type
    final bool isMarkdown = _isMarkdown(docMetadata);
    final String targetMimeType = isMarkdown
        ? 'text/markdown'
        : _getMimeType(docMetadata);

    // 3. Unwrap JSON/Base64 if necessary
    final html.Blob blob = await _unwrapBytes(
      response.bodyBytes,
      response.headers['content-type'] ?? '',
      targetMimeType,
    );

    if (!context.mounted) {
      // The surface died mid-open — the blank popup must not stand in for
      // the document (every failure branch closes it; so does this rung).
      _closeQuietly(openedWindow);
      return;
    }
    if (isMarkdown) {
      _handleMarkdownRender(context, openedWindow, blob, docMetadata);
    } else {
      // Standard File
      final url = html.Url.createObjectUrlFromBlob(blob);
      openedWindow.location.href = url;

      Future.delayed(const Duration(seconds: 15), () {
        html.Url.revokeObjectUrl(url);
      });
    }
  } catch (e) {
    debugPrint("[WEB_UTILS] Error: $e");
    _closeQuietly(openedWindow);
    if (!context.mounted) return;
    _notice(context, '${tr('sidebar.documentOpenError')}: $e');
  }
}

void _closeQuietly(html.WindowBase window) {
  try {
    window.close();
  } catch (_) {}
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

// --- HELPER FUNCTIONS (Restored Logic) ---

void _handleMarkdownRender(
  BuildContext context,
  html.WindowBase win,
  html.Blob blob,
  Map<String, dynamic> doc,
) {
  final reader = html.FileReader();
  reader.onError.listen((e) {
    // The read itself failed: the blank popup must not stand in for the
    // document (the old completer closed the window + surfaced the error).
    debugPrint("[WEB_UTILS] FileReader error: $e");
    _closeQuietly(win);
    if (context.mounted) _notice(context, tr('sidebar.documentOpenError'));
  });
  reader.onLoadEnd.listen((e) {
    try {
      final String text = reader.result as String;

      // Limit check (5MB) - if too large, download instead of render
      if (text.length > 5 * 1024 * 1024) {
        debugPrint(
          "[WEB_UTILS] File too large for markdown render. Downloading.",
        );
        _downloadFallback(win, blob, doc);
        return;
      }

      final String htmlContent = md.markdownToHtml(text);

      // Determine styling based on mode
      final bool isDark = ThemeManager().isDarkMode;
      final String bgColor = isDark ? '#0d1117' : '#ffffff';
      final String textColor = isDark ? '#c9d1d9' : '#24292e';
      final String preBg = isDark ? '#161b22' : '#f6f8fa';
      final String codeBg = isDark ? 'rgba(110,118,129,0.4)' : '#f6f8fa';

      final String styledHtml =
          '''
<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${doc['title'] ?? 'Document'}</title>
<style>
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    line-height: 1.6;
    padding: 40px;
    max-width: 900px;
    margin: 0 auto;
    color: $textColor;
    background-color: $bgColor;
  }
  pre { background: $preBg; padding: 16px; border-radius: 6px; overflow-x: auto; }
  code { background: $codeBg; padding: 3px 6px; border-radius: 3px; font-family: monospace; }
  img { max-width: 100%; }
</style>
</head>
<body>
$htmlContent
</body>
</html>
''';
      final htmlBlob = html.Blob([styledHtml], 'text/html');
      final url = html.Url.createObjectUrlFromBlob(htmlBlob);

      // Navigate the window to our generated HTML blob
      win.location.href = url;

      Future.delayed(
        const Duration(seconds: 15),
        () => html.Url.revokeObjectUrl(url),
      );
    } catch (err) {
      debugPrint("[WEB_UTILS] Markdown render failed: $err");
      _downloadFallback(win, blob, doc);
      if (context.mounted) _notice(context, tr('sidebar.documentOpenError'));
    }
  });
  reader.readAsText(blob);
}

void _downloadFallback(
  html.WindowBase win,
  html.Blob blob,
  Map<String, dynamic> doc,
) {
  final url = html.Url.createObjectUrlFromBlob(blob);
  final anchor = html.AnchorElement(href: url)
    ..download = doc['fileName'] ?? doc['file_name'] ?? 'document.md';
  anchor.click();
  html.Url.revokeObjectUrl(url);
  win.close();
}

/// The serve path can answer a JSON envelope carrying the bytes base64
/// (legacy /view shape); unwrap it into a typed blob. Anything unreadable
/// rides as the original bytes.
Future<html.Blob> _unwrapBytes(
  Uint8List bytes,
  String contentType,
  String mimeType,
) async {
  final html.Blob originalBlob = html.Blob([bytes], contentType);
  if (contentType.contains('json')) {
    try {
      final dynamic parsed = jsonDecode(utf8.decode(bytes));
      String? content;

      if (parsed is Map) {
        if (parsed.containsKey('data') && parsed['data'] is Map) {
          content ??= parsed['data']['base64'] ?? parsed['data']['content'];
        }
        content ??= parsed['base64'] ?? parsed['content'] ?? parsed['file'];
      }

      if (content != null) {
        try {
          final decoded = base64Decode(content);
          return html.Blob([decoded], mimeType);
        } catch (_) {
          return html.Blob([content], mimeType);
        }
      }
    } catch (_) {
      return originalBlob;
    }
  }
  return originalBlob;
}

bool _isMarkdown(Map<String, dynamic> doc) {
  final String? type = doc['type']?.toString().toLowerCase();
  if (type == 'markdown' || type == 'md') return true;
  final String name =
      (doc['fileName'] ??
              doc['document_name'] ??
              doc['file_name'] ??
              doc['title'])
          ?.toString()
          .toLowerCase() ??
      '';
  return name.endsWith('.md') || name.endsWith('.markdown');
}

String _getMimeType(Map<String, dynamic> doc) {
  final String? type = doc['type']?.toString().toLowerCase();
  final String name =
      (doc['fileName'] ??
              doc['document_name'] ??
              doc['file_name'] ??
              doc['title'])
          ?.toString()
          .toLowerCase() ??
      '';

  if (type == 'pdf' || name.endsWith('.pdf')) {
    return 'application/pdf';
  }
  if (type == 'html' || name.endsWith('.html')) {
    return 'text/html';
  }
  if (type == 'docx' || name.endsWith('.docx')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (type == 'xlsx' || name.endsWith('.xlsx')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  return 'application/octet-stream';
}

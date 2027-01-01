// lib/components/chat/stub_file_utils.dart
//
// The NON-WEB half of the file_utils conditional import pair (the web half
// is web_file_utils.dart). It carries the open verbs for the citation
// surfaces.

import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:open_filex/open_filex.dart';
import 'package:path_provider/path_provider.dart';

import '../../config/keycloak_config.dart';
import '../../services/auth/auth_interceptor.dart' show AuthException;
import '../../services/i18n_service.dart';
import '../../utils/theme_manager.dart';

/// The fetched bytes plus the temp-file name, or null when a notice was
/// already shown (every fetch failure answers an honest themed notice,
/// never a dead tap — #1938). The token rides the Authorization header the
/// AuthInterceptor injects, never the URL.
///
/// 403/404 are the D4 serve-refusal families (the web twin's
/// openOkfSource maps exactly these two): they answer the unavailable
/// notice. 401 after the interceptor's own refresh+retry answers the
/// auth notice — the session is over, not the document.
Future<({Uint8List bytes, String fileName})?> fetchRepositoryFile({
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

  final http.Response response;
  try {
    response = await client.get(Uri.parse(viewUrl));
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

  if (response.statusCode == 403 || response.statusCode == 404) {
    debugPrint('$logTag unavailable status=${response.statusCode}');
    if (!context.mounted) return null;
    _notice(context, tr('chatbot.sourceUnavailable'));
    return null;
  }
  if (response.statusCode == 401) {
    debugPrint('$logTag session_expired status=401');
    if (!context.mounted) return null;
    _notice(context, tr('auth.sessionExpired'));
    return null;
  }
  if (response.statusCode != 200) {
    debugPrint('$logTag unexpected_status=${response.statusCode}');
    if (!context.mounted) return null;
    _notice(context, tr('sidebar.documentOpenError'));
    return null;
  }

  return (
    bytes: response.bodyBytes,
    fileName: _resolveFileName(docMetadata, fileId),
  );
}

/// Opens a doc-repository document on a Mobile/Desktop target: fetch
/// through the authenticated client, then hand the bytes to the OS viewer
/// via a temp file. The OS-open verb is platform glue (OpenFilex on
/// Android/iOS; a real viewer process on desktop) — the harness cannot run
/// it, so its failure answers the same notice as any other open failure.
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

  try {
    final Directory tmp = await getTemporaryDirectory();
    final File file = File('${tmp.path}/${fetched.fileName}');
    // No fsync: the file is a throwaway handed to the viewer in this
    // process lifetime — durability buys nothing on the open path.
    await file.writeAsBytes(fetched.bytes);
    final result = await OpenFilex.open(file.path);
    if (result.type != ResultType.done) {
      debugPrint(
        '$logTag open_failed type=${result.type} message=${result.message}',
      );
      if (!context.mounted) return;
      _notice(context, tr('sidebar.documentOpenError'));
    }
  } catch (e) {
    debugPrint('$logTag write_or_open_failed error=$e');
    if (!context.mounted) return;
    _notice(context, tr('sidebar.documentOpenError'));
  }
}

/// The name the temp file carries — the metadata's file name when it has
/// one (the OS viewer picks the application by extension), the file id
/// otherwise. Path separators never survive into it. OKF origin rows carry
/// the snake_case `file_name` (the CAP-2 projection's shape).
String _resolveFileName(Map<String, dynamic> docMetadata, String fileId) {
  final dynamic raw =
      docMetadata['fileName'] ??
      docMetadata['document_name'] ??
      docMetadata['file_name'];
  final String name = raw?.toString() ?? '';
  final String safe = name.replaceAll(RegExp(r'[/\\]'), '_');
  return safe.isEmpty || !safe.contains('.') ? '$fileId.bin' : safe;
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

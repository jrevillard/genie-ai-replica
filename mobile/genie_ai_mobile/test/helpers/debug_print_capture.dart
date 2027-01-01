import 'package:flutter/foundation.dart';

/// Captures what the code under test reports on the app's log surface
/// (debugPrint) into a list assertions can read. The restore is
/// explicit — pair the capture with `tearDown(capture.restore)` or a
/// `try/finally` — a forgotten restore leaks the stub into every later
/// test in the file.
///
/// ```dart
/// final reports = captureDebugPrints();
/// addTearDown(reports.restore);
/// ```
final class DebugPrintCapture {
  final List<String> messages = <String>[];

  DebugPrintCapture() {
    debugPrint = (String? message, {int? wrapWidth}) {
      if (message != null) messages.add(message);
    };
  }

  void restore() => debugPrint = debugPrintThrottled;
}

DebugPrintCapture captureDebugPrints() => DebugPrintCapture();

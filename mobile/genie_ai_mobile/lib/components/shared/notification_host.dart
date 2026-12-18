import 'dart:async';

import 'package:flutter/material.dart';
import 'package:genie_ai_mobile/design_system/tokens/spacing.dart';
import 'package:genie_ai_mobile/services/notification_service.dart';
import 'package:genie_ai_mobile/utils/theme_manager.dart';

/// The one surface that draws [NotificationService]'s events.
///
/// The service is a broadcast producer with no renderer of its own: every
/// chat failure, pause-decision reason and save/export outcome is invisible
/// unless a host listens. Mounted once at the app shell, this host turns
/// each event into a transient snack bar, coloured and glyphed by its type.
class NotificationHost extends StatefulWidget {
  const NotificationHost({super.key, required this.child});

  final Widget child;

  @override
  State<NotificationHost> createState() => _NotificationHostState();
}

class _NotificationHostState extends State<NotificationHost> {
  StreamSubscription<NotificationEvent>? _subscription;

  @override
  void initState() {
    super.initState();
    _subscription = NotificationService.events.listen(_show);
  }

  @override
  void dispose() {
    _subscription?.cancel();
    super.dispose();
  }

  void _show(NotificationEvent event) {
    if (!mounted) return;
    final messenger = ScaffoldMessenger.maybeOf(context);
    if (messenger == null) return;
    final tokens = ThemeManager().tokens;
    final (IconData icon, Color color) = switch (event.type) {
      NotificationType.success => (Icons.check_circle_outline, tokens.success),
      NotificationType.error => (Icons.error_outline, tokens.danger),
      NotificationType.warning => (
        Icons.warning_amber_outlined,
        tokens.warning,
      ),
      NotificationType.info => (Icons.info_outline, tokens.info),
    };
    messenger
      ..removeCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          key: ValueKey('notification-${event.type.name}'),
          duration: Duration(milliseconds: event.duration),
          content: Row(
            children: [
              Icon(icon, color: color, size: 20),
              const SizedBox(width: DsSpacing.sm),
              Expanded(child: Text(event.message)),
            ],
          ),
        ),
      );
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

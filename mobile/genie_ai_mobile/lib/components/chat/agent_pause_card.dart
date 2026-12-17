import 'package:flutter/material.dart';

import '../../design_system/components/ds_button.dart';
import '../../design_system/tokens/radii.dart';
import '../../design_system/tokens/spacing.dart';
import '../../services/i18n_service.dart';
import '../../utils/theme_manager.dart' show ThemeManager;

/// The agent pause card: the turn's pause for a human decision, rendered
/// from the turn's live `agent_pause` frame.
///
/// The mobile rendering of the same contract the web chat carries (the
/// frontend→twin rule: every web handle has its Key twin). Each pending
/// call shows its LABEL as the primary text — the raw `argument_summary`
/// is the bounded secondary detail underneath, never the primary label.
/// An approval pause (`kind: 'approval'`) offers the approve/decline
/// pair; a declared options list renders one button per option. A tap
/// hands ONE decision map to [onDecide] — the chat surface owns the POST
/// and the resumed run's stream.
///
/// The card is live-SSE state only: nothing of the pause persists onto a
/// conversation (a paused turn never joins one), so a reload loses the
/// surface while the server-side endpoint stays valid — the designed
/// posture, not a gap.
///
/// Handles (the web card's twins): the container is
/// `ValueKey('agent_pause_card')`, the option buttons
/// `ValueKey('agent_pause_option_<n>')`, the approval pair
/// `ValueKey('agent_pause_approve')` / `ValueKey('agent_pause_decline')`.
class AgentPauseCard extends StatelessWidget {
  /// The pause state the turn carries: `{pauseId, kind, items, options?,
  /// mintedAt, lifetimeS}` — the parser event's own fields.
  final Map<String, dynamic> pause;

  /// Called with ONE decision map: `{call_index: 0, approve: bool}` for
  /// the approval pair, `{call_index: 0, chosen_option: String}` for an
  /// option. The one-pending-call pause of today decides at index 0.
  final void Function(Map<String, dynamic> decision) onDecide;

  /// Whether the decision controls accept taps. The chat surface passes
  /// the turn's own state (the web binding's twin): false while the turn
  /// streams, while a decision POST is in flight, or when the terminal
  /// frame carries no pause/query id — a decision outside those windows
  /// would be swallowed or doubled, never answered.
  final bool enabled;

  const AgentPauseCard({
    super.key,
    required this.pause,
    required this.onDecide,
    this.enabled = true,
  });

  @override
  Widget build(BuildContext context) {
    final tokens = ThemeManager().tokens;
    final items = pause['items'] is List ? pause['items'] as List : const [];
    final options = pause['options'] is List
        ? pause['options'] as List
        : const [];

    return Container(
      key: const ValueKey('agent_pause_card'),
      padding: const EdgeInsets.all(DsSpacing.md),
      decoration: BoxDecoration(
        color: tokens.muted20,
        borderRadius: BorderRadius.circular(DsRadii.md),
        border: Border.all(color: tokens.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            tr('chatbot.agentPause.title'),
            style: TextStyle(
              fontSize: tokens.textSm,
              color: tokens.fg,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: DsSpacing.sm),
          ...items.map(_itemRow),
          // A refusal the endpoint wrote a reason for: the reason renders
          // HERE, on the card. The already-decided answer stamps it from
          // the decision POST's refusal body — the decision cannot be
          // changed, so the card stays as the visible trace of the
          // turn's outcome rather than vanishing with it.
          if (pause['refusal'] is String &&
              (pause['refusal'] as String).isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(bottom: DsSpacing.sm),
              child: Text(
                pause['refusal'] as String,
                key: const ValueKey('agent_pause_refusal'),
                style: TextStyle(fontSize: tokens.textSm, color: tokens.danger),
              ),
            ),
          const SizedBox(height: DsSpacing.sm),
          Wrap(
            spacing: DsSpacing.sm,
            runSpacing: DsSpacing.sm,
            children: [..._optionButtons(options), ..._approvalButtons()],
          ),
        ],
      ),
    );
  }

  /// One pending call: the LABEL is the primary text, the bounded
  /// argument summary the secondary detail underneath. The summary never
  /// takes the label's place — the label is the call's display name, the
  /// summary its bounded arguments.
  Widget _itemRow(dynamic item) {
    if (item is! Map) return const SizedBox.shrink();
    final tokens = ThemeManager().tokens;
    final label = item['label'];
    final summary = item['argument_summary'];
    return Padding(
      padding: const EdgeInsets.only(bottom: DsSpacing.xs),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            label is String && label.isNotEmpty
                ? label
                : tr('chatbot.agentActivity.working'),
            style: TextStyle(fontSize: tokens.textMd, color: tokens.fg),
          ),
          if (summary is String && summary.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: DsSpacing.xs),
              child: Text(
                summary,
                style: TextStyle(fontSize: tokens.textXs, color: tokens.fg50),
              ),
            ),
        ],
      ),
    );
  }

  /// The declared choices of an input pause: one button per option, in
  /// the order the frame declared.
  List<Widget> _optionButtons(List options) {
    return [
      for (var i = 0; i < options.length; i++)
        if (options[i] is String)
          DsButton(
            key: ValueKey('agent_pause_option_$i'),
            label: options[i] as String,
            variant: DsButtonVariant.secondary,
            small: true,
            disabled: !enabled,
            onPressed: () => onDecide({
              'call_index': 0,
              'chosen_option': options[i] as String,
            }),
          ),
    ];
  }

  /// The approval pair, on an approval pause only.
  List<Widget> _approvalButtons() {
    if (pause['kind'] != 'approval') return const [];
    return [
      DsButton(
        key: const ValueKey('agent_pause_approve'),
        label: tr('chatbot.agentPause.approve'),
        variant: DsButtonVariant.primary,
        small: true,
        disabled: !enabled,
        onPressed: () => onDecide({'call_index': 0, 'approve': true}),
      ),
      DsButton(
        key: const ValueKey('agent_pause_decline'),
        label: tr('chatbot.agentPause.decline'),
        variant: DsButtonVariant.secondary,
        small: true,
        disabled: !enabled,
        onPressed: () => onDecide({'call_index': 0, 'approve': false}),
      ),
    ];
  }
}

import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/quick_help_scope.dart';
import 'package:genie_ai_mobile/services/genie_ai_config.dart';

/// The contract between the configuration the app READS and the code
/// that reads it. Issue #1124 was a silent divergence: the widget read
/// an `appearance` block that no shipped file declares, so every card
/// rendered blank while the unit tests stayed green. A hand-written
/// fixture moves with the code and cannot catch that class - this test
/// reads the real documents.
///
/// TWO real documents since #1211: the DEPLOYMENT's file (the web's
/// runtime file under `components/gov-chat-frontend/public/config/` —
/// what a running app fetches at startup, and therefore the PRIMARY
/// contract) and the mobile's bundled asset (what an offline start or a
/// failed fetch falls back to). Both must parse into the cards the
/// grid shows, and neither may carry a shape the hidden-flag report
/// would fire on.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  /// The deployment's served configuration, read out of the web tree
  /// (this test runs from `mobile/genie_ai_mobile/`).
  late Map<String, dynamic> served;
  late Map<String, dynamic> config;

  setUpAll(() async {
    served =
        jsonDecode(
              File(
                '../../components/gov-chat-frontend/public/config/genie-ai-config.json',
              ).readAsStringSync(),
            )
            as Map<String, dynamic>;
    final raw = await rootBundle.loadString(
      'assets/config/genie-ai-config.json',
    );
    config = jsonDecode(raw) as Map<String, dynamic>;
  });

  group('the shipped Quick Help configuration', () {
    test('every button parses to a card the grid can show', () async {
      final (layout, buttons) = parseQuickHelpConfig(config, 'en');

      // The grid's layout block: absent in the shipped file, and the
      // grid's own defaults take over.
      expect(layout, isEmpty);
      expect(buttons, isNotEmpty);

      // The shipped entries, read raw: the card the widget shows must
      // BE the shipped card, not merely a card with some text.
      final shipped =
          (config['features']['chat']['quickHelp']['buttons'] as List<dynamic>)
              .cast<Map<String, dynamic>>();

      for (var i = 0; i < buttons.length; i++) {
        final button = buttons[i];
        final raw = shipped.firstWhere(
          (entry) => entry['id'] == button['id'],
          orElse: () => <String, dynamic>{},
        );

        // The card's LABEL: the shipped title, resolved under English.
        // The shipped shape is a locale map; a scalar is a legal title
        // too (resolveConfigText reads one), so it is compared as
        // itself - a shape change FAILS the assertion, it does not
        // throw on the dynamic read.
        final shippedTitle = raw['title'];
        final expectedTitle = shippedTitle is Map
            ? shippedTitle['en']
            : shippedTitle;
        expect(
          button['resolvedTitle'],
          expectedTitle,
          reason: 'button ${button['id']} does not show the shipped title',
        );
        // The card's ICON: the shipped icon's basename, as a bundled
        // asset that actually loads (the pre-fix fallback named a file
        // the app never shipped). A card that declares NO icon carries
        // no asset - the neutral help icon is the contract for it.
        final iconAsset = button['iconAsset']?.toString() ?? '';
        final shippedValue = raw['icon']?['value']?.toString() ?? '';
        if (shippedValue.isEmpty) {
          expect(
            iconAsset,
            isEmpty,
            reason: 'button ${button['id']} declares no icon',
          );
          continue;
        }
        expect(
          iconAsset,
          'assets/config/quickhelp/${shippedValue.split('/').last}',
          reason: 'button ${button['id']} does not show the shipped icon',
        );
        // The asset must LOAD: an async call cannot throw
        // synchronously, so the explicit form is the awaited future.
        await expectLater(
          rootBundle.loadString(iconAsset),
          completes,
          reason: 'button ${button['id']} names a missing asset',
        );
      }
    });
  });

  /// The widget's OWN read of the button, not the parse's. The bug of
  /// issue #1124 lived here - the grid read `button['appearance']`
  /// while the parse was correct - and a widget test would bind it
  /// (#1191). Until that harness exists, this is the cheapest guard
  /// that fails when the contract changes. Two regions, because the
  /// bug had two halves in different places:
  ///
  /// - the RAW config blocks (`appearance`, `action`) must not be read
  ///   ANYWHERE in the widget: the parse owns them, and the press
  ///   path sits far above the grid;
  /// - the grid's card must read the title the parse resolved, scoped
  ///   to the grid itself: a whole-file grep was satisfied by two
  ///   unrelated call sites, and the raw `title` key IS read from
  ///   other maps elsewhere in the file (a conversation's title).
  ///
  /// A source guard has limits a behaviour test does not: it greps
  /// text, and a string literal containing `//` truncates the comment
  /// strip from there (it can miss a violation on that line; it
  /// cannot invent one). #1191 replaces this group.
  group('the chat widget reads the shipped shape', () {
    /// The source with comments stripped: a guard that can be
    /// satisfied by a comment proves nothing (the mutation that
    /// silenced the grid's title read left the identifier in a
    /// neighbouring comment and the guard stayed green).
    String stripComments(String source) {
      return source
          .replaceAll(RegExp(r'///[^\n]*'), '')
          .replaceAll(RegExp(r'//[^\n]*'), '')
          .replaceAll(RegExp(r'/\*[\s\S]*?\*/'), '');
    }

    String sourceOf() =>
        File('lib/components/chat/chatbot_component.dart').readAsStringSync();

    /// The GRID's card only: from the file's single
    /// `final button = gridButtons[index];` — the lazy sliver grid's
    /// tile read (the diagnosis rows build from `broken[index]`, never
    /// from `gridButtons`) — to the next section marker. Bounded on
    /// both ends, because the dialogs below the grid read their own
    /// maps and are not this contract.
    String gridCode() {
      final source = sourceOf();
      final start = source.indexOf('final button = gridButtons[index];');
      expect(
        start,
        greaterThanOrEqualTo(0),
        reason: 'the grid is gone from the widget',
      );
      expect(
        source.indexOf('final button = gridButtons[index];', start + 1),
        -1,
        reason: 'a second grid exists - the guard must name its own',
      );
      final end = source.indexOf('// Confirm Dialogs & Save/Export Alerts');
      expect(
        end,
        greaterThan(start),
        reason: 'the section after the grid is gone - re-bound the guard',
      );
      return stripComments(source.substring(start, end));
    }

    test('the widget does not read the raw config blocks', () {
      expect(
        RegExp(
          r'\[\s*[\x27\x22](appearance|action)[\x27\x22]\s*\]',
        ).hasMatch(stripComments(sourceOf())),
        isFalse,
        reason:
            'the parse owns the raw blocks; the widget reads what it '
            'resolved (the grid AND the press path)',
      );
    });

    test('the grid reads the title the parse resolved', () {
      expect(
        RegExp(r'quickHelpTitleOf\s*\(\s*button\s*\)').hasMatch(gridCode()),
        isTrue,
        reason: 'the grid card must show the resolved title',
      );
    });

    test('the grid does not read the raw title key', () {
      expect(
        RegExp(r'\[\s*[\x27\x22]title[\x27\x22]\s*\]').hasMatch(gridCode()),
        isFalse,
        reason: 'the raw title is a locale map, not a label',
      );
    });
  });

  /// The SERVED configuration — the document a running app actually
  /// adopts at startup (#1211) — parses to the same grid, and every
  /// icon it names is one the mobile bundle carries (a name the bundle
  /// lacks renders the card's fallback glyph, the divergence the
  /// bundled-only contract could never see).
  group('the served deployment configuration', () {
    test('every button parses to a card the grid can show', () async {
      final (layout, buttons) = parseQuickHelpConfig(served, 'en');
      expect(layout, isEmpty);
      expect(buttons, hasLength(9));

      final shipped =
          (served['features']['chat']['quickHelp']['buttons'] as List<dynamic>)
              .cast<Map<String, dynamic>>();
      for (var i = 0; i < buttons.length; i++) {
        final button = buttons[i];
        final shippedValue = shipped[i]['icon']?['value']?.toString() ?? '';
        final iconAsset = button['iconAsset']?.toString() ?? '';
        expect(
          iconAsset,
          'assets/config/quickhelp/${shippedValue.split('/').last}',
          reason: 'button ${button['id']} does not show the served icon',
        );
        await expectLater(
          rootBundle.loadString(iconAsset),
          completes,
          reason:
              'button ${button['id']} names an asset the mobile bundle '
              'does not carry',
        );
      }
    });

    test(
      'the served app icon resolves on mobile through the basename rule',
      () async {
        // The resolver maps a served `/config/...` value to its basename
        // under the bundled config-asset directory — the served file's
        // icon must be one the mobile carries, or the branding falls
        // back to the default (#1724). The load is AWAITED: a missing
        // asset surfaces asynchronously, and a synchronous closure over
        // the un-awaited future can never fail.
        final value = served['app']['icon']['value'] as String;
        final basename = value.split('/').last;
        await expectLater(
          rootBundle.load('assets/config/$basename'),
          completes,
          reason:
              'the served app icon "$value" has no bundled copy under '
              'assets/config/',
        );
      },
    );

    test('neither shipped document fires the hidden-flag shape report', () {
      // The two documents the app can adopt are shape-clean: the
      // report exists for hand-edited deployments, and a shipped typo
      // here would mean the evidence channel ships pre-armed.
      final reports = <String>[];
      debugPrint = (String? message, {int? wrapWidth}) {
        if (message != null) reports.add(message);
      };
      try {
        validateQuickHelpButtons(served);
        validateQuickHelpButtons(config);
      } finally {
        debugPrint = debugPrintThrottled;
      }
      expect(reports, isEmpty);
    });
  });
}

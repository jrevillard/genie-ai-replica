// REPRODUCTION for #2018 — profile screen rebuild storm.
// Storm detector: a quiescent screen schedules no frames. After the load
// settles, idle pumps and a single keystroke must leave the scheduler idle
// (`hasScheduledFrame == false`); a setState loop never lets it rest.
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/user/user_profile_component.dart';
import 'package:genie_ai_mobile/design_system/components/ds_button.dart';
import 'package:genie_ai_mobile/providers/api_providers.dart';
import 'package:genie_ai_mobile/services/i18n_service.dart';
import 'package:plugin_platform_interface/plugin_platform_interface.dart';

import '../../helpers/mock_current_user_api.dart';
import '../../helpers/test_app.dart';
import '../../helpers/theme_helper.dart';

/// Inert FilePicker for the test environment: the profile screen reads
/// `FilePicker.platform` in its constructor, and the plugin's late static
/// throws in a widget test before any test logic runs.
class _FakeFilePicker extends FilePicker with MockPlatformInterfaceMixin {
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

void main() {
  late MockCurrentUserApi api;

  setUp(() {
    setupLightTokens();
    api = MockCurrentUserApi();
    FilePicker.platform = _FakeFilePicker();
  });

  tearDown(() {
    resetThemeManager();
  });

  Future<void> pumpScreen(WidgetTester tester) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [currentUserApiProvider.overrideWithValue(api)],
        child: testAppShell(
          () => const UserProfileScreen(user: {'id': 'user-1'}),
        ),
      ),
    );
  }

  /// Pumps [frames] idle frames and reports whether the scheduler ever
  /// went quiet (a settled screen stops scheduling; a storm never does).
  Future<bool> wentQuiet(WidgetTester tester, int frames) async {
    for (var i = 0; i < frames; i++) {
      await tester.pump(const Duration(milliseconds: 100));
      if (!SchedulerBinding.instance.hasScheduledFrame) return true;
    }
    // The loop's last check already covered this condition — an unquiet
    // screen falls through to here.
    return false;
  }

  testWidgets('screen settles after load — no autonomous rebuild loop', (
    tester,
  ) async {
    await pumpScreen(tester);
    final quiet = await wentQuiet(tester, 10);
    expect(
      quiet,
      isTrue,
      reason:
          'The profile screen never went quiet after loading — '
          'an autonomous rebuild loop is running.',
    );
  });

  /// The screen's own AppBar Save button is a descendant of
  /// _UserProfileScreenState's build and of nothing else: when the screen
  /// rebuilds, its build creates a NEW DsButton widget instance; a
  /// field-local change must not. Identity comparison is the rebuild probe.
  DsButton appBarSaveButton(WidgetTester tester) => tester.widget<DsButton>(
    find
        .descendant(of: find.byType(AppBar), matching: find.byType(DsButton))
        .first,
  );

  testWidgets('typing in one field does not rebuild the screen', (
    tester,
  ) async {
    // #2018: the TextFormField manages its own text state; recording the
    // value must not rebuild the whole 12-section screen.
    await pumpScreen(tester);
    expect(
      await wentQuiet(tester, 10),
      isTrue,
      reason: 'screen storming before interaction',
    );

    final field = find.widgetWithText(
      TextFormField,
      'Full name (including aliases)',
    );
    expect(field, findsOneWidget, reason: 'fullName field not found');
    final saveBefore = appBarSaveButton(tester);
    await tester.enterText(field, 'A');
    await tester.pump();
    final saveAfter = appBarSaveButton(tester);
    // Post-condition: the keystroke actually reached the form data.
    expect(tester.state<FormFieldState<String>>(field).value, 'A');
    expect(
      identical(saveBefore, saveAfter),
      isTrue,
      reason:
          'One keystroke rebuilt the whole profile screen — the 12-section '
          'setState churn the profile storm is made of.',
    );
  });

  testWidgets('picking a dropdown value schedules no rebuild frame', (
    tester,
  ) async {
    // Same contract for the dropdown rung: the DropdownButtonFormField
    // displays its own selection; recording the value must not rebuild.
    await pumpScreen(tester);
    expect(
      await wentQuiet(tester, 10),
      isTrue,
      reason: 'screen storming before interaction',
    );

    // The personal tab carries exactly two dropdowns; gender is the first
    // field of the section after fullName and the date-of-birth picker,
    // below the fold — bring it on screen before the tap.
    final dropdown = find.byType(DropdownButtonFormField<String>).first;
    expect(dropdown, findsOneWidget, reason: 'gender dropdown not found');
    await tester.scrollUntilVisible(
      dropdown,
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    await tester.tap(dropdown);
    await tester.pumpAndSettle();
    // The menu is open: the item texts are on screen (guards against a
    // missed tap making the contract below vacuous).
    expect(find.text(tr('userProfile.gender.male')), findsWidgets);
    await tester.tap(find.text(tr('userProfile.gender.male')).last);
    final saveBefore = appBarSaveButton(tester);
    await tester.tap(find.text(tr('userProfile.gender.male')).last);
    await tester.pumpAndSettle();
    // Post-condition: the pick actually registered on the field.
    expect(tester.state<FormFieldState<String>>(dropdown).value, 'Male');
    final saveAfter = appBarSaveButton(tester);
    expect(
      identical(saveBefore, saveAfter),
      isTrue,
      reason:
          'A dropdown pick rebuilt the whole profile screen — '
          'the 12-section setState churn.',
    );
  });

  testWidgets('the initials avatar follows the typed name without a screen '
      'rebuild', (tester) async {
    // The avatar's initials read the fullName; with the per-keystroke
    // setState gone they follow through their own notifier subtree.
    await pumpScreen(tester);
    expect(
      await wentQuiet(tester, 10),
      isTrue,
      reason: 'screen storming before interaction',
    );

    final field = find.widgetWithText(
      TextFormField,
      'Full name (including aliases)',
    );
    final saveBefore = appBarSaveButton(tester);
    await tester.enterText(field, 'Maria');
    await tester.pump();
    final saveAfter = appBarSaveButton(tester);

    expect(
      find.text('M'),
      findsOneWidget,
      reason: 'single-word name initials = first letter',
    );
    expect(
      identical(saveBefore, saveAfter),
      isTrue,
      reason:
          'The initials update must rebuild only the initials subtree, '
          'never the whole screen.',
    );

    // Regression: a name with CONSECUTIVE spaces used to index ''[0] —
    // RangeError mid-keystroke on the notifier path (#2018 quality pass).
    await tester.enterText(field, 'Maria  X');
    await tester.pump();
    expect(
      find.text('MX'),
      findsOneWidget,
      reason: 'empty segments skipped: first two words',
    );
    expect(tester.takeException(), isNull);
  });
}

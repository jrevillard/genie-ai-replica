import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/okf/concept_browser_controller.dart';
import 'package:genie_ai_mobile/okf/concept_browser_repository.dart';
import 'package:genie_ai_mobile/services/okf_translation_service.dart';
import 'package:openapi/api.dart';
import 'package:genie_ai_mobile/services/i18n_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers/browser_fakes.dart';

/// #2595 — the controller translates what it shows. The mobile mirror of
/// the web store slice's suite (!1437): a non-en locale translates tree
/// titles in place and card title+body on select; en never calls the
/// translator; a per-item failure keeps the English original and arms the
/// sticky session flag (a fresh open resets it; a later clean page never
/// un-arms it); a locale switch mid-session re-opens the same repository
/// fresh in the new locale.
class FakeOkfTranslationService implements OkfTranslationService {
  FakeOkfTranslationService({this.locale = 'en', this.needs = false});

  String locale;
  bool needs;
  final Map<String, String> titleByLocale = {};
  final Map<String, String> bodyByLocale = {};
  final List<List<String>> titleBatches = [];
  final List<String> bodyCalls = [];
  bool failAllTitles = false;
  bool failAllBodies = false;
  int titleCalls = 0;

  @override
  String get currentLocale => locale;

  @override
  bool needsTranslation(String? locale) => needs;

  @override
  Future<OkfTranslationResult> translateConceptBody(
    String repoId,
    String conceptId,
    String? markdown,
    String locale,
  ) async {
    bodyCalls.add(conceptId);
    if (failAllBodies) return OkfTranslationResult(false, markdown ?? '');
    final translated = bodyByLocale['$locale:$conceptId'];
    if (translated == null) return OkfTranslationResult(false, markdown ?? '');
    return OkfTranslationResult(true, translated);
  }

  @override
  Future<List<OkfTranslationResult>> translateTitles(
    List<String> titles,
    String locale,
  ) async {
    titleCalls++;
    titleBatches.add(titles);
    return [
      for (final t in titles)
        if (!failAllTitles && titleByLocale['$locale:$t'] != null)
          OkfTranslationResult(true, titleByLocale['$locale:$t']!)
        else
          OkfTranslationResult(false, t),
    ];
  }
}

void main() {
  late FakeConceptBrowserRepository fake;
  late FakeOkfTranslationService translation;
  late ProviderContainer container;

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    // The i18n singleton outlives a single test — reset the locale so the
    // locale-change test's changeLanguage actually changes something.
    await I18nService().changeLanguage('en');
    fake = FakeConceptBrowserRepository();
    translation = FakeOkfTranslationService();
    container = ProviderContainer(
      overrides: [
        conceptBrowserRepositoryProvider.overrideWithValue(fake),
        okfTranslationServiceProvider.overrideWithValue(translation),
      ],
    );
    addTearDown(container.dispose);
  });

  ConceptBrowserController controller() =>
      container.read(conceptBrowserControllerProvider.notifier);

  ConceptBrowserState state() =>
      container.read(conceptBrowserControllerProvider);

  group('controller translation — tree pages (#2595)', () {
    test(
      'a non-en locale translates tree titles in place; en never calls the translator',
      () async {
        translation.locale = 'fr';
        translation.needs = true;
        translation.titleByLocale['fr:Title c1'] = 'FR:Titre c1';
        translation.titleByLocale['fr:Title c2'] = 'FR:Titre c2';
        fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
        await controller().open('repo-a');
        expect(translation.titleBatches, [
          ['Title c1', 'Title c2'],
        ]);
        expect(state().rows.map((r) => r.title).toList(), [
          'FR:Titre c1',
          'FR:Titre c2',
        ]);
        expect(state().translationFailed, isFalse);

        // en: the gate stops every translate call; rows stay as served.
        translation.locale = 'en';
        translation.needs = false;
        final calls = translation.titleCalls;
        fake.pagesByRepo['repo-b'] = page(1, [row('c9')]);
        await controller().open('repo-b');
        expect(translation.titleCalls, calls);
        expect(state().rows.single.title, 'Title c9');
      },
    );

    test(
      'a per-item title failure keeps the original and arms the flag; a fresh open resets it',
      () async {
        translation.locale = 'fr';
        translation.needs = true;
        translation.failAllTitles = true;
        fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
        await controller().open('repo-a');
        expect(state().rows.single.title, 'Title c1');
        expect(state().translationFailed, isTrue);

        // A fresh open resets the flag (a new session, not a stale warning).
        translation.failAllTitles = false;
        translation.titleByLocale['fr:Title c1'] = 'FR:Titre c1';
        await controller().open('repo-a');
        expect(state().translationFailed, isFalse);
      },
    );

    test(
      'the flag never un-arms mid-session: a later clean page keeps an earlier failure armed',
      () async {
        translation.locale = 'fr';
        translation.needs = true;
        translation.failAllTitles = true;
        fake.pagesByRepo['repo-a'] = page(3, [row('c1'), row('c2')]);
        await controller().open('repo-a');
        expect(state().translationFailed, isTrue);
        // The clean Show-more page must not un-arm the first page's failure.
        translation.failAllTitles = false;
        translation.titleByLocale['fr:Title c3'] = 'FR:Titre c3';
        // The fake reads the map at call time: swap the page so Show-more
        // fetches a NEW row (the dedupe would otherwise skip translation).
        fake.pagesByRepo['repo-a'] = page(3, [row('c3')]);
        await controller().extend();
        expect(state().translationFailed, isTrue);
      },
    );
  });

  group('controller translation — concept cards (#2595)', () {
    test(
      'a visit translates the title and the body in place; back/forward keep them',
      () async {
        translation.locale = 'fr';
        translation.needs = true;
        translation.titleByLocale['fr:Title c1'] = 'FR:Titre c1';
        translation.bodyByLocale['fr:c1'] = 'FR:Corps de c1';
        translation.titleByLocale['fr:Title c2'] = 'FR:Titre c2';
        translation.bodyByLocale['fr:c2'] = 'FR:Corps de c2';
        fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
        fake.cardsByRepo['repo-a'] = {
          'c1': card('repo-a', 'c1'),
          'c2': card('repo-a', 'c2'),
        };
        await controller().open('repo-a');
        await controller().select('c1');
        expect(translation.bodyCalls, ['c1']);
        expect(state().selected!.title, 'FR:Titre c1');
        expect(state().selected!.body, 'FR:Corps de c1');
        expect(state().translationFailed, isFalse);
        await controller().select('c2');
        expect(state().selected!.title, 'FR:Titre c2');
        // The history caches the TRANSLATED cards — going back never
        // renders an English flash of a translated concept.
        controller().goBack();
        expect(state().selected!.title, 'FR:Titre c1');
        expect(state().selected!.body, 'FR:Corps de c1');
      },
    );

    test(
      'a body translation failure keeps the English body and arms the flag',
      () async {
        translation.locale = 'fr';
        translation.needs = true;
        translation.failAllBodies = true;
        fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
        fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1')};
        await controller().open('repo-a');
        await controller().select('c1');
        expect(state().selected!.body, 'Body of c1');
        expect(state().translationFailed, isTrue);
      },
    );
  });

  group('controller translation — locale switch (#2595)', () {
    test(
      'a locale change while a repository is open re-opens it fresh in the new locale',
      () async {
        translation.locale = 'en';
        translation.needs = false;
        fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
        await controller().open('repo-a');
        final calls = fake.treeCalls;
        // The controller listens to the app i18n singleton (the same source
        // tr() resolves against); a switch while a repository is open is a
        // new reading session in the new locale.
        await I18nService().changeLanguage('fr');
        await Future<void>.delayed(Duration.zero);
        expect(fake.treeCalls, greaterThan(calls));
        expect(state().repoId, 'repo-a');
        // The fresh session lost the old one's flag (a reset, not a patch).
        expect(state().translationFailed, isFalse);
      },
    );
  });

  // ── the review round (!1440): the translation await widened the select
  // race and the locale re-open can carry a 401 — both pinned here. ──────────
  group('controller translation — review round pins (!1440)', () {
    test(
      'a back-to-list during a slow select stands — the landing card does not pop the pane back',
      () async {
        translation.locale = 'fr';
        translation.needs = true;
        translation.titleByLocale['fr:Title c1'] = 'FR:Titre c1';
        translation.bodyByLocale['fr:c1'] = 'FR:Corps de c1';
        fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
        fake.cardsByRepo['repo-a'] = {'c1': card('repo-a', 'c1')};
        await controller().open('repo-a');
        // Hold the card fetch open so the select is mid-flight.
        final held = fake.holdCard('c1');
        final selecting = controller().select('c1');
        await Future<void>.delayed(Duration.zero);
        controller().backToList();
        expect(state().selected, isNull);
        // The card lands AFTER the dismissal: the dismissal stands.
        held.complete(card('repo-a', 'c1'));
        await selecting;
        expect(state().selected, isNull);
        expect(state().selectedLoading, isFalse);
      },
    );

    test(
      'a step to another concept during a slow select stands — the stale card is dropped',
      () async {
        translation.locale = 'fr';
        translation.needs = true;
        translation.bodyByLocale['fr:c2'] = 'FR:Corps de c2';
        fake.pagesByRepo['repo-a'] = page(2, [row('c1'), row('c2')]);
        fake.cardsByRepo['repo-a'] = {
          'c1': card('repo-a', 'c1'),
          'c2': card('repo-a', 'c2'),
        };
        await controller().open('repo-a');
        final held = fake.holdCard('c1');
        final selecting = controller().select('c1');
        await Future<void>.delayed(Duration.zero);
        // A COMPLETE selection of another concept supersedes the flight.
        await controller().select('c2');
        held.complete(card('repo-a', 'c1'));
        await selecting;
        expect(state().selected!.conceptId, 'c2');
        expect(state().selected!.body, 'FR:Corps de c2');
      },
    );

    test(
      'a locale switch re-open carrying a 401 never becomes an unhandled zone error',
      () async {
        translation.locale = 'en';
        translation.needs = false;
        fake.pagesByRepo['repo-a'] = page(1, [row('c1')]);
        await controller().open('repo-a');
        final calls = fake.treeCalls;
        fake.treeThrows['repo-a'] = ApiException(401, 'session expired');
        await I18nService().changeLanguage('fr');
        await Future<void>.delayed(Duration.zero);
        await Future<void>.delayed(Duration.zero);
        // The re-open ran, hit the expired session, and swallowed it.
        expect(fake.treeCalls, greaterThan(calls));
        expect(state().repoId, 'repo-a');
      },
    );
  });
}

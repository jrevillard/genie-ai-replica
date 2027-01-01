import 'dart:ui' show Color;

import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/quick_help_scope.dart';

void main() {
  final enTree = <dynamic>[
    {
      'catKey': '2',
      'name': 'État civil',
      'nameEN': 'Civil Registry',
      'children': [
        {'name': 'Naissances', 'nameEN': 'Births'},
      ],
    },
  ];
  final resolver = QuickHelpScopeResolver(enTree);

  group('QuickHelpScopeResolver.stateFor', () {
    test(
      'a declared label the hierarchy no longer carries marks the button broken',
      () {
        final button = {
          'id': 'civil',
          'serviceLabels': ['Registration', 'Births'],
          'category': '2',
        };

        final state = resolver.stateFor(button);

        expect(state['broken'], isTrue);
        expect(state['missingLabels'], ['Registration']);
      },
    );

    test(
      'a category the hierarchy no longer carries marks the button broken',
      () {
        final button = {
          'id': 'tax',
          'serviceLabels': ['Births'],
          'category': '404',
        };

        final state = resolver.stateFor(button);

        expect(state['broken'], isTrue);
        expect(state['categoryMissing'], isTrue);
      },
    );

    test('a button whose labels and category both exist is not broken', () {
      final button = {
        'id': 'civil',
        'serviceLabels': ['Births'],
        'category': '2',
      };

      expect(resolver.stateFor(button)['broken'], isFalse);
    });

    test(
      'a numeric catKey indexes in the form the config reference resolves',
      () {
        // Both sides of the lookup must speak ONE form: the config's
        // numeric category reference carries the web's serialization
        // ('5'), so a hierarchy catKey that decoded as an integral
        // double must index as '5' too — the Dart form ('5.0') would
        // miss it and only the mobile would render the card broken.
        final floatTree = <dynamic>[
          {
            'catKey': 5.0,
            'name': 'Cinco',
            'nameEN': 'Five',
            'children': <dynamic>[],
          },
        ];
        final floatResolver = QuickHelpScopeResolver(floatTree);
        final button = {'id': 'x', 'category': 5.0};

        expect(floatResolver.stateFor(button)['broken'], isFalse);
        expect(floatResolver.categoryLabelEn(button), 'Five');
      },
    );

    test('an empty hierarchy says every scoped category is missing', () {
      // A hierarchy that LOADED and carries nothing is not a hierarchy
      // that knows nothing: every category a button names is absent
      // from it, and the button cannot keep the scope it promised.
      final button = {
        'id': 'civil',
        'serviceLabels': ['Registration'],
        'category': '404',
      };

      final empty = QuickHelpScopeResolver(<dynamic>[]);

      expect(empty.stateFor(button)['broken'], isTrue);
      expect(empty.stateFor(button)['categoryMissing'], isTrue);
    });

    test(
      'a category the hierarchy carries without an EN translation is missing',
      () {
        // The wire speaks EN: a category the hierarchy carries only in
        // the localized spelling has no filterable label at all, so the
        // scope it names cannot be put on the wire.
        final tree = <dynamic>[
          {'catKey': '2', 'name': 'X', 'nameEN': null, 'children': <dynamic>[]},
        ];
        final resolver = QuickHelpScopeResolver(tree);

        final state = resolver.stateFor({'id': 'civil', 'category': '2'});

        expect(state['broken'], isTrue);
        expect(state['categoryMissing'], isTrue);
      },
    );

    test('a hierarchy that has not loaded says nothing about any button', () {
      expect(QuickHelpScopeResolver.pending['broken'], isFalse);
      expect(QuickHelpScopeResolver.pending['unavailable'], isFalse);
    });

    test('the general placeholder names no category of the hierarchy', () {
      final button = {
        'id': 'just-chat',
        'serviceLabels': <dynamic>[],
        'category': 'general',
      };

      final state = resolver.stateFor(button);

      expect(state['broken'], isFalse);
      expect(state['categoryMissing'], isFalse);
    });
  });

  group('quickHelpScopeIsNameable', () {
    test('a button that declares no category needs no tree', () {
      expect(
        quickHelpScopeIsNameable(<String, dynamic>{'category': null}, null),
        isTrue,
      );
      expect(
        quickHelpScopeIsNameable(<String, dynamic>{
          'category': 'general',
        }, null),
        isTrue,
      );
    });

    test('a scoped button needs the tree to name its category', () {
      final button = <String, dynamic>{'category': '2'};
      // A tree that did not load cannot name the scope — and a query without
      // it would answer from the whole corpus. No label, no query.
      expect(quickHelpScopeIsNameable(button, null), isFalse);
      expect(quickHelpScopeIsNameable(button, resolver), isTrue);
    });

    test(
      'a scoped button whose entity carries no EN label is not nameable',
      () {
        final tree = <dynamic>[
          {'catKey': '2', 'name': 'X', 'nameEN': null, 'children': <dynamic>[]},
        ];
        expect(
          quickHelpScopeIsNameable(<String, dynamic>{
            'category': '2',
          }, QuickHelpScopeResolver(tree)),
          isFalse,
        );
      },
    );
  });

  group('QuickHelpScopeResolver.categoryLabelEn', () {
    test('resolves the ENGLISH label of the declared category', () {
      expect(resolver.categoryLabelEn({'category': '2'}), 'Civil Registry');
    });

    test('null for a button that declares no category', () {
      expect(resolver.categoryLabelEn({'category': null}), isNull);
    });

    test('null for a category the hierarchy no longer carries', () {
      expect(resolver.categoryLabelEn({'category': '404'}), isNull);
    });

    test('null for an entity that carries no EN translation', () {
      final tree = <dynamic>[
        {'catKey': '2', 'name': 'X', 'nameEN': null, 'children': <dynamic>[]},
      ];
      expect(
        QuickHelpScopeResolver(tree).categoryLabelEn({'category': '2'}),
        isNull,
      );
    });
  });

  // The category a CONFIGURATION names.
  //
  // The configuration writes the category's ENGLISH NAME — the label the
  // hierarchy publishes and the corpus filters on. The database key stays
  // accepted: a configuration written before the change still names a
  // category, and a deployment's configuration is edited on its own.
  // The resolution is asserted at the boundaries that consume it — the
  // grid's verdict (stateFor), the names the user reads, and the id the
  // conversation's edge speaks (categoryIdFor) — never at the internal
  // accessor those boundaries share.
  group('QuickHelpScopeResolver.categoryReference', () {
    test('a category named by its ENGLISH name resolves', () {
      final button = {
        'id': 'civil',
        'serviceLabels': ['Births'],
        'category': 'Civil Registry',
      };

      expect(resolver.stateFor(button)['broken'], isFalse);
      expect(resolver.categoryLabelEn(button), 'Civil Registry');
    });

    test('a category named by its database key still resolves', () {
      final button = {
        'id': 'civil',
        'serviceLabels': ['Births'],
        'category': '2',
      };

      expect(resolver.stateFor(button)['broken'], isFalse);
      expect(resolver.categoryLabelEn(button), 'Civil Registry');
    });

    test('a name the hierarchy does not carry names no category', () {
      final state = resolver.stateFor({'id': 'civil', 'category': 'Taxes'});

      expect(state['broken'], isTrue);
      expect(state['categoryMissing'], isTrue);
      expect(resolver.categoryLabelEn({'category': 'Taxes'}), isNull);
    });

    test('the localized name of a category named by its ENGLISH name', () {
      expect(resolver.categoryDisplayName('Civil Registry'), 'État civil');
    });

    test('the category id a reference speaks is the hierarchy key', () {
      expect(resolver.categoryIdFor('Civil Registry'), '2');
      expect(resolver.categoryIdFor('2'), '2');
    });

    test(
      'a hierarchy key that equals another category NAME resolves the keyed category',
      () {
        // A re-created hierarchy can mint a key that equals another
        // category's name. The key-typed consumers — the conversation's
        // edge, the legacy tags — must keep resolving to the KEYED
        // category: the name interpretation would restore the wrong scope.
        final tree = <dynamic>[
          {
            'catKey': '2024',
            'name': 'The Year Area',
            'nameEN': 'The Year Area',
            'children': <dynamic>[],
          },
          {
            'catKey': '7',
            'name': '2024',
            'nameEN': '2024',
            'children': <dynamic>[],
          },
        ];
        final resolver = QuickHelpScopeResolver(tree);

        expect(resolver.categoryDisplayName('2024'), 'The Year Area');
        expect(resolver.categoryLabelEn({'category': '2024'}), 'The Year Area');
      },
    );

    test('the no-scope placeholder is never reinterpreted', () {
      // 'general' declares NO scope in every rule of the file. A hierarchy
      // category literally named "general" must not hijack a category-less
      // selection into a real scope.
      final tree = <dynamic>[
        {
          'catKey': '2',
          'name': 'Civil Registry',
          'nameEN': 'Civil Registry',
          'children': <dynamic>[],
        },
        {
          'catKey': '9',
          'name': 'General',
          'nameEN': 'general',
          'children': <dynamic>[],
        },
      ];
      final resolver = QuickHelpScopeResolver(tree);

      expect(resolver.categoryIdFor('general'), 'general');
      expect(resolver.categoryIdFor(''), '');
      expect(resolver.categoryIdFor(null), isNull);
    });

    test('the wire facts read the no-scope placeholders as unscoped', () {
      // The facts both send paths encode: the same placeholders the rest
      // of the file treats as no scope name no scope ON THE WIRE — an
      // id-less 'general' restore goes out single-message, not as a
      // label-less conversation query. An empty EN name is no name.
      for (final id in <String>['general', '']) {
        final facts = queryScopeFacts(categoryId: id, categoryNameEn: '');
        expect(facts.hasContext, isFalse, reason: "categoryId '$id'");
        expect(facts.categoryLabelEn, isNull);
        expect(facts.serviceLabels, isEmpty);
      }
      final facts = queryScopeFacts(
        categoryId: '2',
        categoryNameEn: 'Civil Registry',
      );
      expect(facts.hasContext, isTrue);
      expect(facts.categoryLabelEn, 'Civil Registry');
    });

    test('a reference the hierarchy cannot name keeps its own spelling', () {
      // The scope is broken — a broken scope sends nothing — but what the
      // configuration wrote is still what the conversation carries.
      expect(resolver.categoryIdFor('Taxes'), 'Taxes');
    });
  });

  // The scope of a saved conversation: what the conversation was asked in,
  // resolved against the live hierarchy and the Quick Help buttons.
  group('ConversationScopeResolver.resolve', () {
    final convTree = <dynamic>[
      {
        'catKey': '2',
        'name': 'Estado civil',
        'nameEN': 'Civil Registry',
        'children': [
          {'name': 'Nacimientos', 'nameEN': 'Births'},
        ],
      },
    ];
    final convButtons = <Map<String, dynamic>>[
      {
        'id': 'civil',
        'category': '2',
        'serviceLabels': ['Births'],
      },
    ];

    ConversationScopeResolver convResolver([
      List<Map<String, dynamic>>? buttons,
    ]) => ConversationScopeResolver(
      hierarchy: QuickHelpScopeResolver(convTree),
      quickHelpButtons: buttons ?? convButtons,
    );

    test('a Quick Help tag restores the scope of that button', () {
      final scope = convResolver().resolve(tags: ['civil'], categoryKey: '2');

      expect(scope.quickHelpButtonId, 'civil');
      expect(scope.categoryId, '2');
      expect(scope.categoryNameEn, 'Civil Registry');
      expect(scope.categoryName, 'Estado civil');
      expect(scope.serviceLabelsEn, ['Births']);
    });

    test(
      'an id-less button conversation travels as its title tag, and the restore refuses it',
      () {
        // The press of an id-less scoped card writes its TITLE as the tag
        // (the web's identity rule, #1194) — but the restore resolves
        // BUTTONS by id only, on both platforms (the web's own lookup is
        // `candidate.id === tag`). A title tag is therefore not a Quick
        // Help scope on restore: it is a tag the live hierarchy cannot
        // name, the count remembers it, and the send guard refuses the
        // follow-up — a VISIBLE refusal. (An identity-keyed index here
        // would reinstate the scope instead — the silent widening a
        // scope-less restore gives, diverging from the web.)
        final idless = [
          {
            'resolvedTitle': 'Civil registry help',
            'category': '2',
            'serviceLabels': ['Births'],
          },
        ];
        final scope = convResolver(
          idless,
        ).resolve(tags: ['Civil registry help'], categoryKey: '2');

        expect(scope.quickHelpButtonId, isNull);
        expect(scope.sidebarTagCount, 1);
        expect(scope.sidebarLabelsEn, isEmpty);
        expect(scope.serviceLabelsEn, isEmpty);
      },
    );

    test('a raw-falsy category does not set the restored category', () {
      // The restored-category walk gates on the RAW value's truthiness
      // (quickHelpDeclaresCategory, the web's `if (button.category)`):
      // a numeric 0 declares no category, so the conversation's own
      // edge stays the effective category — the same reading the
      // outage verdict applies through the one shared predicate.
      final falsyCategory = [
        {'id': 'civil', 'categoryRaw': 0, 'category': '0'},
      ];
      final scope = convResolver(
        falsyCategory,
      ).resolve(tags: ['civil'], categoryKey: '2');

      expect(scope.categoryId, '2');
      expect(scope.categoryNameEn, 'Civil Registry');
    });

    test(
      'a map with no raw record reads its category raw, not stringified',
      () {
        // The parse always keeps the raw value beside its string form, but
        // a map built by hand (a fixture, a programmatic card) carries only
        // 'category'. That value is the RAW one, and the web reads it raw:
        // a numeric 0 is falsy, so the card declares NO category and the
        // conversation's own edge stays the effective category. Stringifying
        // it first would read the truthy '0' and declare a category the
        // hierarchy cannot name.
        final rawOnly = [
          {'id': 'civil', 'category': 0},
        ];
        final scope = convResolver(
          rawOnly,
        ).resolve(tags: ['civil'], categoryKey: '2');

        expect(scope.categoryId, '2');
        expect(scope.categoryNameEn, 'Civil Registry');
      },
    );

    test('a legacy falsy-id tag restores as a sidebar tag, like the web', () {
      // The web's restore lookup (`candidate.id === tag`) cannot match a
      // raw 0 against the string '0', so a tag '0' falls to the SIDEBAR
      // branch there. The restore index must skip falsy raw ids for the
      // same verdict — an index that kept '0' would reinstate a Quick
      // Help scope the web refuses.
      final falsy = [
        {
          'id': 0,
          'resolvedTitle': 'Civil registry help',
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(falsy).resolve(tags: ['0'], categoryKey: '2');

      expect(scope.quickHelpButtonId, isNull);
      expect(scope.sidebarTagCount, 1);
      expect(scope.serviceLabelsEn, isEmpty);
    });

    test('the legacy false and float tags refuse like the 0 tag does', () {
      // The changelog's upgrade promise names all three legacy tag
      // shapes a previous build could save: '0', 'false' (the bool id)
      // and '5.0' (the id written as a JSON float, keyed '5' now). Each
      // must fall to the sidebar branch, or a dropped guard resurrects
      // a restore the web refuses — with every test green but this one.
      final falseId = [
        {
          'id': false,
          'resolvedTitle': 'Civil registry help',
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final falseScope = convResolver(
        falseId,
      ).resolve(tags: ['false'], categoryKey: '2');
      expect(falseScope.quickHelpButtonId, isNull);
      expect(falseScope.sidebarTagCount, 1);

      final floatId = [
        {
          'id': 5.0,
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final floatScope = convResolver(
        floatId,
      ).resolve(tags: ['5.0'], categoryKey: '2');
      expect(floatScope.quickHelpButtonId, isNull);
      expect(floatScope.sidebarTagCount, 1);
      expect(floatScope.serviceLabelsEn, isEmpty);
    });

    test('a NUMBER tag carries the JS form at the lookup', () {
      // The saved tags array can carry the NUMBERS themselves (a
      // hand-edited row: the web saves `5` where a hand edit writes
      // `[5.0]`), and Dart's own toString of the decoded double appends
      // '.0' where the index keys the JS serialization. The tag side of
      // the lookup speaks the index's form, so the number resolves —
      // a raw toString would miss the index and refuse the follow-up.
      final buttons = [
        {
          'id': 5.0,
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(buttons).resolve(tags: const [5.0]);
      expect(scope.quickHelpButtonId, '5');
      expect(scope.serviceLabelsEn, ['Births']);

      // Above the int64 range the decoded double is what both platforms
      // hold for a JSON float; its JS form is the plain digits.
      final huge = [
        {
          'id': 1e19,
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final hugeScope = convResolver(huge).resolve(tags: const [1e19]);
      expect(hugeScope.quickHelpButtonId, '10000000000000000000');
      expect(hugeScope.serviceLabelsEn, ['Births']);
    });

    test('a legacy category tag beside a button tag sets the category', () {
      // The web's restore walks the tags in order and the LAST
      // category-carrying tag wins. A legacy 'category.<id>' tag beside
      // a button that declares NONE is then the carrier of the saved
      // category — the old first-match return dropped it and answered
      // from the conversation's edge (or nothing) instead.
      final buttons = [
        {
          'id': 'civil',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(
        buttons,
      ).resolve(tags: const ['civil', 'category.2'], categoryKey: '9');
      expect(scope.quickHelpButtonId, 'civil');
      expect(scope.categoryId, '2');
      expect(scope.categoryNameEn, 'Civil Registry');
    });

    test('a side button declares its category over the edge', () {
      // The reserved just-chat branch unions the other buttons' labels
      // AND reads their declared categories the way the web's per-tag
      // forEach does: a button chip sets currentCategoryId there. The
      // conversation's own edge ('9') is the fallback no tag overwrote.
      final buttons = [
        {
          'id': 'civil',
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(
        buttons,
      ).resolve(tags: const ['just-chat', 'civil'], categoryKey: '9');
      expect(scope.quickHelpButtonId, 'just-chat');
      expect(scope.serviceLabelsEn, ['Births']);
      expect(scope.categoryId, '2');
    });

    test('the last category-carrying tag wins, in saved order', () {
      // The web processes tags in ORDER with last-wins: a later legacy
      // tag overwrites an earlier button's category. The walk reads the
      // same order, so the same saved row names the same category on
      // both platforms.
      final buttons = [
        {
          'id': 'civil',
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(
        buttons,
      ).resolve(tags: const ['civil', 'category.Taxes']);
      expect(scope.categoryId, 'Taxes');

      final reversed = convResolver(
        buttons,
      ).resolve(tags: const ['category.Taxes', 'civil']);
      expect(reversed.categoryId, '2');
    });

    test('a falsy raw category declares none, as on the web', () {
      // The web's restore gates a button's category on its RAW
      // JavaScript truthiness (`if (button.category)`): a hand-edited
      // config declaring `category: 0` contributes no category there.
      // The parse stringifies the reference ('0'), which would read as
      // a declaration — the walk gates on the raw value the parse kept.
      final parsed = parseQuickHelpButton({
        'id': 'zero-cat',
        'category': 0,
        'serviceLabels': ['Births'],
      }, 'en');
      final scope = convResolver([
        parsed,
      ]).resolve(tags: const ['zero-cat'], categoryKey: '2');
      expect(scope.quickHelpButtonId, 'zero-cat');
      expect(scope.categoryId, '2');
    });

    test('a general placeholder and the reserved tag set no category', () {
      // 'category.general' declares NO scope (the placeholder a
      // category-less selection is stored under), and the reserved
      // just-chat tag binds to no button — neither overwrites the
      // conversation's own edge.
      final scope = convResolver().resolve(
        tags: const ['just-chat', 'category.general'],
        categoryKey: '2',
      );
      expect(scope.categoryId, '2');
    });

    test('a web-saved just-chat tag answers unfiltered without the entry', () {
      // The web's restore carries exactly ONE reserved id: 'just-chat'.
      // The scope it names (NONE, unfiltered by design) does not depend
      // on the configuration, so the tag restores even when the
      // deployment dropped the entry — never the dead-tag refusal the
      // sidebar branch would produce for it.
      final scope = convResolver(
        const [],
      ).resolve(tags: ['just-chat'], categoryKey: '2');

      expect(scope.quickHelpButtonId, 'just-chat');
      expect(scope.serviceLabelsEn, isEmpty);
      expect(scope.sidebarTagCount, 0);
      expect(scope.sidebarLabelsEn, isEmpty);
      expect(scope.droppedTags, isEmpty);
      expect(scope.quickHelpScopeState, isNull);
      // The conversation's own edge stands (the web's reserved branch
      // leaves the saved category in place).
      expect(scope.categoryId, '2');
      // And the scope goes on the wire: the send must not refuse it.
      expect(
        scopeCanGoOnTheWire(
          categoryId: scope.categoryId,
          categoryNameEn: scope.categoryNameEn,
          serviceLabels: scope.serviceLabelsEn,
          sidebarServiceLabels: scope.sidebarLabelsEn,
          sidebarServiceCount: scope.sidebarTagCount,
          quickHelpScopeBroken: quickHelpScopeBroken(
            scope.quickHelpScopeState ?? const <String, dynamic>{},
          ),
        ),
        isTrue,
      );
    });

    test('a just-chat tag ignores a config entry that declares one', () {
      // The web restores the reserved chip from the id ALONE — even when
      // the configuration still carries the entry. A deployment that
      // gave its just-chat entry labels would otherwise narrow a scope
      // both platforms name unfiltered by design.
      final justChatEntry = [
        {
          'id': 'just-chat',
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(justChatEntry).resolve(tags: ['just-chat']);

      expect(scope.quickHelpButtonId, 'just-chat');
      expect(scope.serviceLabelsEn, isEmpty);
      expect(scope.categoryId, isNull);
      expect(scope.quickHelpScopeState, isNull);
    });

    test('a just-chat tag beside a sidebar label restores both', () {
      // The web writes one tag per context item: a just-chat conversation
      // can carry sidebar labels beside the reserved tag, and the restore
      // replays both — the labels narrow, the reserved tag adds nothing.
      final scope = convResolver(
        const [],
      ).resolve(tags: ['just-chat', 'Births'], categoryKey: '2');

      expect(scope.quickHelpButtonId, 'just-chat');
      expect(scope.serviceLabelsEn, isEmpty);
      expect(scope.sidebarLabelsEn, ['Births']);
      expect(scope.sidebarTagCount, 1);
      expect(scope.droppedTags, isEmpty);
    });

    test('a just-chat tag beside a button tag consumes it silently', () {
      // The web restores EVERY tag as its own chip: a conversation
      // carrying a button tag AND the reserved one answers with the
      // button's scope — the reserved tag contributes no refusal. The
      // reserved copy must not read as an unknown sidebar tag (a count
      // without a label refuses the send).
      final scope = convResolver().resolve(
        tags: const ['civil', 'just-chat'],
        categoryKey: '2',
      );

      expect(scope.quickHelpButtonId, 'civil');
      expect(scope.serviceLabelsEn, ['Births']);
      expect(scope.sidebarTagCount, 0);
      expect(scope.droppedTags, isEmpty);
    });

    test('a declared just-chat entry stays out of a mixed tag list', () {
      // The reserved tag binds to NO button — not even when the config
      // still declares an entry with that id. Its declared labels must
      // not join the union a button tag's restore replays.
      final declaringEntry = [
        {
          'id': 'civil',
          'category': '2',
          'serviceLabels': ['Births'],
        },
        {
          'id': 'just-chat',
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(
        declaringEntry,
      ).resolve(tags: const ['civil', 'just-chat'], categoryKey: '2');

      expect(scope.quickHelpButtonId, 'civil');
      expect(scope.serviceLabelsEn, ['Births']);
      expect(scope.quickHelpScopeState, isNotNull);
    });

    test('a legacy category tag beside just-chat carries the scope', () {
      // The web's forEach keeps processing after the reserved chip: a
      // legacy 'category.<id>' tag in the same list sets the saved
      // category as the scope. The reserved branch binds to no button,
      // so the legacy tag is the only carrier of that category — letting
      // the partition swallow it would answer unfiltered a conversation
      // saved with a scope (a silent widening).
      final scope = convResolver(
        const [],
      ).resolve(tags: const ['just-chat', 'category.2']);

      expect(scope.quickHelpButtonId, 'just-chat');
      expect(scope.categoryId, '2');
      expect(scope.categoryNameEn, 'Civil Registry');
      expect(scope.serviceLabelsEn, isEmpty);
      expect(scope.sidebarTagCount, 0);
      expect(scope.droppedTags, isEmpty);
    });

    test('a web-saved numeric id tag restores the scope', () {
      // The web saves the RAW JSON id (tags: [5]); the mobile's tag list
      // is string-typed and the index keys the stringified id — the
      // scope restores here even though the web's own strict `===`
      // cannot match the mobile's string tag back (the one-way break of
      // the same root cause, tracked separately).
      final numeric = [
        {
          'id': 5,
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(numeric).resolve(tags: [5], categoryKey: '2');

      expect(scope.quickHelpButtonId, '5');
      expect(scope.serviceLabelsEn, ['Births']);
    });

    test('a web-saved tag restores against a FLOAT-id card', () {
      // The config wrote 5.0; the web's JSON tag is 5, the mobile's
      // decode produces the double 5.0. The index key must be the JS
      // serialization ('5'), not Dart's ('5.0'), or the same saved
      // conversation restores on the web and refuses here.
      final floatId = [
        {
          'id': 5.0,
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = convResolver(floatId).resolve(tags: [5], categoryKey: '2');

      expect(scope.quickHelpButtonId, '5');
      expect(scope.serviceLabelsEn, ['Births']);
    });

    test('a bool-id card and a string-0 card restore at the boundary too', () {
      // The restore boundary pins, beside the identity unit tests: a
      // bool id indexes and restores as 'true' (dropping bool from the
      // scalar set would silently title-identity the card), and a
      // STRING '0' id stays a real id (configTruthy must not leak it
      // into the falsy set).
      final boolId = [
        {
          'id': true,
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final boolScope = convResolver(
        boolId,
      ).resolve(tags: ['true'], categoryKey: '2');
      expect(boolScope.quickHelpButtonId, 'true');
      expect(boolScope.serviceLabelsEn, ['Births']);

      final stringZero = [
        {
          'id': '0',
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final zeroScope = convResolver(
        stringZero,
      ).resolve(tags: ['0'], categoryKey: '2');
      expect(zeroScope.quickHelpButtonId, '0');
      expect(zeroScope.serviceLabelsEn, ['Births']);
    });

    test(
      'a web-saved title tag (a falsy-id card) restores as a sidebar tag',
      () {
        // The web saves the TITLE for a falsy-id card (serviceKey:
        // `button.id || title`). Neither platform's restore matches a
        // title to a button: the tag falls to the sidebar branch on both,
        // and the unnamed-tag count refuses the follow-up on both.
        final falsy = [
          {
            'id': 0,
            'resolvedTitle': 'Civil registry help',
            'category': '2',
            'serviceLabels': ['Births'],
          },
        ];
        final scope = convResolver(
          falsy,
        ).resolve(tags: ['Civil registry help'], categoryKey: '2');

        expect(scope.quickHelpButtonId, isNull);
        expect(scope.sidebarTagCount, 1);
      },
    );

    test('a button that names its category by ENGLISH resolves to the key', () {
      // The configuration names the category; the conversation's edge
      // speaks the hierarchy's own key — the one the backend writes as
      // `serviceCategories/<key>`.
      final scope = convResolver([
        {
          'id': 'civil',
          'category': 'Civil Registry',
          'serviceLabels': ['Births'],
        },
      ]).resolve(tags: ['civil']);

      expect(scope.categoryId, '2');
      expect(scope.categoryNameEn, 'Civil Registry');
      expect(scope.serviceLabelsEn, ['Births']);
    });

    test('a conversation carrying BOTH scopes restores both', () {
      // The web writes one tag per context item, and a sidebar selection
      // survives beside a Quick Help one: the conversation carries the
      // button id AND the sidebar's EN labels. Restoring the button's
      // scope alone would answer wider than the web does.
      final scope = convResolver().resolve(tags: ['civil', 'Births']);

      expect(scope.quickHelpButtonId, 'civil');
      expect(scope.serviceLabelsEn, ['Births']);
      expect(scope.sidebarLabelsEn, ['Births']);
    });

    test('a sidebar tag restores the ENGLISH labels and the category', () {
      final scope = convResolver().resolve(tags: ['Births'], categoryKey: '2');

      expect(scope.quickHelpButtonId, isNull);
      expect(scope.categoryId, '2');
      expect(scope.categoryNameEn, 'Civil Registry');
      expect(scope.serviceLabelsEn, ['Births']);
    });

    test('a scope the hierarchy can no longer name has no EN label', () {
      // The category left the hierarchy: the conversation carries the key,
      // but nothing can NAME it any more — the scope cannot go on the wire.
      final scope = convResolver().resolve(
        tags: ['Renamed'],
        categoryKey: '404',
      );

      expect(scope.categoryNameEn, isNull);
      expect(scope.categoryName, isNull);
      // A tag the live hierarchy does not carry is not a label: it would
      // filter on a label no chunk carries, and the follow-up would
      // abstain instead of telling the user the scope is gone.
      expect(scope.serviceLabelsEn, isEmpty);
    });

    test('a tag that names no button stays a sidebar scope', () {
      // 'Births' is a service of the hierarchy: it survives the filter.
      final scope = convResolver().resolve(tags: ['Births'], categoryKey: '2');

      expect(scope.quickHelpButtonId, isNull);
      expect(scope.categoryNameEn, 'Civil Registry');
      expect(scope.serviceLabelsEn, ['Births']);
      // A sidebar scope's filter labels are its sidebar labels: the
      // chatbot reads this field directly, no fallback re-derivation.
      expect(scope.sidebarLabelsEn, ['Births']);
    });

    test(
      'two buttons sharing an id resolve to the FIRST one, like the web',
      () {
        // A configuration error: two cards with the same id. The web keeps
        // the FIRST (the grid's verdict map, and the restore's lookup, are
        // both first-wins), so the mobile must too — otherwise the same
        // saved conversation restores a DIFFERENT scope on the two
        // platforms, which is the drift this work exists to remove.
        final duplicated = <Map<String, dynamic>>[
          {
            'id': 'civil',
            'category': '2',
            'serviceLabels': ['Births'],
          },
          {
            'id': 'civil',
            'category': '2',
            'serviceLabels': ['No Such Service'],
          },
        ];

        final scope = convResolver(
          duplicated,
        ).resolve(tags: ['civil'], categoryKey: '2');

        // The FIRST button's scope: its label survives, the second one's
        // label is not sent.
        expect(scope.serviceLabelsEn, ['Births']);
        expect(scope.quickHelpScopeState!['missingLabels'], isEmpty);
        expect(scope.quickHelpScopeState!['broken'], isFalse);
      },
    );

    test(
      'a PRE-nameEN tree (deploy window) still names scopes through name',
      () {
        // The mobile fetches the tree with locale 'en': there, `name` IS
        // the English translation. A backend one version behind (no
        // nameEN in the response) left every scoped card reading broken
        // for the whole deploy window — the dataprep keeps exactly this
        // fallback for the same window.
        final preNameEnTree = <dynamic>[
          {
            'catKey': '2',
            'name': 'Civil Registry',
            'children': [
              {'name': 'Births'},
            ],
          },
        ];
        final resolver = QuickHelpScopeResolver(preNameEnTree);

        expect(resolver.knowsLabel('Births'), isTrue);
        expect(resolver.categoryEnLabel('2'), 'Civil Registry');
        expect(
          resolver.stateFor({
            'id': 'civil',
            'category': '2',
            'serviceLabels': const <dynamic>['Births'],
          })['broken'],
          isFalse,
        );
      },
    );

    test(
      'two categories sharing a key: the FIRST claims it even with an empty nameEN',
      () {
        // The EN-label index is FIRST-wins, full stop: a first entry
        // whose nameEN is present-but-empty (a real missing translation)
        // claims the key and leaves it unnameable — a later duplicate
        // with a real nameEN does not take the key back. The display-name
        // index shares the walk and the rule.
        final duplicated = <dynamic>[
          {'catKey': '2', 'nameEN': ''},
          {'catKey': '2', 'nameEN': 'Second'},
        ];
        final resolver = QuickHelpScopeResolver(duplicated);

        expect(resolver.categoryEnLabel('2'), isNull);
      },
    );

    test(
      'the display index: a later duplicate claims the key the empty first skipped',
      () {
        // The display indexes SKIP an entry with no display name, so a
        // later duplicate CAN claim the key the first one left — the
        // mirror image of the EN-label index's first-claim rule above.
        // The wire stays positional; the display shows whatever name the
        // tree can produce for the key.
        final duplicated = <dynamic>[
          {'catKey': '2', 'name': ''},
          {'catKey': '2', 'name': 'Segundo'},
        ];
        final resolver = QuickHelpScopeResolver(duplicated);

        expect(resolver.categoryDisplayName('2'), 'Segundo');
      },
    );

    test('a LEGACY category.<id> tag restores the category, not a refusal', () {
      // Conversations saved before the redesign carry 'category.<id>' —
      // the old restore's spelling for a category-only scope. The web
      // restores it as the category; the mobile resolver counted it as
      // an unknown sidebar tag (count 1, labels 0) and refused EVERY
      // follow-up on a conversation the web answers.
      final scope = convResolver().resolve(tags: ['category.2']);

      expect(scope.categoryId, '2');
      expect(scope.categoryNameEn, 'Civil Registry');
      expect(scope.serviceLabelsEn, isEmpty);
      // The legacy tag is not a sidebar tag: it names the CATEGORY, and
      // the count must not read it as a dropped label.
      expect(scope.sidebarTagCount, 0);
      expect(
        scopeCanGoOnTheWire(
          categoryId: scope.categoryId,
          categoryNameEn: scope.categoryNameEn,
          serviceLabels: scope.serviceLabelsEn,
          sidebarServiceLabels: scope.sidebarLabelsEn,
          sidebarServiceCount: scope.sidebarTagCount,
        ),
        isTrue,
      );
    });

    test('TWO button tags restore BOTH scopes, not a refusal', () {
      // The old web could save a conversation carrying two button ids.
      // The web restores both chips and sends the union of their labels;
      // the mobile returned on the FIRST and counted the second as an
      // unknown sidebar tag — a permanent refusal on data the web
      // answers.
      final convButtons7 = <Map<String, dynamic>>[
        {
          'id': 'btn-a',
          'category': '2',
          'serviceLabels': const <dynamic>['Births'],
        },
        {
          'id': 'btn-b',
          'category': '2',
          'serviceLabels': const <dynamic>['Marriages'],
        },
      ];
      final scope = ConversationScopeResolver(
        hierarchy: QuickHelpScopeResolver(convTree),
        quickHelpButtons: convButtons7,
      ).resolve(tags: ['btn-a', 'btn-b']);

      expect(scope.quickHelpButtonId, 'btn-a');
      // The union — the scope the web sends for the same conversation.
      expect(scope.serviceLabelsEn, ['Births', 'Marriages']);
      // The second button tag is CONSUMED, not counted as a dropped
      // sidebar tag.
      expect(scope.sidebarTagCount, 0);
      expect(
        scopeCanGoOnTheWire(
          categoryId: scope.categoryId,
          categoryNameEn: scope.categoryNameEn,
          serviceLabels: scope.serviceLabelsEn,
          sidebarServiceLabels: scope.sidebarLabelsEn,
          sidebarServiceCount: scope.sidebarTagCount,
        ),
        isTrue,
      );
    });

    test('a BROKEN second button refuses the two-button conversation', () {
      // The web checks every chip at send; the mobile carried the FIRST
      // button's state alone and sent the union including the dead
      // labels — a silent abstention.
      final convButtons8 = <Map<String, dynamic>>[
        {
          'id': 'btn-a',
          'category': '2',
          'serviceLabels': const <dynamic>['Births'],
        },
        {
          'id': 'btn-b',
          'category': '2',
          'serviceLabels': const <dynamic>['Renamed Away'],
        },
      ];
      final scope = ConversationScopeResolver(
        hierarchy: QuickHelpScopeResolver(convTree),
        quickHelpButtons: convButtons8,
      ).resolve(tags: ['btn-a', 'btn-b']);

      expect(scope.quickHelpScopeState!['broken'], isTrue);
      expect(scope.quickHelpScopeState!['missingLabels'], ['Renamed Away']);
      expect(
        scopeCanGoOnTheWire(
          categoryId: scope.categoryId,
          categoryNameEn: scope.categoryNameEn,
          serviceLabels: scope.serviceLabelsEn,
          sidebarServiceLabels: scope.sidebarLabelsEn,
          sidebarServiceCount: scope.sidebarTagCount,
          quickHelpScopeBroken: scope.quickHelpScopeState!['broken'] as bool,
        ),
        isFalse,
      );
    });

    test(
      'a button with NO category keeps the conversation own category edge',
      () {
        // A legacy pair: the conversation carries a category edge, the
        // button declares none. Dropping the edge sent the follow-up
        // UNscoped — a silent widening — while the web kept the edge.
        final convButtons6 = <Map<String, dynamic>>[
          {
            'id': 'no-cat',
            'category': null,
            'serviceLabels': const <dynamic>[],
          },
        ];
        final scope = ConversationScopeResolver(
          hierarchy: QuickHelpScopeResolver(convTree),
          quickHelpButtons: convButtons6,
        ).resolve(tags: ['no-cat'], categoryKey: '2');

        expect(scope.quickHelpButtonId, 'no-cat');
        expect(scope.categoryId, '2');
        expect(scope.categoryNameEn, 'Civil Registry');
        expect(
          scopeCanGoOnTheWire(
            categoryId: scope.categoryId,
            categoryNameEn: scope.categoryNameEn,
            serviceLabels: scope.serviceLabelsEn,
            sidebarServiceLabels: scope.sidebarLabelsEn,
            sidebarServiceCount: scope.sidebarTagCount,
          ),
          isTrue,
        );
      },
    );

    test(
      'a LEGACY category tag BESIDE a Quick Help tag does not refuse the send',
      () {
        // Old-web conversations can carry both: a button tag and the
        // category-only chip's legacy spelling. The legacy tag is not a
        // sidebar label — counting it refused every follow-up while the
        // web restored both chips and answered.
        final convButtons5 = <Map<String, dynamic>>[
          {
            'id': 'civil',
            'category': '2',
            'serviceLabels': const <dynamic>['Births'],
          },
        ];
        final scope = ConversationScopeResolver(
          hierarchy: QuickHelpScopeResolver(convTree),
          quickHelpButtons: convButtons5,
        ).resolve(tags: ['civil', 'category.2']);

        expect(scope.quickHelpButtonId, 'civil');
        expect(scope.serviceLabelsEn, ['Births']);
        // The legacy tag named the same category the button declares: it
        // is consumed, not counted as a dropped sidebar tag.
        expect(scope.sidebarTagCount, 0);
        expect(
          scopeCanGoOnTheWire(
            categoryId: scope.categoryId,
            categoryNameEn: scope.categoryNameEn,
            serviceLabels: scope.serviceLabelsEn,
            sidebarServiceLabels: scope.sidebarLabelsEn,
            sidebarServiceCount: scope.sidebarTagCount,
            quickHelpScopeBroken: scope.quickHelpScopeState!['broken'] as bool,
          ),
          isTrue,
        );
      },
    );

    test('a LEGACY category.general tag names no scope', () {
      final scope = convResolver().resolve(tags: ['category.general']);

      expect(scope.categoryId, isNull);
      expect(scope.sidebarTagCount, 0);
      expect(
        scopeCanGoOnTheWire(
          categoryId: scope.categoryId,
          categoryNameEn: scope.categoryNameEn,
          serviceLabels: scope.serviceLabelsEn,
          sidebarServiceLabels: scope.sidebarLabelsEn,
          sidebarServiceCount: scope.sidebarTagCount,
        ),
        isTrue,
      );
    });

    test(
      'a restored QUICK HELP scope with a DEAD declared label refuses the send',
      () {
        // The button's declared labels are replayed VERBATIM — never
        // dropped, the press path refuses the tap rather than narrowing.
        // The restore is the third entry to the same rule: a label the
        // hierarchy no longer carries must refuse the follow-up too, with
        // the broken state carried so the refusal can NAME what is gone.
        final convButtons3 = <Map<String, dynamic>>[
          {
            'id': 'civil',
            'category': '2',
            'serviceLabels': const <dynamic>['Registration'],
          },
        ];
        final scope = ConversationScopeResolver(
          hierarchy: QuickHelpScopeResolver(convTree),
          quickHelpButtons: convButtons3,
        ).resolve(tags: ['civil']);

        expect(scope.quickHelpButtonId, 'civil');
        // Replayed verbatim: a partial drop is the silent narrowing this
        // rule forbids.
        expect(scope.serviceLabelsEn, ['Registration']);
        expect(scope.quickHelpScopeState!['broken'], isTrue);
        expect(scope.quickHelpScopeState!['missingLabels'], ['Registration']);
        expect(
          scopeCanGoOnTheWire(
            categoryId: scope.categoryId,
            categoryNameEn: scope.categoryNameEn,
            serviceLabels: scope.serviceLabelsEn,
            sidebarServiceLabels: scope.sidebarLabelsEn,
            sidebarServiceCount: scope.sidebarTagCount,
            quickHelpScopeBroken: scope.quickHelpScopeState!['broken'] as bool,
          ),
          isFalse,
        );
      },
    );

    test(
      'a restored QUICK HELP scope with a DEAD category refuses the send',
      () {
        final convButtons4 = <Map<String, dynamic>>[
          {
            'id': 'gone-cat',
            'category': '404',
            'serviceLabels': const <dynamic>[],
          },
        ];
        final scope = ConversationScopeResolver(
          hierarchy: QuickHelpScopeResolver(convTree),
          quickHelpButtons: convButtons4,
        ).resolve(tags: ['gone-cat']);

        expect(scope.quickHelpScopeState!['broken'], isTrue);
        expect(scope.quickHelpScopeState!['categoryMissing'], isTrue);
        expect(
          scopeCanGoOnTheWire(
            categoryId: scope.categoryId,
            categoryNameEn: scope.categoryNameEn,
            serviceLabels: scope.serviceLabelsEn,
            sidebarServiceLabels: scope.sidebarLabelsEn,
            sidebarServiceCount: scope.sidebarTagCount,
            quickHelpScopeBroken: scope.quickHelpScopeState!['broken'] as bool,
          ),
          isFalse,
        );
      },
    );

    test('a dropped tag beside a QUICK HELP tag refuses the send too', () {
      // The conversation was saved with a Quick Help scope AND a sidebar
      // label that was renamed away. The guard must refuse the follow-up
      // in this branch too — not only when there is no Quick Help tag.
      final convButtons2 = <Map<String, dynamic>>[
        {'id': 'btn-x', 'category': '2', 'serviceLabels': const <dynamic>[]},
      ];
      final scope = ConversationScopeResolver(
        hierarchy: QuickHelpScopeResolver(convTree),
        quickHelpButtons: convButtons2,
      ).resolve(tags: ['btn-x', 'Renamed Away']);

      expect(scope.quickHelpButtonId, 'btn-x');
      expect(scope.sidebarLabelsEn, isEmpty);
      expect(scope.sidebarTagCount, 1);
      expect(
        scopeCanGoOnTheWire(
          categoryId: scope.categoryId,
          categoryNameEn: scope.categoryNameEn,
          serviceLabels: scope.serviceLabelsEn,
          sidebarServiceLabels: scope.sidebarLabelsEn,
          sidebarServiceCount: scope.sidebarTagCount,
        ),
        isFalse,
      );
    });

    test('a DROPPED tag refuses the send, not vanishes from it', () {
      // The conversation was saved with two sidebar tags; one was renamed
      // away. The label list carries one, the count remembers two — the
      // send guard then refuses instead of quietly narrowing the scope.
      final scope = convResolver().resolve(
        tags: ['Births', 'Renamed Away'],
        categoryKey: '2',
      );

      expect(scope.serviceLabelsEn, ['Births']);
      expect(scope.sidebarTagCount, 2);
      expect(
        scopeCanGoOnTheWire(
          categoryId: scope.categoryId,
          categoryNameEn: scope.categoryNameEn,
          sidebarServiceLabels: scope.serviceLabelsEn,
          sidebarServiceCount: scope.sidebarTagCount,
        ),
        isFalse,
      );
    });

    test('a tag the hierarchy does not carry is not a filter label', () {
      // An unknown button id (the web's runtime config has a button the
      // mobile's build-time config does not), or a label renamed away:
      // the tag must not reach the wire — it filters on nothing.
      final scope = convResolver().resolve(tags: ['gone', 'Births']);

      expect(scope.serviceLabelsEn, ['Births']);
    });

    test('a conversation with no scope at all resolves to nothing', () {
      final scope = convResolver().resolve();

      expect(scope.categoryId, isNull);
      expect(scope.categoryNameEn, isNull);
      expect(scope.serviceLabelsEn, isEmpty);
      expect(scope.quickHelpButtonId, isNull);
    });
  });

  group('ConversationScopeResolver droppedTags', () {
    // The restore must NAME the tag the live hierarchy cannot carry —
    // the fact the sidebarTagCount-vs-labels delta already refuses on
    // silently. The tags themselves are the resolver's fact: only it
    // knows which branch read them (a dead tag beside a live button tag
    // is a different list walk than a dead tag of a button-less
    // conversation).
    final deadTree = <dynamic>[
      {
        'catKey': '2',
        'name': 'Civil Registry',
        'nameEN': 'Civil Registry',
        'children': [
          {'name': 'Births', 'nameEN': 'Births'},
        ],
      },
    ];
    final deadButtons = <Map<String, dynamic>>[
      {
        'id': 'civil',
        'category': '2',
        'serviceLabels': ['Births'],
      },
    ];

    ConversationScopeResolver deadResolver() => ConversationScopeResolver(
      hierarchy: QuickHelpScopeResolver(deadTree),
      quickHelpButtons: deadButtons,
    );

    test('a tag the hierarchy cannot carry is named dead', () {
      // The sidebar branch: an unknown button id, or a label renamed
      // away — the tag restores as nothing, and the restore must say so.
      final scope = deadResolver().resolve(
        tags: ['Gone Service'],
        categoryKey: '2',
      );

      expect(scope.droppedTags, ['Gone Service']);
      expect(scope.sidebarTagCount, 1);
      expect(scope.sidebarLabelsEn, isEmpty);
    });

    test('the id-less card title tag is named dead on restore', () {
      // The press of an id-less card writes its TITLE as the tag; the
      // restore resolves buttons by id only, so the title tag falls to
      // the sidebar branch and reads as dead (the same verdict the
      // refusal test above pins — named now, not just counted).
      final idless = [
        {
          'resolvedTitle': 'Civil registry help',
          'category': '2',
          'serviceLabels': ['Births'],
        },
      ];
      final scope = ConversationScopeResolver(
        hierarchy: QuickHelpScopeResolver(deadTree),
        quickHelpButtons: idless,
      ).resolve(tags: ['Civil registry help'], categoryKey: '2');

      expect(scope.quickHelpButtonId, isNull);
      expect(scope.droppedTags, ['Civil registry help']);
    });

    test('a dead tag beside a live button tag is named too', () {
      final scope = deadResolver().resolve(
        tags: ['civil', 'Gone Service'],
        categoryKey: '2',
      );

      expect(scope.quickHelpButtonId, 'civil');
      expect(scope.droppedTags, ['Gone Service']);
      expect(scope.sidebarTagCount, 1);
    });

    test('a live restore names nothing dead', () {
      final live = deadResolver().resolve(tags: ['Births'], categoryKey: '2');

      expect(live.droppedTags, isEmpty);

      final button = deadResolver().resolve(tags: ['civil'], categoryKey: '2');
      expect(button.droppedTags, isEmpty);
    });

    test('the legacy category tags never read as dead', () {
      // 'category.<id>' names the CATEGORY, not a label — a dead
      // category there is the categoryMissing verdict, not a dropped
      // tag. 'category.general' names nothing at all.
      final legacy = deadResolver().resolve(
        tags: ['category.2'],
        categoryKey: '2',
      );
      expect(legacy.droppedTags, isEmpty);

      final general = deadResolver().resolve(
        tags: ['category.general'],
        categoryKey: '2',
      );
      expect(general.droppedTags, isEmpty);
    });
  });

  group('shouldReResolveRestoredScope', () {
    test('a restore with NO tags still owns the re-resolve', () {
      // A conversation saved without a `tags` array restores a
      // category-only scope — the one scope the tree alone names. Keying
      // the re-resolve on the tags (the old guard) froze exactly that
      // scope against the outage's empty tree forever.
      expect(
        shouldReResolveRestoredScope(
          restoredTags: null,
          restoredCategoryKey: '2',
          restoredScopeEpoch: 3,
          scopeEpoch: 3,
          hierarchyReady: true,
        ),
        isTrue,
      );
    });

    test('no restore ever committed — nothing is re-resolved', () {
      expect(
        shouldReResolveRestoredScope(
          restoredTags: const <dynamic>['births'],
          restoredCategoryKey: '2',
          restoredScopeEpoch: null,
          scopeEpoch: 0,
          hierarchyReady: true,
        ),
        isFalse,
      );
    });

    test(
      'a user action since the restore — the saved scope no longer applies',
      () {
        expect(
          shouldReResolveRestoredScope(
            restoredTags: const <dynamic>['births'],
            restoredCategoryKey: '2',
            restoredScopeEpoch: 3,
            scopeEpoch: 4,
            hierarchyReady: true,
          ),
          isFalse,
        );
      },
    );

    test(
      'the hierarchy is still not there — re-resolving would freeze again',
      () {
        expect(
          shouldReResolveRestoredScope(
            restoredTags: const <dynamic>['births'],
            restoredCategoryKey: '2',
            restoredScopeEpoch: 3,
            scopeEpoch: 3,
            hierarchyReady: false,
          ),
          isFalse,
        );
      },
    );

    test(
      'a restore that carried neither tags nor a category has nothing to re-resolve',
      () {
        expect(
          shouldReResolveRestoredScope(
            restoredTags: const <dynamic>[],
            restoredCategoryKey: null,
            restoredScopeEpoch: 3,
            scopeEpoch: 3,
            hierarchyReady: true,
          ),
          isFalse,
        );
      },
    );
  });

  group('scopeCanGoOnTheWire', () {
    test('a selection that declares NO scope asks an unscoped question', () {
      // The user's own choice: nothing was selected, so nothing is
      // declared and the query goes out as it is.
      expect(scopeCanGoOnTheWire(), isTrue);
    });

    test('an EMPTY category id declares no scope — the chat stays usable', () {
      // The context bar's X clears the selection with an empty id, and the
      // tree panel's empty selection carries one. Reading it as a scope
      // would refuse EVERY question the user asks afterwards.
      expect(scopeCanGoOnTheWire(categoryId: '', categoryNameEn: ''), isTrue);
    });

    test('a scope with an ENGLISH category label goes on the wire', () {
      expect(
        scopeCanGoOnTheWire(categoryId: '2', categoryNameEn: 'Civil Registry'),
        isTrue,
      );
    });

    test('a scope with ENGLISH service labels goes on the wire', () {
      expect(
        scopeCanGoOnTheWire(categoryId: '2', serviceLabels: ['Births']),
        isTrue,
      );
      expect(
        scopeCanGoOnTheWire(categoryId: '2', sidebarServiceLabels: ['Births']),
        isTrue,
      );
    });

    test(
      'a PICKED service with no ENGLISH name is refused — the category does not stand in',
      () {
        // The user picked the SERVICE; without its English name the wire
        // would carry the CATEGORY alone — the query silently narrowing to
        // the whole category while the chip still names the service.
        expect(
          scopeCanGoOnTheWire(
            categoryId: '2',
            categoryNameEn: 'Crops',
            sidebarServiceLabels: const [],
            sidebarServiceCount: 1,
          ),
          isFalse,
        );
        // No partial drop either: one unnamed pick among two refuses.
        expect(
          scopeCanGoOnTheWire(
            categoryId: '2',
            categoryNameEn: 'Crops',
            sidebarServiceLabels: ['Births'],
            sidebarServiceCount: 2,
          ),
          isFalse,
        );
        // A fully named selection goes through.
        expect(
          scopeCanGoOnTheWire(
            categoryId: '2',
            categoryNameEn: 'Crops',
            sidebarServiceLabels: ['Births', 'Deaths'],
            sidebarServiceCount: 2,
          ),
          isTrue,
        );
      },
    );

    test('a scope with no ENGLISH name at all does NOT go on the wire', () {
      // The category has no EN translation: the wire would carry no
      // label, and the query would leave with NO filter — the corpus
      // answering from outside the scope the selection declared.
      expect(scopeCanGoOnTheWire(categoryId: '2', categoryNameEn: ''), isFalse);
      expect(
        scopeCanGoOnTheWire(
          categoryId: '2',
          categoryNameEn: null,
          serviceLabels: const [],
          sidebarServiceLabels: const [],
        ),
        isFalse,
      );
    });
  });

  group('QuickHelpScopeResolver.unavailableScopeFor', () {
    test(
      "'general' names no category — a card stored under it stays usable",
      () {
        // selectQuickHelpOption stores a category-less selection under the
        // 'general' placeholder: the grid treats the raw card (category
        // null) as scope-free, and the send guard treats the STORED item —
        // so the two must agree on 'general' too, or the card looks
        // healthy and is refused at send time.
        final scope = QuickHelpScopeResolver.unavailableScopeFor({
          'id': 'free',
          'category': 'general',
          'serviceLabels': const <dynamic>[],
        });

        expect(scope['broken'], isFalse);
      },
    );

    test('a card that declares no scope stays usable', () {
      // The "just chat" card promises nothing the hierarchy could deny,
      // and the composer must stay reachable when the hierarchy is down.
      final scope = QuickHelpScopeResolver.unavailableScopeFor({
        'id': 'just-chat',
        'category': null,
        'serviceLabels': null,
      });

      expect(scope['broken'], isFalse);
      expect(scope['unavailable'], isFalse);
    });

    test('a card that declares a scope cannot be verified', () {
      final scoped = QuickHelpScopeResolver.unavailableScopeFor({
        'id': 'tax',
        'category': '5',
        'serviceLabels': null,
      });
      final labelled = QuickHelpScopeResolver.unavailableScopeFor({
        'id': 'civil',
        'category': null,
        'serviceLabels': ['Births'],
      });

      expect(scoped['broken'], isTrue);
      expect(scoped['unavailable'], isTrue);
      expect(labelled['broken'], isTrue);
    });
  });

  group('QuickHelpScopeResolver.unavailable', () {
    test('an outage resolver answers unavailableScopeFor at the source', () {
      // The restore builds the outage resolver when the tree is down:
      // every verdict it produces names the outage (never a
      // configuration problem computed over an empty tree), and no
      // consumer has to re-stamp it.
      final outage = QuickHelpScopeResolver.unavailable();
      final declared = outage.stateFor({
        'id': 'civil',
        'category': '2',
        'serviceLabels': ['Births'],
      });
      expect(declared['broken'], isTrue);
      expect(declared['unavailable'], isTrue);
      expect(declared['missingLabels'], isEmpty);

      // A card that declares no scope stays healthy — there is nothing
      // the outage could deny.
      final free = outage.stateFor({'id': 'free', 'serviceLabels': []});
      expect(free['broken'], isFalse);
      expect(free['unavailable'], isFalse);
    });

    test('the merged restore verdict under outage ORs the flags', () {
      // The ConversationScopeResolver merges per-button states; under
      // the outage resolver a declared-scope button marks the merged
      // verdict unavailable, a no-scope one does not.
      final merged = ConversationScopeResolver(
        hierarchy: QuickHelpScopeResolver.unavailable(),
        quickHelpButtons: [
          {
            'id': 'civil',
            'category': '2',
            'serviceLabels': ['Births'],
          },
        ],
      ).resolve(tags: const ['civil']);
      expect(merged.quickHelpScopeState, isNotNull);
      expect(merged.quickHelpScopeState!['broken'], isTrue);
      expect(merged.quickHelpScopeState!['unavailable'], isTrue);
      expect(merged.quickHelpScopeState!['missingLabels'], isEmpty);
    });
  });

  group('conversationScopeTags', () {
    test('a Quick Help scope travels as the button id, beside the sidebar', () {
      // Both scopes must survive the save: the web writes one tag per
      // item, and dropping the sidebar labels here would lose them on the
      // next restore.
      expect(
        conversationScopeTags(
          quickHelpIdentity: 'civil',
          sidebarServiceLabels: ['Births'],
        ),
        ['civil', 'Births'],
      );
    });

    test('a sidebar scope travels as its ENGLISH labels', () {
      expect(
        conversationScopeTags(sidebarServiceLabels: ['Births', 'Deaths']),
        ['Births', 'Deaths'],
      );
    });

    test('a conversation with no scope carries no tags', () {
      expect(conversationScopeTags(), isEmpty);
    });
  });

  /// The id is the button's identity: the loaded list is unique by id, the
  /// FIRST of any duplicate winning, on both platforms.
  group('dedupeQuickHelpButtons', () {
    test('a duplicated id keeps only the FIRST entry', () {
      final first = {
        'id': 'civil',
        'serviceLabels': ['Births'],
      };
      final second = {
        'id': 'civil',
        'serviceLabels': ['No Such Service'],
      };

      final unique = dedupeQuickHelpButtons([first, second]);

      expect(unique, hasLength(1));
      // The FIRST card's scope survives — its labels are the ones a click
      // would put on the wire, and the ones a saved conversation restores.
      expect(unique.single, same(first));
    });

    test('a button with no id is kept as-is', () {
      final idless = {
        'serviceLabels': ['Births'],
      };

      expect(dedupeQuickHelpButtons([idless]), [idless]);
    });

    test('a FALSY raw id dedupes nothing — the web keeps every such card', () {
      // The web's load filter skips the dedupe for a falsy id
      // (`if (!button.id) return true`): 0 and false are NO id there, so
      // two id-0 cards stay two cards. Deduping on the stringified form
      // would drop the second and give the platforms a different card
      // count for the same file.
      final zero = {
        'id': 0,
        'serviceLabels': ['Births'],
      };
      final zeroAgain = {
        'id': 0,
        'serviceLabels': ['No Such Service'],
      };

      expect(dedupeQuickHelpButtons([zero, zeroAgain]), [zero, zeroAgain]);
    });

    test('a numeric id dedupes by its string form', () {
      // The PRESENCE rule tests the raw value (5 is truthy); the
      // equality compares the string forms the tags carry.
      final first = {
        'id': 5,
        'serviceLabels': ['Births'],
      };
      final second = {
        'id': 5,
        'serviceLabels': ['No Such Service'],
      };

      final unique = dedupeQuickHelpButtons([first, second]);

      expect(unique, hasLength(1));
      expect(unique.single, same(first));
    });

    test('distinct ids are all kept', () {
      final a = {'id': 'a'};
      final b = {'id': 'b'};

      expect(dedupeQuickHelpButtons([a, b]), [a, b]);
    });
  });

  group(
    'quickHelpTitleMissing / quickHelpScopeBroken / quickHelpCardBroken',
    () {
      // The caption of a broken card names its failure through the SAME
      // two predicates the broken verdict reads — a refusal the verdict
      // gains cannot leave the caption silent (#1224).
      test('an empty resolved title is a missing title', () {
        expect(quickHelpTitleMissing({'resolvedTitle': 'Births'}), isFalse);
        expect(quickHelpTitleMissing({'resolvedTitle': ''}), isTrue);
        expect(quickHelpTitleMissing(<String, dynamic>{}), isTrue);
      });

      test('a scope without the broken key is not broken', () {
        expect(quickHelpScopeBroken({'broken': true}), isTrue);
        expect(quickHelpScopeBroken({'broken': false}), isFalse);
        expect(quickHelpScopeBroken(<String, dynamic>{}), isFalse);
      });

      test('the broken verdict is the two predicates, either suffices', () {
        final titled = {'resolvedTitle': 'Births'};
        final titleless = {'resolvedTitle': ''};

        expect(quickHelpCardBroken(titled, {'broken': false}), isFalse);
        expect(quickHelpCardBroken(titleless, {'broken': false}), isTrue);
        expect(quickHelpCardBroken(titled, {'broken': true}), isTrue);
      });
    },
  );

  group('quickHelpPartitionButtons', () {
    Map<String, dynamic> scopeFor(Map<String, dynamic> button) =>
        (button['scope'] as Map<String, dynamic>? ?? <String, dynamic>{});

    test('a broken card leaves the grid WITH the scope its caption needs', () {
      final healthyCard = {'id': 'a', 'resolvedTitle': 'Births'};
      final brokenCard = {
        'id': 'b',
        'resolvedTitle': '',
        'scope': {'broken': true},
      };

      final (:broken, :healthy) = quickHelpPartitionButtons([
        healthyCard,
        brokenCard,
      ], scopeFor);

      expect(broken, hasLength(1));
      expect(broken.single.$1, same(brokenCard));
      // The record carries the scope the row's caption reads.
      expect(broken.single.$2, same(brokenCard['scope']));
      expect(healthy, [healthyCard]);
    });

    test('an all-broken input leaves the grid empty, not absent', () {
      final brokenCard = {
        'id': 'b',
        'resolvedTitle': '',
        'scope': {'broken': true},
      };

      final (:broken, :healthy) = quickHelpPartitionButtons([
        brokenCard,
      ], scopeFor);

      expect(healthy, isEmpty);
      expect(broken, hasLength(1));
    });
  });

  /// A locale switch reloads the buttons with the new locale's titles: the
  /// context bar's title of an ACTIVE Quick Help scope must follow, and it
  /// follows by the button ID for an id'd button; a TITLE identity (an
  /// id-less card's) matches nothing and keeps the pressed title.
  group('activeQuickHelpTitleFor', () {
    test('returns the reloaded button title for the active id', () {
      // The button was pressed under 'en' ('Births'); the reload carried
      // the 'fr' title. The active scope reads the FRENCH one.
      final buttons = [
        {'id': 'births', 'resolvedTitle': 'Naissances'},
        {'id': 'crops', 'resolvedTitle': 'Cultures'},
      ];

      expect(activeQuickHelpTitleFor(buttons, 'births'), 'Naissances');
    });

    test('the re-title lookup reads the id the SAME rule the index keys', () {
      // The restore index normalizes the id (a JSON 5.0 becomes '5'),
      // matched the tag, and set the active identity '5' — the re-title
      // lookup must read the same normalized form, or the bar falls
      // back to the saved category name instead of the button title.
      final buttons = [
        {'id': 5.0, 'resolvedTitle': 'Naissances'},
      ];

      expect(activeQuickHelpTitleFor(buttons, '5'), 'Naissances');
    });

    test(
      'a TITLE identity (an id-less card) matches no button and keeps the pressed title',
      () {
        // The re-title lookup is ID-keyed (quickHelpButtonById): an
        // id-less card's identity is its title, and no button's ID equals
        // it — the caller keeps the title the card was pressed under.
        // (The web's own re-title does NOT keep it: b.id === item.id
        // matches an undefined id against the FIRST id-less button and
        // re-titles from that — a web-side slip the mobile does not
        // copy.) A lookup that matched on IDENTITY instead would re-title
        // the bar from another card on every locale switch.
        final buttons = [
          {'id': 'births', 'resolvedTitle': 'Naissances'},
          {'resolvedTitle': 'Registry Card'},
        ];

        expect(activeQuickHelpTitleFor(buttons, 'Registry Card'), isNull);
      },
    );

    test('a null active id (sidebar scope or none) resolves nothing', () {
      final buttons = [
        {'id': 'births', 'resolvedTitle': 'Naissances'},
        // A card with no id of its own must not adopt a scope-less
        // selection: the null guard is what keeps it from matching.
        {'resolvedTitle': 'Just chat'},
      ];

      expect(activeQuickHelpTitleFor(buttons, null), isNull);
    });

    test('an EMPTY active id declares nothing, like the scope rule', () {
      // declaresCategoryScope treats '' as no identity; the re-title
      // must agree, or a config card with "id": "" would adopt the
      // FIRST such card's title on the next locale switch.
      final buttons = [
        {'id': '', 'resolvedTitle': 'Card A'},
        {'id': '', 'resolvedTitle': 'Card B'},
      ];

      expect(activeQuickHelpTitleFor(buttons, ''), isNull);
    });

    test('an empty resolved title is absent, not a title', () {
      // A config card with no title text must not BLANK the context
      // bar: null lets the caller keep the title it already shows.
      final buttons = [
        {'id': 'births', 'resolvedTitle': ''},
      ];

      expect(activeQuickHelpTitleFor(buttons, 'births'), isNull);
    });

    test('a button the config no longer declares keeps its last title', () {
      // The scope's identity is the id: a gone button must not blank the
      // context bar — null lets the caller keep the title it has.
      final buttons = [
        {'id': 'crops', 'resolvedTitle': 'Cultures'},
      ];

      expect(activeQuickHelpTitleFor(buttons, 'births'), isNull);
    });
  });

  /// A locale drift re-resolves the buttons; the mount's own dependency
  /// change (the first load still in flight) must not.
  group('shouldReloadQuickHelpButtons', () {
    test('a settled locale that is not the live one reloads', () {
      expect(
        shouldReloadQuickHelpButtons(loadedLocale: 'en', currentLocale: 'fr'),
        isTrue,
      );
    });

    test('the locale the buttons already speak does not', () {
      expect(
        shouldReloadQuickHelpButtons(loadedLocale: 'fr', currentLocale: 'fr'),
        isFalse,
      );
    });

    test('a null loaded locale (first load in flight) does not', () {
      // The first load resolves under the locale live at its completion
      // — reloading beside it would be a duplicate parse on every mount.
      expect(
        shouldReloadQuickHelpButtons(loadedLocale: null, currentLocale: 'fr'),
        isFalse,
      );
    });
  });

  /// One rule for every path that shows a Quick Help title: an EMPTY
  /// title is no title, so the context bar never blanks.
  group('quickHelpTitleOf', () {
    test('a card title is the title', () {
      expect(
        quickHelpTitleOf({'id': 'births', 'resolvedTitle': 'Naissances'}),
        'Naissances',
      );
    });

    test('an empty title is no title', () {
      expect(quickHelpTitleOf({'id': 'births', 'resolvedTitle': ''}), isNull);
    });

    test('a card without a title has no title', () {
      expect(quickHelpTitleOf({'id': 'births'}), isNull);
      expect(quickHelpTitleOf(null), isNull);
    });
  });

  /// The press refusals — the three gates the web's
  /// selectQuickHelpOption applies before any branch, as ONE predicate:
  /// a broken scope, a scope the tree cannot EN-name, a card with no
  /// title. The tap sends nothing and installs nothing.
  group('quickHelpPressable', () {
    test('a healthy card with a title is pressable', () {
      final button = {
        'id': 'civil',
        'resolvedTitle': 'Civil Registry',
        'serviceLabels': ['Births'],
        'category': '2',
      };

      expect(quickHelpPressable(button, resolver), isTrue);
    });

    test('a broken scope refuses the press', () {
      final button = {
        'id': 'civil',
        'resolvedTitle': 'Civil Registry',
        'serviceLabels': ['Registration'],
        'category': '2',
      };

      expect(quickHelpPressable(button, resolver), isFalse);
    });

    test('a card with no title refuses the press', () {
      final button = {'id': 'blank', 'resolvedTitle': '', 'category': null};

      expect(quickHelpPressable(button, resolver), isFalse);
    });

    test('a scoped card with no hierarchy resolver refuses the press', () {
      // The one case where the nameable gate is not implied by the
      // broken gate: no resolver, no stateFor, no broken verdict —
      // the wire would carry a scope nothing could EN-name.
      final button = {
        'id': 'civil',
        'resolvedTitle': 'Civil Registry',
        'category': '2',
      };

      expect(quickHelpPressable(button, null), isFalse);
    });
  });

  /// The grid's DISPLAY verdict — the twin of the press gate
  /// (quickHelpPressable): every press refusal must have a face, so a
  /// card the tap would silently refuse renders as the visible failure
  /// (danger border, caption, no tap). The title gate is the one
  /// refusal the scope verdict does not carry: a title-less card looks
  /// pressable — an icon, an enabled ripple — while the tap does
  /// nothing.
  group('quickHelpCardBroken', () {
    final titled = {
      'id': 'civil',
      'resolvedTitle': 'Civil Registry',
      'serviceLabels': ['Births'],
      'category': '2',
    };
    final titleless = {'id': 'blank', 'resolvedTitle': '', 'category': null};

    test('a healthy card with a title is not broken', () {
      expect(quickHelpCardBroken(titled, resolver.stateFor(titled)), isFalse);
    });

    test('a broken scope renders broken', () {
      // The titled card, with the one field that breaks the scope changed.
      final button = {
        ...titled,
        'serviceLabels': ['Registration'],
      };

      expect(quickHelpCardBroken(button, resolver.stateFor(button)), isTrue);
    });

    test('a card with no title renders broken — the silent dead tap', () {
      // The scope is healthy and the hierarchy is up: the ONLY defect
      // is the missing title, and the press gate refuses the tap with
      // no feedback at all.
      expect(
        quickHelpCardBroken(titleless, resolver.stateFor(titleless)),
        isTrue,
      );
    });

    test('a title-less card stays broken while the hierarchy is pending', () {
      // The title is a CONFIG fact: it needs no hierarchy to be judged.
      expect(
        quickHelpCardBroken(titleless, QuickHelpScopeResolver.pending),
        isTrue,
      );
    });

    test('a titled scope-less card stays healthy while the tree is down', () {
      // unavailableScopeFor marks only the cards that DECLARE a scope;
      // the "just chat" card keeps its title and must not wear the
      // failure state of an outage it does not suffer.
      final justChat = {
        'id': 'just-chat',
        'resolvedTitle': 'Just chat',
        'serviceLabels': <dynamic>[],
        'category': 'general',
      };

      expect(
        quickHelpCardBroken(
          justChat,
          QuickHelpScopeResolver.unavailableScopeFor(justChat),
        ),
        isFalse,
      );
    });

    test('a title-less card is broken even when the outage broke nothing', () {
      // The outage and the missing title are independent failures:
      // unavailableScopeFor leaves a scope-less card healthy, the
      // title gate must still fire.
      expect(
        quickHelpCardBroken(
          titleless,
          QuickHelpScopeResolver.unavailableScopeFor(titleless),
        ),
        isTrue,
      );
    });
  });

  /// The declared labels of a LOADED button - the parse normalizes them
  /// (a bare string is wrapped as ONE label there), so this reader
  /// returns what the card carries.
  group('quickHelpServiceLabelsOf', () {
    test('a card carries its declared labels', () {
      final button = {
        'serviceLabels': ['Births', 'Weddings'],
      };

      expect(quickHelpServiceLabelsOf(button), ['Births', 'Weddings']);
    });

    test('a list of anything else is stringified, never dropped', () {
      final button = {
        'serviceLabels': <dynamic>['Births', 3],
      };

      expect(quickHelpServiceLabelsOf(button), ['Births', '3']);
    });

    test('a card that declares none carries none', () {
      expect(quickHelpServiceLabelsOf({'id': 'chat'}), isEmpty);
    });
  });

  /// Whether a card DECLARES a scope — a category the hierarchy names,
  /// or labels it carries. ONE rule, read by the grid's unavailable
  /// verdict and by the press path.
  group('quickHelpDeclaresScope', () {
    test('a card with a category declares a scope', () {
      expect(quickHelpDeclaresScope({'id': 'civil', 'category': '2'}), isTrue);
    });

    test('a card with labels declares a scope', () {
      expect(
        quickHelpDeclaresScope({
          'id': 'civil',
          'category': null,
          'serviceLabels': <String>['Births'],
        }),
        isTrue,
      );
    });

    test('a card with neither declares no scope', () {
      expect(quickHelpDeclaresScope({'id': 'chat'}), isFalse);
      expect(
        quickHelpDeclaresScope({
          'id': 'chat',
          'category': null,
          'serviceLabels': <String>[],
        }),
        isFalse,
      );
    });

    test("the 'general' placeholder declares no scope", () {
      expect(
        quickHelpDeclaresScope({'id': 'chat', 'category': 'general'}),
        isFalse,
      );
    });

    test(
      'a numeric 0 category NAMES a scope — the web verdict rule, on the raw value',
      () {
        // The web's verdict path (declaresCategoryScope(button.category))
        // judges the RAW category: a hand-edited `category: 0` is
        // declared-and-broken there — the VISIBLE failure direction, never
        // a silently widened query. The mobile reads the same raw value, so
        // the outage verdict and the press path answer as the web does.
        expect(
          quickHelpDeclaresScope({
            'id': 'x',
            'categoryRaw': 0,
            'category': '0',
          }),
          isTrue,
        );
      },
    );

    test('the restore gate and the verdict gate are the web\'s TWO rules', () {
      // The web keeps the two questions apart: its restore gates on the
      // raw value's truthiness (`if (button.category)` — a numeric 0
      // declares no category) and its verdict on the scope rule (a numeric
      // 0 names a scope). The mobile answers both the web's way, from ONE
      // shared read of the raw value.
      final button = {'id': 'x', 'categoryRaw': 0, 'category': '0'};

      expect(quickHelpDeclaresCategory(button), isFalse);
      expect(quickHelpDeclaresScope(button), isTrue);
    });

    test("a raw '0' STRING category declares a category — JS truthiness", () {
      // The falsy set is null/false/0/''; the non-empty STRING '0' is
      // truthy in JavaScript and declares a category on both platforms.
      expect(
        quickHelpDeclaresCategory({
          'id': 'x',
          'categoryRaw': '0',
          'category': '0',
        }),
        isTrue,
      );
    });
  });

  /// The ONE button-identity lookup — the restore and the locale
  /// re-title must resolve the same entity for the same id.
  group('quickHelpButtonById', () {
    test('finds the button an id names', () {
      final births = {'id': 'births', 'resolvedTitle': 'Births'};
      final crops = {'id': 'crops', 'resolvedTitle': 'Crops'};

      expect(quickHelpButtonById([births, crops], 'crops'), same(crops));
    });

    test('a null or empty id names no button', () {
      final buttons = [
        {'id': 'births', 'resolvedTitle': 'Births'},
      ];

      expect(quickHelpButtonById(buttons, null), isNull);
      expect(quickHelpButtonById(buttons, ''), isNull);
    });

    test('an id no button declares names none', () {
      final buttons = [
        {'id': 'births', 'resolvedTitle': 'Births'},
      ];

      expect(quickHelpButtonById(buttons, 'crops'), isNull);
    });
  });

  /// The identity a conversation tag carries for a button — the web's
  /// `serviceKey` rule (`button.id || title`): the id when the config
  /// declares one, the title when it does not (#1194).
  group('quickHelpButtonIdentity', () {
    test('the id wins when the config declares one', () {
      expect(
        quickHelpButtonIdentity({
          'id': 'civil',
          'resolvedTitle': 'Civil Registry',
        }),
        'civil',
      );
    });

    test('an id-less button has no identity — the strict id-only rule', () {
      // The shipped contract: the id is the button's ONLY identity. The
      // earlier title fallback (`id || title`, the web's retired
      // serviceKey rule) made a card's tag change with the interface
      // language and was rejected on the web; the load gate
      // (GenieAiConfig.validateQuickHelpButtons) now refuses an id-less
      // document at load, so a title-only card can never reach this rule
      // from a configuration — null leaves a hand-built map with no tag.
      const titleOnly = {'resolvedTitle': 'Civil Registry'};
      expect(quickHelpButtonIdentity(titleOnly), isNull);
      expect(quickHelpButtonIdentity({'id': null, ...titleOnly}), isNull);
      expect(quickHelpButtonIdentity({'id': '', ...titleOnly}), isNull);
    });

    test('a button with neither id nor title has no identity', () {
      expect(quickHelpButtonIdentity({}), isNull);
      expect(quickHelpButtonIdentity({'id': '', 'resolvedTitle': ''}), isNull);
      expect(quickHelpButtonIdentity(null), isNull);
    });

    test('a FALSY raw id is no id — and no title fallback remains', () {
      // The presence rule tests the RAW value's JavaScript truthiness
      // BEFORE any stringification. A stringified-first read turns 0
      // into '0' — a truthy non-empty string — and would resurrect an id
      // the configuration never wrote. A string '0' or a numeric 5 IS a
      // real id (truthy raw values) — the load gate refuses it as
      // NON-STRING, but this accessor keeps answering for hand-built
      // maps.
      expect(
        quickHelpButtonIdentity({'id': 0, 'resolvedTitle': 'Card'}),
        isNull,
      );
      expect(
        quickHelpButtonIdentity({'id': false, 'resolvedTitle': 'Card'}),
        isNull,
      );
      expect(
        quickHelpButtonIdentity({'id': '0', 'resolvedTitle': 'Card'}),
        '0',
      );
      expect(quickHelpButtonIdentity({'id': 5, 'resolvedTitle': 'Card'}), '5');
    });

    test('a numeric id carries the tag form JavaScript serializes', () {
      // The web saves the id as JSON — a JS number serializes 5.0 as 5.
      // Dart's double toString would give '5.0', and the web-saved tag
      // ('5') would miss the restore index. The integral form is the
      // tag form, whatever the JSON decode produced. The exponential
      // range (≥ 1e21) is where Dart's own form already matches JS.
      expect(quickHelpButtonIdentity({'id': 5.0, 'resolvedTitle': 'C'}), '5');
      expect(quickHelpButtonIdentity({'id': 5, 'resolvedTitle': 'C'}), '5');
      expect(
        quickHelpButtonIdentity({'id': 1e18, 'resolvedTitle': 'C'}),
        '1000000000000000000',
      );
      expect(
        quickHelpButtonIdentity({'id': 1e21, 'resolvedTitle': 'C'}),
        '1e+21',
      );
      // Above the int64 range both platforms still hold the SAME double
      // when the configuration wrote a JSON float — only Dart's '.0'
      // suffix diverges, and the plain-digit form is what JavaScript
      // serializes.
      expect(
        quickHelpButtonIdentity({'id': 1e19, 'resolvedTitle': 'C'}),
        '10000000000000000000',
      );
      // The negative branch of the same strip: the sign stays, the
      // suffix goes.
      expect(quickHelpButtonIdentity({'id': -5.0, 'resolvedTitle': 'C'}), '-5');
    });

    test('a NON-SCALAR id is no identity — the strict rule leaves no tag', () {
      // An array or object id cannot be a portable identity: the web
      // saves the LIVE value (an object), which its own restore can
      // never match again after the JSON round trip, while a Dart
      // stringification would produce a tag ('[]') the mobile alone
      // would restore — the platforms would disagree about the same
      // saved conversation. The strict contract leaves NO fallback:
      // the card carries no tag.
      expect(
        quickHelpButtonIdentity({'id': [], 'resolvedTitle': 'Card'}),
        isNull,
      );
      expect(
        quickHelpButtonIdentity({'id': {}, 'resolvedTitle': 'Card'}),
        isNull,
      );
    });

    test('a truthy BOOL id is a real id in the web tag form', () {
      // The scalar guard admits bools: `true || title` on the web is
      // the raw value, and JavaScript serializes it as 'true' — the tag
      // both platforms must write. Dropping bool from the guard's
      // scalar set would silently turn this into a title identity.
      expect(
        quickHelpButtonIdentity({'id': true, 'resolvedTitle': 'C'}),
        'true',
      );
    });
  });

  /// The config-side parse of a Quick Help button — the shape the shipped
  /// configurations declare: a top-level `title` locale map, a top-level
  /// `icon` object and an optional `action`. The grid card's label and the
  /// card icon are the two reads that drifted to a non-existent
  /// `appearance` block; the parse is where the shipped shape is read.
  ///
  /// One malformed value degrades ONE card (no asset, an empty text),
  /// never the whole load — the same isolation the web applies to the
  /// same file.
  group('parseQuickHelpButton', () {
    final shippedButton = {
      'id': 'just-chat',
      'title': {'en': 'Just Chat', 'fr': 'Discuter'},
      'icon': {'type': 'file', 'value': '/config/quickhelp/just-chat.svg'},
      'category': null,
    };

    test(
      'a shipped button resolves its title locale map and its icon basename',
      () {
        final parsed = parseQuickHelpButton(shippedButton, 'en');

        expect(parsed['id'], 'just-chat');
        expect(parsed['resolvedTitle'], 'Just Chat');
        expect(parsed['iconAsset'], 'assets/config/quickhelp/just-chat.svg');
        expect(parsed['iconInlineSvg'], '');
      },
    );

    test('an inline icon carries its markup instead of an asset key', () {
      // The bundled schema's `type: "inline"` declares the SVG MARKUP
      // as the value; the basename rule would turn it into a garbage
      // asset key and degrade the card to its neutral icon. The markup
      // is kept whole under iconInlineSvg; no asset is named.
      const markup = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'icon': {'type': 'inline', 'value': markup},
      }, 'en');

      expect(parsed['iconInlineSvg'], markup);
      expect(parsed['iconAsset'], '');
    });

    test('the styles vocabulary reads 8-digit hex in the web CSS order', () {
      // Web CSS reads #RRGGBBAA — alpha LAST; Flutter's Color(int)
      // reads AARRGGBB. The parse converts the web's form: #A9B6C280 is
      // the blue-gray at alpha 0x80, not the olive the raw read gives.
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'styles': {'outlineColor': '#A9B6C280'},
      }, 'en');
      final styles = parsed['styles'] as QuickHelpCardStyles;
      expect(styles.outline, const Color(0x80A9B6C2));

      // The 6-digit form parses as before; an unparseable value is a
      // null field, the token fallback.
      // Surrounding whitespace trims (CSS semantics); a sign
      // character or any non-hex junk is the null fallback, never a
      // garbage colour.
      final trimmed = parseQuickHelpButton({
        ...shippedButton,
        'styles': {'backgroundColor': ' #D9E2EA'},
      }, 'en');
      expect(
        (trimmed['styles'] as QuickHelpCardStyles).background,
        const Color(0xFFD9E2EA),
      );
      final signed = parseQuickHelpButton({
        ...shippedButton,
        'styles': {'outlineColor': '#ffffff-f'},
      }, 'en');
      expect((signed['styles'] as QuickHelpCardStyles).outline, isNull);

      // A doubled hash or a bare digit run is invalid CSS — the
      // browser drops it, so the mobile declines it too.
      final doubleHash = parseQuickHelpButton({
        ...shippedButton,
        'styles': {'backgroundColor': '##D9E2EA'},
      }, 'en');
      expect((doubleHash['styles'] as QuickHelpCardStyles).background, isNull);
      final bare = parseQuickHelpButton({
        ...shippedButton,
        'styles': {'backgroundColor': 'D9E2EA'},
      }, 'en');
      expect((bare['styles'] as QuickHelpCardStyles).background, isNull);

      // The #RGBA shorthand doubles its digits, alpha last: #A9B6 is
      // RRGGBBAA AA99BB66, the blue-gray at alpha 0x66.
      final shorthand = parseQuickHelpButton({
        ...shippedButton,
        'styles': {'outlineColor': '#A9B6'},
      }, 'en');
      expect(
        (shorthand['styles'] as QuickHelpCardStyles).outline,
        const Color(0x66AA99BB),
      );

      final plain = parseQuickHelpButton({
        ...shippedButton,
        'styles': {'backgroundColor': '#D9E2EA', 'outlineColor': 'nope'},
      }, 'en');
      final plainStyles = plain['styles'] as QuickHelpCardStyles;
      expect(plainStyles.background, const Color(0xFFD9E2EA));
      expect(plainStyles.outline, isNull);
    });

    test('an inline icon with a non-string value declares no markup', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'icon': {'type': 'inline', 'value': 42},
      }, 'en');

      expect(parsed['iconInlineSvg'], '');
      expect(parsed['iconAsset'], '');
    });

    test('a numeric category carries the form the web resolves', () {
      // The web resolves a numeric category reference with
      // String(reference): a JSON 5.0 becomes '5' and matches the
      // hierarchy's catKey. Dart's toString would give '5.0', the
      // hierarchy lookup would miss, and only the mobile would render
      // the card broken.
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'category': 5.0,
      }, 'en');

      expect(parsed['category'], '5');
    });

    test('a negative-zero category serializes as JavaScript writes it', () {
      // String(-0) in JavaScript is '0'; Dart's toString gives '-0' —
      // the hierarchy lookup would miss where the web's matches. (The
      // ID path never sees it: -0.0 is falsy there, on both platforms.)
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'category': -0.0,
      }, 'en');

      expect(parsed['category'], '0');
    });

    test('the id is kept RAW — the truthiness read precedes any string', () {
      // The presence rule must see the JSON value the configuration
      // wrote: a parse that stringifies first turns 0 into '0' — a
      // truthy non-empty string — and would resurrect an id the
      // configuration never wrote. The end-to-end half proves the REAL
      // pipeline — parse then identity — answers NO identity for a falsy
      // id (the load gate refuses the document before the parse could
      // ever see it; the accessor keeps answering for hand-built maps),
      // never the stringified '0'.
      final parsed = parseQuickHelpButton({...shippedButton, 'id': 0}, 'en');

      expect(parsed['id'], 0);
      expect(quickHelpButtonIdentity(parsed), isNull);
    });

    test('a falsy value in the active locale falls through to English', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'title': {'es': 0, 'en': 'Apply for ID'},
      }, 'es');

      expect(parsed['resolvedTitle'], 'Apply for ID');
    });

    test('a title missing the active locale falls back to English', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'title': {'en': 'Just Chat'},
      }, 'fr');

      expect(parsed['resolvedTitle'], 'Just Chat');
    });

    test('a button with no icon carries no asset', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'icon': null,
      }, 'en');

      expect(parsed['iconAsset'], '');
    });

    test('a malformed icon (a bare string) carries no asset', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'icon': '/config/quickhelp/just-chat.svg',
      }, 'en');

      expect(parsed['iconAsset'], '');
    });

    test('a malformed action (a bare string) carries no action texts', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'action': 'ask',
      }, 'en');

      expect(parsed['resolvedVisibleText'], '');
      expect(parsed['resolvedHiddenPrompt'], '');
    });

    test('an empty string in the active locale falls through to English', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'title': {'en': 'Apply for ID', 'es': ''},
      }, 'es');

      expect(parsed['resolvedTitle'], 'Apply for ID');
    });

    test('an empty title locale map resolves to no text', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'title': {},
      }, 'en');

      expect(parsed['resolvedTitle'], '');
    });

    test('an icon value with no basename carries no asset', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'icon': {'type': 'file', 'value': '/config/quickhelp/'},
      }, 'en');

      expect(parsed['iconAsset'], '');
    });

    test('a bare-string serviceLabel is wrapped as ONE label', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'serviceLabels': 'Births',
      }, 'en');

      expect(parsed['serviceLabels'], ['Births']);
    });

    test('the label list is stored as strings, ready for the wire', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'serviceLabels': ['Births', 'Weddings'],
      }, 'en');

      final labels = parsed['serviceLabels'];
      expect(labels, isA<List<String>>());
    });

    test('the action texts resolve their locale maps', () {
      final parsed = parseQuickHelpButton({
        ...shippedButton,
        'action': {
          'visibleText': {'en': 'Ask about IDs', 'fr': 'Demander une CNI'},
          'hiddenPrompt': {'en': 'prompt-en'},
        },
      }, 'fr');

      expect(parsed['resolvedVisibleText'], 'Demander une CNI');
      expect(parsed['resolvedHiddenPrompt'], 'prompt-en');
    });
  });

  /// The grid layout the config's `layout` block declares. A malformed
  /// value (a string, a non-positive count, a non-finite number) degrades
  /// to the default instead of throwing inside the build.
  group('quickHelpGridColumns', () {
    test('an integer count is used as-is', () {
      expect(quickHelpGridColumns({'columns': 3}), 3);
    });

    test('a JSON float count is truncated to an integer', () {
      expect(quickHelpGridColumns({'columns': 2.0}), 2);
    });

    test('a string, a non-positive or a non-finite count degrades to 2', () {
      expect(quickHelpGridColumns({'columns': '2'}), 2);
      expect(quickHelpGridColumns({'columns': 0}), 2);
      expect(quickHelpGridColumns({'columns': double.infinity}), 2);
      expect(quickHelpGridColumns({'columns': double.nan}), 2);
    });

    test('a missing count degrades to 2', () {
      expect(quickHelpGridColumns({}), 2);
    });

    test('a count wider than the grid is bounded by the width', () {
      // 500 columns on a 328px grid: the cap is the integer division
      // width ~/ spacing — the highest count whose columns still have
      // a positive extent beside the spacing between them. Derived
      // from the ONE spacing value, so a token retune moves the bound.
      expect(
        quickHelpGridColumns({'columns': 500}, maxWidth: 328),
        328 ~/ quickHelpGridSpacing,
      );
      expect(quickHelpGridColumns({'columns': 3}, maxWidth: 328), 3);
      expect(
        quickHelpGridColumns({'columns': 500}, maxWidth: 25),
        25 ~/ quickHelpGridSpacing,
      );
    });

    test('a width without room for two columns degrades to one', () {
      // A negative or sub-spacing width cannot be produced by the
      // widget's BoxConstraints, but the helper is public: its own
      // contract (never throw) must hold for any width.
      expect(quickHelpGridColumns({'columns': 3}, maxWidth: -50), 1);
      expect(quickHelpGridColumns({'columns': 3}, maxWidth: 0), 1);
    });

    test('an unbounded width keeps the parsed count', () {
      expect(quickHelpGridColumns({'columns': 4}), 4);
    });
  });

  /// The section-level pipeline: the descent to `features.chat.quickHelp`,
  /// the container guards, the hidden filter, the per-entry skip, the
  /// button parse and the first-wins dedupe — the same resolve pass the
  /// web runs, so the widget keeps only cache, mount and state.
  group('parseQuickHelpConfig', () {
    const justChat = {
      'id': 'just-chat',
      'title': {'en': 'Just Chat', 'fr': 'Discuter'},
      'icon': {'type': 'file', 'value': '/config/quickhelp/just-chat.svg'},
      'category': null,
    };
    final section = {
      'features': {
        'chat': {
          'quickHelp': {
            'layout': {'columns': 3},
            'buttons': [
              justChat,
              {
                'id': 'dup',
                'title': {'en': 'Second'},
              },
              {
                'id': 'dup',
                'title': {'en': 'Dropped'},
              },
              {
                'id': 'gone',
                'title': {'en': 'Hidden'},
                'hidden': true,
              },
              'a stray string',
            ],
          },
        },
      },
    };

    test(
      'parses the section: buttons in order, first of a duplicate id wins',
      () {
        final (layout, buttons) = parseQuickHelpConfig(section, 'en');

        expect(layout, {'columns': 3});
        expect(buttons.map((b) => b['id']), ['just-chat', 'dup']);
        expect(buttons[0]['resolvedTitle'], 'Just Chat');
      },
    );

    test('a hidden card is dropped, string-typed flag included', () {
      final (layout, buttons) = parseQuickHelpConfig({
        'features': {
          'chat': {
            'quickHelp': {
              'buttons': [
                {
                  'id': 'gone',
                  'title': {'en': 'Hidden'},
                  'hidden': 'true',
                },
              ],
            },
          },
        },
      }, 'en');

      expect(buttons, isEmpty);
    });

    test(
      "the parse keeps every placement; the raw placement value is carried",
      () {
        // The parse is the LIST the restore and the re-title lookups
        // index — the web keeps its composer-placed entries in that
        // list too (tileButtons is display-only), so the parse keeps
        // them as well. Routing OUT of the mobile's grid is a display
        // rule (the widget tests hold it); the parse carries the raw
        // value so the display rule can read the same strict compare
        // the web's `placement === 'composer'` makes.
        final (layout, buttons) = parseQuickHelpConfig({
          'features': {
            'chat': {
              'quickHelp': {
                'buttons': [
                  {
                    'id': 'just-chat',
                    'title': {'en': 'Just Chat'},
                    'placement': 'composer',
                  },
                  {
                    'id': 'births',
                    'title': {'en': 'Births'},
                  },
                  {
                    'id': 'typo',
                    'title': {'en': 'Typo'},
                    'placement': true,
                  },
                ],
              },
            },
          },
        }, 'en');

        expect(buttons.map((b) => b['id']), ['just-chat', 'births', 'typo']);
        expect(buttons[0]['placement'], 'composer');
        expect(buttons[2]['placement'], true);
      },
    );

    test('a missing or malformed container degrades to the empty section', () {
      for (final config in <Map<String, dynamic>>[
        {},
        {'features': 'oops'},
        {
          'features': {
            'chat': {
              'quickHelp': {'layout': 'wide', 'buttons': {}},
            },
          },
        },
      ]) {
        final (layout, buttons) = parseQuickHelpConfig(config, 'en');
        expect(layout, isEmpty);
        expect(buttons, isEmpty);
      }
    });
  });

  group('quickHelpGridAspectRatio', () {
    test('a positive ratio is used as-is', () {
      expect(quickHelpGridAspectRatio({'childAspectRatio': 3.5}), 3.5);
    });

    test('a non-positive or non-finite ratio degrades to 3.5', () {
      expect(quickHelpGridAspectRatio({'childAspectRatio': 0}), 3.5);
      expect(quickHelpGridAspectRatio({'childAspectRatio': -1}), 3.5);
      expect(
        quickHelpGridAspectRatio({'childAspectRatio': double.infinity}),
        3.5,
      );
    });

    test('a missing ratio degrades to 3.5', () {
      expect(quickHelpGridAspectRatio({}), 3.5);
    });
  });

  group('localizedDisplayNamesOf', () {
    test('maps every entity by its ENGLISH label to its display name', () {
      final tree = <dynamic>[
        {
          'catKey': '2',
          'name': 'Registro Civil',
          'nameEN': 'Civil Registry',
          'children': [
            {'name': 'Nacimientos', 'nameEN': 'Births'},
          ],
        },
      ];
      expect(localizedDisplayNamesOf(tree), {
        'Civil Registry': 'Registro Civil',
        'Births': 'Nacimientos',
      });
    });

    test('the label field is the display name when the tree carries one', () {
      final tree = <dynamic>[
        {
          'catKey': '2',
          'label': 'Registro Civil',
          'name': 'legacy-name',
          'nameEN': 'Civil Registry',
        },
      ];
      expect(localizedDisplayNamesOf(tree)['Civil Registry'], 'Registro Civil');
    });

    test('the first entity wins when two share an ENGLISH label', () {
      final tree = <dynamic>[
        {'catKey': '2', 'name': 'Primero', 'nameEN': 'Civil Registry'},
        {'catKey': '3', 'name': 'Segundo', 'nameEN': 'Civil Registry'},
      ];
      expect(localizedDisplayNamesOf(tree)['Civil Registry'], 'Primero');
    });

    test('an entity with no ENGLISH label is skipped', () {
      final tree = <dynamic>[
        {'name': 'Sin etiqueta'},
        {'nameEN': null, 'name': 'Sin etiqueta'},
      ];
      expect(localizedDisplayNamesOf(tree), isEmpty);
    });

    test('an entity with no display name is skipped', () {
      final tree = <dynamic>[
        {'nameEN': 'Births', 'name': null},
        {'nameEN': 'Births'},
      ];
      expect(localizedDisplayNamesOf(tree), isEmpty);
    });

    test('a non-map entry is skipped', () {
      final tree = <dynamic>[
        'stray',
        {'nameEN': 'Births', 'name': 'Nacimientos'},
      ];
      expect(localizedDisplayNamesOf(tree)['Births'], 'Nacimientos');
    });
  });

  group('localizedCategoryDisplayNamesOf', () {
    test('maps every category by its key to its display name', () {
      final tree = <dynamic>[
        {
          'catKey': '2',
          'name': 'Registro Civil',
          'nameEN': 'Civil Registry',
          'children': [
            {'name': 'Nacimientos', 'nameEN': 'Births'},
          ],
        },
      ];
      expect(localizedCategoryDisplayNamesOf(tree), {'2': 'Registro Civil'});
    });

    test('the label field is the display name when the tree carries one', () {
      final tree = <dynamic>[
        {
          'catKey': '2',
          'label': 'Registro Civil',
          'name': 'legacy-name',
          'nameEN': 'Civil Registry',
        },
      ];
      expect(localizedCategoryDisplayNamesOf(tree)['2'], 'Registro Civil');
    });

    test('a service row names no category', () {
      // The tree's children are services: their `_key` is a service key,
      // never a category key — a service must not be reachable through
      // the category read.
      final tree = <dynamic>[
        {
          'catKey': '2',
          'name': 'Registro Civil',
          'nameEN': 'Civil Registry',
          'children': [
            {'_key': 'svc-1', 'name': 'Nacimientos', 'nameEN': 'Births'},
          ],
        },
      ];
      expect(
        localizedCategoryDisplayNamesOf(tree).containsKey('svc-1'),
        isFalse,
      );
    });

    test('the first category wins when two share a key', () {
      final tree = <dynamic>[
        {'catKey': '2', 'name': 'Primero', 'nameEN': 'Civil Registry'},
        {'catKey': '2', 'name': 'Segundo', 'nameEN': 'Civil Registry'},
      ];
      expect(localizedCategoryDisplayNamesOf(tree)['2'], 'Primero');
    });

    test('a category with no display name is skipped', () {
      final tree = <dynamic>[
        {'catKey': '2', 'name': null},
        {'catKey': '2'},
      ];
      expect(localizedCategoryDisplayNamesOf(tree), isEmpty);
    });

    test('a category with no key is skipped', () {
      final tree = <dynamic>[
        {'name': 'Sin clave'},
        {'catKey': '', 'name': 'Sin clave'},
      ];
      expect(localizedCategoryDisplayNamesOf(tree), isEmpty);
    });

    test('a non-map entry is skipped', () {
      final tree = <dynamic>[
        'stray',
        {'catKey': '2', 'name': 'Registro Civil'},
      ];
      expect(localizedCategoryDisplayNamesOf(tree)['2'], 'Registro Civil');
    });
  });

  group('restoredScopeTitleFollowsLocale', () {
    test('a restored scope with a category key follows the locale', () {
      expect(
        restoredScopeTitleFollowsLocale(
          fromSelection: false,
          activeIdentity: null,
          categoryKey: '2',
        ),
        isTrue,
      );
    });

    test('a live selection is the join rule, not this one', () {
      expect(
        restoredScopeTitleFollowsLocale(
          fromSelection: true,
          activeIdentity: null,
          categoryKey: '2',
        ),
        isFalse,
      );
    });

    test('a Quick Help scope is re-titled by the config, by id', () {
      expect(
        restoredScopeTitleFollowsLocale(
          fromSelection: false,
          activeIdentity: 'births-id',
          categoryKey: '2',
        ),
        isFalse,
      );
    });

    test('no category names nothing', () {
      expect(
        restoredScopeTitleFollowsLocale(
          fromSelection: false,
          activeIdentity: null,
          categoryKey: null,
        ),
        isFalse,
      );
    });

    test('an empty category key names nothing', () {
      expect(
        restoredScopeTitleFollowsLocale(
          fromSelection: false,
          activeIdentity: null,
          categoryKey: '',
        ),
        isFalse,
      );
    });
  });

  group('sidebarScopeTitleFor', () {
    test('joins the localized names in the stored label order', () {
      expect(
        sidebarScopeTitleFor(
          ['Births', 'Marriages'],
          {'Births': 'Nacimientos', 'Marriages': 'Matrimonios'},
        ),
        'Nacimientos, Matrimonios',
      );
    });

    test('a single label joins without a separator', () {
      expect(
        sidebarScopeTitleFor(['Births'], {'Births': 'Nacimientos'}),
        'Nacimientos',
      );
    });

    test('null when a stored label is missing from the localized tree', () {
      expect(
        sidebarScopeTitleFor(['Births', 'Gone'], {'Births': 'Nacimientos'}),
        isNull,
      );
    });

    test('null when the localized display is empty', () {
      expect(sidebarScopeTitleFor(['Births'], {'Births': ''}), isNull);
    });

    test('null for an empty label list', () {
      expect(
        sidebarScopeTitleFor(const <String>[], {'Births': 'Nacimientos'}),
        isNull,
      );
    });
  });

  group('sidebarTitleCaptureMatchesSelection', () {
    final labels = ['Births'];
    test('the identical selection still matches', () {
      expect(
        sidebarTitleCaptureMatchesSelection(
          capturedLabels: labels,
          capturedCount: 1,
          labels: ['Births'],
          count: 1,
          fromSelection: true,
          activeIdentity: null,
        ),
        isTrue,
      );
    });

    test('a changed label list does not match', () {
      expect(
        sidebarTitleCaptureMatchesSelection(
          capturedLabels: labels,
          capturedCount: 1,
          labels: ['Marriages'],
          count: 1,
          fromSelection: true,
          activeIdentity: null,
        ),
        isFalse,
      );
    });

    test('a grown count does not match even when the labels do', () {
      // The unnamed pick: the labels list is untouched but the scope
      // grew — the join would show a scope narrower than the query's.
      expect(
        sidebarTitleCaptureMatchesSelection(
          capturedLabels: labels,
          capturedCount: 1,
          labels: ['Births'],
          count: 2,
          fromSelection: true,
          activeIdentity: null,
        ),
        isFalse,
      );
    });

    test('a restored scope does not match', () {
      // A restore mid-flight carries the SAME labels and count the fetch
      // captured — only the live-selection flag tells the two apart.
      expect(
        sidebarTitleCaptureMatchesSelection(
          capturedLabels: labels,
          capturedCount: 1,
          labels: ['Births'],
          count: 1,
          fromSelection: false,
          activeIdentity: null,
        ),
        isFalse,
      );
    });

    test('a button scope does not match', () {
      expect(
        sidebarTitleCaptureMatchesSelection(
          capturedLabels: labels,
          capturedCount: 1,
          labels: ['Births'],
          count: 1,
          fromSelection: true,
          activeIdentity: 'btn-1',
        ),
        isFalse,
      );
    });
  });

  group('sidebarTitleFollowsLocale', () {
    test('a live selection whose every pick carries a label follows', () {
      expect(
        sidebarTitleFollowsLocale(
          fromSelection: true,
          activeIdentity: null,
          serviceCount: 2,
          serviceLabelsEn: const ['Births', 'Marriages'],
        ),
        isTrue,
      );
    });

    test('a restored scope does not follow', () {
      expect(
        sidebarTitleFollowsLocale(
          fromSelection: false,
          activeIdentity: null,
          serviceCount: 1,
          serviceLabelsEn: const ['Births'],
        ),
        isFalse,
      );
    });

    test('an active button scope does not follow', () {
      expect(
        sidebarTitleFollowsLocale(
          fromSelection: true,
          activeIdentity: 'btn-1',
          serviceCount: 1,
          serviceLabelsEn: const ['Births'],
        ),
        isFalse,
      );
    });

    test('a selection with an unnamed pick does not follow', () {
      expect(
        sidebarTitleFollowsLocale(
          fromSelection: true,
          activeIdentity: null,
          serviceCount: 2,
          serviceLabelsEn: const ['Births'],
        ),
        isFalse,
      );
    });

    test('no selection does not follow', () {
      expect(
        sidebarTitleFollowsLocale(
          fromSelection: true,
          activeIdentity: null,
          serviceCount: 0,
          serviceLabelsEn: const <String>[],
        ),
        isFalse,
      );
    });
  });

  /// The labels a scoped card names: each element in the web's form.
  group('quickHelpServiceLabelsOf', () {
    test('a numeric label renders in the web number form', () {
      // The web renders a numeric service label as '5' (its array join
      // stringifies with String()); a raw Dart toString would render
      // '5.0' — a divergence only a malformed configuration produces.
      expect(
        quickHelpServiceLabelsOf(<String, dynamic>{
          'serviceLabels': <dynamic>[5.0],
        }),
        ['5'],
      );
    });
  });
}

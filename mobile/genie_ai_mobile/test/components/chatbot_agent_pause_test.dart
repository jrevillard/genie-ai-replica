import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/components/chat/chatbot_component.dart';
import 'package:http/http.dart' as http;

import '../helpers/chatbot_harness.dart';

// The agent pause card's mobile contract (the web card's Key twin): the
// `agent_pause` frame renders the turn's pause card in the paused turn's
// own bubble — the items carry their LABELS (the raw argument summary is
// the secondary detail, never the primary label), the options render as
// buttons, an approval pause offers approve/decline. A tap POSTs the
// decision to the turn's endpoint and the resumed run's SSE stream
// consumes exactly like a new answer. The pause is live-SSE state only:
// nothing of it persists onto a conversation. Every locator is a declared
// ValueKey handle.

/// The agent_pause frame the wire carries (the BFF's camelCase envelope,
/// the core's snake_case items inside).
const Map<String, dynamic> approvalPauseFrame = {
  'type': 'agent_pause',
  'version': 1,
  'pauseId': 'p-approval-1',
  'kind': 'approval',
  'items': [
    {
      'tool': 'book_slot',
      'label': 'Book the slot: Tue 10:00',
      'argument_summary': '{"slot_id":"tue-1000","attendees":2}',
      'risk': 'write',
    },
  ],
  'mintedAt': 1764300000.5,
  'lifetimeS': 3600,
};

const Map<String, dynamic> inputPauseFrame = {
  'type': 'agent_pause',
  'version': 1,
  'pauseId': 'p-input-1',
  'kind': 'input',
  'items': [
    {
      'tool': 'book_slot',
      'label': 'Pick a slot',
      'argument_summary': '{"date":"near-future"}',
    },
  ],
  'options': ['Tue 10:00', 'Wed 14:00'],
  'mintedAt': 1764300000.0,
  'lifetimeS': 3600,
};

Uint8List _frames(List<Map<String, dynamic>> frames) => Uint8List.fromList(
  utf8.encode(frames.map((f) => 'data: ${jsonEncode(f)}\n\n').join()),
);

Map<String, dynamic> _userOf(
  List<Map<String, dynamic>> messages,
  String content,
) => messages.firstWhere((m) => m['role'] == 'user' && m['content'] == content);

/// The pause mock: the question's stream ends paused (the agent_pause
/// frame then the terminal frames); the decision endpoint captures its
/// request and answers with the resumed run's SSE stream — chunks then a
/// done, exactly the shape a new answer's stream has.
class _PauseMockClient extends QuickHelpTreeMockClient {
  _PauseMockClient(super.tree);

  /// The decision path of every POST the card fired, in order.
  final List<String> decisionPaths = [];

  /// The `decision` map of every POST body, in order.
  final List<Map<String, dynamic>> decisionBodies = [];

  /// Every question-stream POST body, in order.
  final List<Map<String, dynamic>> questionBodies = [];

  http.StreamedResponse _sse(Uint8List bytes) => http.StreamedResponse(
    http.ByteStream.fromBytes(bytes),
    200,
    headers: {'content-type': 'text/event-stream'},
  );

  /// The decision's ANSWER — the resumed run's SSE stream. The override
  /// point for mocks that hold the answer back (the in-flight-window
  /// mock); the capture below stays single-sourced.
  http.StreamedResponse decisionResponse() => _sse(
    _frames([
      {'type': 'chunk', 'content': 'Booked. '},
      {'type': 'chunk', 'content': 'Confirmed.'},
      {'type': 'done', 'queryId': 'q-resume-1'},
    ]),
  );

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final path = request.url.path;
    if (path.endsWith('/api/queries/stream')) {
      final raw = (request as http.Request).body;
      if (raw.isNotEmpty) {
        questionBodies.add(jsonDecode(raw) as Map<String, dynamic>);
      }
      return _sse(
        _frames([
          approvalPauseFrame,
          {'type': 'done', 'queryId': 'q-pause-1'},
        ]),
      );
    }
    // The EXACT production path, not a substring: the decision endpoint is
    // served at /api/queries (the query router's mount) — a client that
    // builds a different prefix must MISS this mock and fail the suite, the
    // way it misses the endpoint in production (a loose contains() here let
    // a wrong-prefix POST pass green while every real tap answered 404).
    final decisionMatch = RegExp(
      r'^/api/queries/[^/]+/agent-pause/[^/]+/decision$',
    ).firstMatch(path);
    if (decisionMatch != null) {
      decisionPaths.add(path);
      decisionBodies.add(
        (jsonDecode((request as http.Request).body)
                as Map<String, dynamic>)['decision']
            as Map<String, dynamic>,
      );
      return decisionResponse();
    }
    return super.send(request);
  }
}

/// The ONE override that plays [frames] on the question path: the mocks
/// that take a frames list mix it in, so the stream mechanics (path
/// predicate + response shape) are defined once for them.
mixin _PlaysQuestionFrames on _PauseMockClient {
  List<Map<String, dynamic>> get frames;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return _sse(_frames(frames));
    }
    return super.send(request);
  }
}

/// A stream that emits [frames] on the question path: the input-pause and
/// malformed-pause tests vary only the frame sequence.
class _FramesPauseMockClient extends _PauseMockClient
    with _PlaysQuestionFrames {
  _FramesPauseMockClient(super.tree, this.frames);

  @override
  final List<Map<String, dynamic>> frames;
}

/// The pause mock that also plays the SAVE side: every messages-post
/// body is captured — the wire the save uploads, the record this suite's
/// reload-posture pin reads.
class _SavingPauseMockClient extends _PauseMockClient {
  _SavingPauseMockClient(super.tree);

  final List<Map<String, dynamic>> savedMessageBodies = [];
  int conversationPosts = 0;

  /// How many conversation-create POSTs arrived.
  int createdConversations = 0;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'POST' &&
        request.url.path.endsWith('/api/chat/conversations')) {
      conversationPosts++;
      createdConversations++;
      return httpResponseJson(<String, dynamic>{'_key': 'conv-save'}, 200);
    }
    if (request.method == 'POST' &&
        request.url.path.contains('/api/chat/conversations/') &&
        request.url.path.endsWith('/messages')) {
      savedMessageBodies.add(
        jsonDecode(utf8.decode((request as http.Request).bodyBytes))
            as Map<String, dynamic>,
      );
      return httpResponseJson(<String, dynamic>{'_id': 'm-saved'}, 200);
    }
    return super.send(request);
  }
}

/// The save-side mock whose resumed decision stream settles interrupted:
/// the answered turn's question and partial answer save together.
class _InterruptedSavingPauseMockClient extends _SavingPauseMockClient {
  _InterruptedSavingPauseMockClient(super.tree);

  @override
  http.StreamedResponse decisionResponse() => _sse(
    _frames([
      {'type': 'chunk', 'content': 'Partial resumed answer.'},
      {
        'type': 'metadata',
        'source_documents': <dynamic>[],
        'confidence_score': 0.5,
        'is_grounded': true,
        'answer_interrupted': true,
      },
      {'type': 'done', 'queryId': 'q-resumed-interrupted'},
    ]),
  );
}

/// The saving mock that plays a chosen question stream: the save capture
/// of [_SavingPauseMockClient] over the frame sequence a test needs.
class _SavingFramesMockClient extends _SavingPauseMockClient
    with _PlaysQuestionFrames {
  _SavingFramesMockClient(super.tree, this.frames);

  @override
  final List<Map<String, dynamic>> frames;
}

/// The hang-gate the in-flight-decision windows hold the turn on: the
/// decision route answers only when [releaseDecision] replays the
/// resumed-run fixture. Decision capture stays with the base class.
mixin _HangingDecisionGate on _PauseMockClient {
  Completer<http.StreamedResponse>? _gate;

  void releaseDecision() {
    _gate?.complete(
      _sse(
        _frames([
          {'type': 'chunk', 'content': 'Booked. '},
          {'type': 'chunk', 'content': 'Confirmed.'},
          {'type': 'done', 'queryId': 'q-resume-1'},
        ]),
      ),
    );
  }

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (RegExp(
          r'^/api/queries/[^/]+/agent-pause/[^/]+/decision$',
        ).firstMatch(request.url.path) !=
        null) {
      _gate = Completer<http.StreamedResponse>();
      return _gate!.future;
    }
    return super.send(request);
  }
}

class _HangingDecisionMockClient extends _PauseMockClient
    with _HangingDecisionGate {
  _HangingDecisionMockClient(super.tree);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (RegExp(
          r'^/api/queries/[^/]+/agent-pause/[^/]+/decision$',
        ).firstMatch(request.url.path) !=
        null) {
      decisionPaths.add(request.url.path);
      decisionBodies.add(
        (jsonDecode((request as http.Request).body)
                as Map<String, dynamic>)['decision']
            as Map<String, dynamic>,
      );
    }
    return super.send(request);
  }
}

/// The mock whose decision POST is accepted but whose resumed run ends on
/// an in-stream error frame carrying `code: AGENT_RESUME_REFUSED`: the
/// frame must end the turn like any error frame — the dismissed card stays
/// dismissed (no server writes this marker anymore; the endpoints'
/// refusals arrive as the decision POST's own non-200 answers, which the
/// caller's refusal policy handles).
class _RefusedResumeMockClient extends _PauseMockClient {
  _RefusedResumeMockClient(super.tree);

  @override
  http.StreamedResponse decisionResponse() => _sse(
    _frames([
      {
        'type': 'error',
        'code': 'AGENT_RESUME_REFUSED',
        'message': 'the pause path is not served by this deployment',
      },
    ]),
  );
}

/// The mock whose decision POST answers the store's already-decided
/// refusal: a decision LANDED server side (the retried send after a
/// timed-out one, or the double-tap that raced the disabled pair), so
/// the winning decision owns the turn — no retry can change it — and
/// the card stays carrying the server's reason as the turn's visible
/// trace.
class _AlreadyDecidedMockClient extends _PauseMockClient {
  _AlreadyDecidedMockClient(super.tree);

  @override
  http.StreamedResponse decisionResponse() =>
      httpResponseJson(<String, dynamic>{
        'error': 'PAUSE_ALREADY_DECIDED',
        'message': 'this pause was already decided — single use',
      }, 409);
}

/// The mock whose decision POST answers non-200 headers and then stalls
/// the refusal body forever: the body read must carry the send's own
/// bound, or the deciding window re-wedges past the send timeout.
class _StallingRefusalMockClient extends _PauseMockClient {
  _StallingRefusalMockClient(super.tree);

  final StreamController<List<int>> _body = StreamController<List<int>>();

  void closeBody() {
    _body.close();
  }

  @override
  http.StreamedResponse decisionResponse() =>
      http.StreamedResponse(_body.stream, 409);
}

/// The mock whose resumed run's stream opens and then dies mid-answer:
/// the ordinary transport failure after the acceptance — the card is
/// already gone and stays gone, and the chunk that landed before the
/// death stays on screen.
http.StreamedResponse _dyingDecisionResponse() => http.StreamedResponse(
  http.ByteStream(() async* {
    yield _frames([
      {'type': 'chunk', 'content': 'Booked. '},
    ]);
    throw http.ClientException('the connection died mid-answer');
  }()),
  200,
  headers: {'content-type': 'text/event-stream'},
);

class _DyingResumeMockClient extends _PauseMockClient {
  _DyingResumeMockClient(super.tree);

  @override
  http.StreamedResponse decisionResponse() => _dyingDecisionResponse();
}

/// The mock whose first question stream pauses, whose second question
/// stream answers normally, and whose later question streams retry: the
/// older paused turn decided after a newer question was sent.
class _NewerTurnAfterPauseMockClient extends _PauseMockClient {
  _NewerTurnAfterPauseMockClient(super.tree);

  final List<String> rawQuestionBodies = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      rawQuestionBodies.add((request as http.Request).body);
      if (rawQuestionBodies.length == 1) return super.send(request);
      if (rawQuestionBodies.length == 2) {
        return _sse(
          _frames([
            {'type': 'chunk', 'content': 'Second answer.'},
            {'type': 'done', 'queryId': 'q-2'},
          ]),
        );
      }
      return _sse(
        _frames([
          {'type': 'chunk', 'content': 'Retried answer.'},
          {'type': 'done', 'queryId': 'q-3'},
        ]),
      );
    }
    return super.send(request);
  }
}

/// The mock whose decision resumed stream dies after a newer question
/// was sent.
class _DyingDecisionAfterNewerTurnMockClient
    extends _NewerTurnAfterPauseMockClient {
  _DyingDecisionAfterNewerTurnMockClient(super.tree);

  @override
  http.StreamedResponse decisionResponse() => _dyingDecisionResponse();
}

/// The successful-resume mock: the decision resumes to a normal answer
/// after a newer question was sent.
class _SuccessfulResumeAfterNewerTurnMockClient
    extends _NewerTurnAfterPauseMockClient {
  _SuccessfulResumeAfterNewerTurnMockClient(super.tree);
}

/// The chained-pause mock: the first decision resumes into a second
/// pause (a new card on the resumed placeholder), the second decision's
/// resumed stream dies after a newer question was sent.
class _ChainedPauseThenFailMockClient
    extends _DyingDecisionAfterNewerTurnMockClient {
  _ChainedPauseThenFailMockClient(super.tree);

  int decisions = 0;

  @override
  http.StreamedResponse decisionResponse() {
    decisions++;
    if (decisions == 1) {
      return _sse(
        _frames([
          approvalPauseFrame,
          {'type': 'done', 'queryId': 'q-pause-2'},
        ]),
      );
    }
    return super.decisionResponse();
  }
}

/// The mock whose QUESTION stream never opens: the open carries the
/// question send's own budget (the web idle watch's), not the decision
/// POST's tight one — a slow-but-alive backend must not fail the
/// question early.
class _HangingQuestionMockClient extends QuickHelpTreeMockClient {
  _HangingQuestionMockClient(super.tree);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return Completer<http.StreamedResponse>().future;
    }
    return super.send(request);
  }
}

/// The hanging-decision mock that also counts the QUESTION stream POSTs,
/// so the deciding-window send guard can pin that no question interleaves.
class _CountingPauseMockClient extends _HangingDecisionMockClient {
  _CountingPauseMockClient(super.tree);

  int questionStreams = 0;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      questionStreams++;
    }
    return super.send(request);
  }
}

/// The mock whose done frame carries NO queryId — the malformed-terminal
/// defense: the card still renders (the pause frame arrived) but no
/// decision can name its turn.
class _NoQueryIdPauseMockClient extends _PauseMockClient {
  _NoQueryIdPauseMockClient(super.tree);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return _sse(
        _frames([
          approvalPauseFrame,
          const {'type': 'done'},
        ]),
      );
    }
    return super.send(request);
  }
}

/// The mock whose question stream carries an ID-LESS pause frame: the
/// malformed-agent shape the decision endpoints can never serve (they are
/// keyed by the pause id). #2944's mobile twin: no card mounts (#2933)
/// and the turn ends errored with the generic caption — never a silent
/// partial answer.
class _IdlessPauseMockClient extends _PauseMockClient {
  _IdlessPauseMockClient(super.tree);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return _sse(
        _frames([
          {...approvalPauseFrame, 'pauseId': null},
          {'type': 'done', 'queryId': 'q-pause-1'},
        ]),
      );
    }
    return super.send(request);
  }
}

/// The mock whose question stream carries a WHITESPACE-only pause id: the
/// mangled id that still passes a bare string check but names no pause any
/// endpoint can serve (the web twin's whitespace case).
class _WhitespacePauseMockClient extends _PauseMockClient {
  _WhitespacePauseMockClient(super.tree);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return _sse(
        _frames([
          {...approvalPauseFrame, 'pauseId': '   '},
          {'type': 'done', 'queryId': 'q-pause-1'},
        ]),
      );
    }
    return super.send(request);
  }
}

/// The mock whose question stream carries a DECIDABLE pause frame and
/// then an id-less one: the second frame fails the turn before the
/// terminal, so the earlier frame's card never stamps (an interrupted
/// turn keeps no decidable surface — the web twin's second test).
class _DecidableThenIdlessMockClient extends _PauseMockClient {
  _DecidableThenIdlessMockClient(super.tree);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith('/api/queries/stream')) {
      return _sse(
        _frames([
          approvalPauseFrame,
          {...approvalPauseFrame, 'pauseId': null},
          {'type': 'done', 'queryId': 'q-pause-1'},
        ]),
      );
    }
    return super.send(request);
  }
}

/// The ElevatedButton a DsButton renders, read through the declared
/// handles: the card's button handle wraps the DS handle.
ElevatedButton pauseButtonOf(WidgetTester tester, String handle) =>
    tester.widget<ElevatedButton>(
      find.descendant(
        of: find.byKey(ValueKey(handle)),
        matching: find.byKey(const ValueKey('ds-button')),
      ),
    );

void main() {
  final tree = quickHelpTreeFixture();

  late Uint8List config;
  setUpAll(() async {
    config = await chatbotConfigBytesWithButtons(const [
      {
        'title': {'en': 'Births Card'},
        'category': '2',
        'serviceLabels': ['Births'],
      },
    ]);
  });

  setUp(resetChatbotTestState);
  tearDown(resetChatbotTestState);

  /// Mounts the chatbot on the [mock]'s question stream — paused or not:
  /// the question is sent, the mock's frames play, the turn finalizes.
  /// Returns nothing. [chatKey] captures the component state for the
  /// tests that assert on the settled message records.
  Future<void> mountPaused(
    WidgetTester tester,
    _PauseMockClient mock, {
    GlobalKey<ChatBotComponentState>? chatKey,
  }) async {
    // The phone surface: the composer's send control is tappable at the
    // phone-sized viewport (the activity suite's pattern).
    usePhoneSurface(tester);
    mockChatbotConfigAsset(tester, config);
    await pumpChatBot(
      tester,
      mock,
      chatKey: chatKey,
      httpClient: mock,
      streamBaseUrl: 'http://mock',
    );
    await tester.tap(find.text('Births Card'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).first, 'book a slot');
    await tester.tap(find.byIcon(Icons.send));
    await tester.pumpAndSettle();
  }

  testWidgets(
    'the agent_pause frame renders the approval card: label primary, summary secondary, approve/decline',
    (tester) async {
      final mock = _PauseMockClient(tree);
      await mountPaused(tester, mock);

      expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);
      // The item's LABEL is the primary text of the row.
      expect(find.text('Book the slot: Tue 10:00'), findsOneWidget);
      // The bounded summary renders as the secondary detail.
      expect(find.textContaining('{"slot_id":"tue-1000"'), findsOneWidget);
      // The approval pair, under their declared handles.
      expect(find.byKey(const ValueKey('agent_pause_approve')), findsOneWidget);
      expect(find.byKey(const ValueKey('agent_pause_decline')), findsOneWidget);
      // An approval pause names no options: no option buttons render.
      expect(find.byKey(const ValueKey('agent_pause_option_0')), findsNothing);
    },
  );

  testWidgets('a pause frame without a pause id mounts no card (#2933)', (
    tester,
  ) async {
    // Every control of such a card is disabled forever with no message:
    // the turn keeps its truncated answer instead.
    final idless = Map<String, dynamic>.from(approvalPauseFrame)
      ..remove('pauseId');
    await mountPaused(
      tester,
      _FramesPauseMockClient(tree, [
        idless,
        {'type': 'done', 'queryId': 'q-pause-1'},
      ]),
    );
    expect(find.byKey(const ValueKey('agent_pause_card')), findsNothing);
  });

  testWidgets(
    'an input pause renders its options as buttons and no approve/decline pair',
    (tester) async {
      final mock = _FramesPauseMockClient(tree, [
        inputPauseFrame,
        {'type': 'done', 'queryId': 'q-pause-1'},
      ]);
      await mountPaused(tester, mock);

      expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);
      expect(
        find.byKey(const ValueKey('agent_pause_option_0')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('agent_pause_option_1')),
        findsOneWidget,
      );
      expect(find.text('Tue 10:00'), findsOneWidget);
      expect(find.text('Wed 14:00'), findsOneWidget);
      expect(find.byKey(const ValueKey('agent_pause_approve')), findsNothing);
      expect(find.byKey(const ValueKey('agent_pause_decline')), findsNothing);
    },
  );

  testWidgets(
    'an id-less pause frame mounts no card and ends the turn errored (#2944)',
    (tester) async {
      // Production behavior flipped red: the id-less frame used to stamp
      // a card whose every control is permanently dead (#2933) while the
      // stream's done finalized the turn as a normal completion — a
      // truncated partial answer with no error anywhere (#2944).
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _IdlessPauseMockClient(tree);
      await mountPaused(tester, mock, chatKey: chatKey);

      // No card: the pause is undecidable from this client forever.
      expect(find.byKey(const ValueKey('agent_pause_card')), findsNothing);
      // The turn settled as errored, with the generic caption — the same
      // vocabulary a transport failure renders — and no decidable pause
      // record on the message.
      final answer = chatKey.currentState!.messages
          .where((m) => m['role'] == 'assistant')
          .last;
      expect(answer['isError'], isTrue);
      expect(answer['errorKey'], 'chatbot.processingError');
      expect(answer['agentPause'], isNull);
      expect(
        find.textContaining('Error processing your request'),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'a whitespace-only pause id is undecidable too: no card, errored turn',
    (tester) async {
      // " " strings through the decision endpoints as %20 and serves
      // nothing: the same dead surface a missing id would mount (the web
      // twin's whitespace case).
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _WhitespacePauseMockClient(tree);
      await mountPaused(tester, mock, chatKey: chatKey);

      expect(find.byKey(const ValueKey('agent_pause_card')), findsNothing);
      final answer = chatKey.currentState!.messages
          .where((m) => m['role'] == 'assistant')
          .last;
      expect(answer['isError'], isTrue);
      expect(answer['errorKey'], 'chatbot.processingError');
      expect(answer['agentPause'], isNull);
    },
  );

  testWidgets(
    'a decidable pause frame followed by an id-less one ends the turn errored with no card',
    (tester) async {
      // The web twin's second shape: the id-less frame fails the turn
      // (the finalize never runs), so the decidable card an earlier frame
      // captured must never stamp beside the error state.
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _DecidableThenIdlessMockClient(tree);
      await mountPaused(tester, mock, chatKey: chatKey);

      expect(find.byKey(const ValueKey('agent_pause_card')), findsNothing);
      final answer = chatKey.currentState!.messages
          .where((m) => m['role'] == 'assistant')
          .last;
      expect(answer['isError'], isTrue);
      expect(answer['errorKey'], 'chatbot.processingError');
      expect(answer['agentPause'], isNull);
    },
  );

  testWidgets(
    'tapping approve posts the decision to the turn endpoint and the resumed stream renders like a new answer',
    (tester) async {
      final mock = _PauseMockClient(tree);
      await mountPaused(tester, mock);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();

      // The decision hit the turn's endpoint with the pinned body.
      expect(
        mock.decisionPaths.single,
        '/api/queries/q-pause-1/agent-pause/p-approval-1/decision',
      );
      expect(mock.decisionBodies.single, {'call_index': 0, 'approve': true});

      // The card is gone (single use) and the resumed run's stream
      // consumed exactly like a new answer: a new bot bubble with the
      // streamed text.
      expect(find.byKey(const ValueKey('agent_pause_card')), findsNothing);
      expect(find.textContaining('Booked. Confirmed.'), findsOneWidget);
    },
  );

  testWidgets('the decision URL carries the trimmed ids the guard validated', (
    tester,
  ) async {
    // The guard accepts a padded id (non-blank after trim): the URL must
    // carry the SAME trimmed id, not the raw one as %20-padded text.
    final mock = _FramesPauseMockClient(tree, [
      {...approvalPauseFrame, 'pauseId': ' p-approval-1 '},
      {'type': 'done', 'queryId': ' q-pause-1 '},
    ]);
    await mountPaused(tester, mock);

    await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
    await tester.pumpAndSettle();

    expect(
      mock.decisionPaths.single,
      '/api/queries/q-pause-1/agent-pause/p-approval-1/decision',
    );
  });

  testWidgets('a whitespace-only query id leaves the decision pair disabled', (
    tester,
  ) async {
    // The strictness the trim added: '   ' is no id a decision can be
    // keyed by (the old isNotEmpty accepted it and produced a
    // %-encoded-whitespace URL), so the card mounts but its pair stays
    // disabled — pinning the case a revert to isNotEmpty would re-enable.
    final mock = _FramesPauseMockClient(tree, [
      {...approvalPauseFrame, 'pauseId': ' p-approval-1 '},
      {'type': 'done', 'queryId': '   '},
    ]);
    await mountPaused(tester, mock);

    expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);
    expect(pauseButtonOf(tester, 'agent_pause_approve').onPressed, isNull);
    expect(pauseButtonOf(tester, 'agent_pause_decline').onPressed, isNull);
  });

  testWidgets('tapping decline posts approve false', (tester) async {
    final mock = _PauseMockClient(tree);
    await mountPaused(tester, mock);

    await tester.tap(find.byKey(const ValueKey('agent_pause_decline')));
    await tester.pumpAndSettle();

    expect(mock.decisionBodies.single, {'call_index': 0, 'approve': false});
  });

  testWidgets('tapping an option posts the chosen option', (tester) async {
    final mock = _FramesPauseMockClient(tree, [
      inputPauseFrame,
      {'type': 'done', 'queryId': 'q-pause-1'},
    ]);
    await mountPaused(tester, mock);

    await tester.tap(find.byKey(const ValueKey('agent_pause_option_1')));
    await tester.pumpAndSettle();

    expect(
      mock.decisionPaths.single,
      '/api/queries/q-pause-1/agent-pause/p-input-1/decision',
    );
    expect(mock.decisionBodies.single, {
      'call_index': 0,
      'chosen_option': 'Wed 14:00',
    });
  });

  testWidgets(
    'the decision controls disable while the decision POST is in flight — one POST, no second decision',
    (tester) async {
      final mock = _HangingDecisionMockClient(tree);
      await mountPaused(tester, mock);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pump();

      // The in-flight window: the pair is disabled on the rendered frame.
      expect(pauseButtonOf(tester, 'agent_pause_approve').onPressed, isNull);
      expect(pauseButtonOf(tester, 'agent_pause_decline').onPressed, isNull);

      // A second tap cannot re-enter: the disabled pair absorbs it.
      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pump();

      mock.releaseDecision();
      await tester.pumpAndSettle();

      expect(mock.decisionPaths, hasLength(1));
      expect(find.byKey(const ValueKey('agent_pause_card')), findsNothing);
      expect(find.textContaining('Booked. Confirmed.'), findsOneWidget);
    },
  );

  testWidgets(
    'a malformed pause turn (no queryId on done) renders the pair disabled — no decision POST',
    (tester) async {
      final mock = _NoQueryIdPauseMockClient(tree);
      await mountPaused(tester, mock);

      expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);
      expect(pauseButtonOf(tester, 'agent_pause_approve').onPressed, isNull);
      expect(pauseButtonOf(tester, 'agent_pause_decline').onPressed, isNull);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();
      expect(mock.decisionPaths, isEmpty);
    },
  );

  testWidgets(
    'an in-stream error frame carrying AGENT_RESUME_REFUSED ends the turn — the card does not come back',
    (tester) async {
      // The single-use fact lives in the agent's store: no server relays a
      // resume refusal as an in-stream frame anymore. The frame, whatever
      // its code, must end the turn like any error frame — the dismissed
      // card stays dismissed, and no retry POST fires itself.
      final mock = _RefusedResumeMockClient(tree);
      await mountPaused(tester, mock);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();

      expect(find.byKey(const ValueKey('agent_pause_card')), findsNothing);
      expect(find.byKey(const ValueKey('agent_pause_refusal')), findsNothing);
      // The frame's prose is the errored turn's visible reason: the turn is
      // marked errored instead of reading as a completed "No response".
      expect(
        find.text('the pause path is not served by this deployment'),
        findsOneWidget,
      );
      expect(mock.decisionPaths, hasLength(1));
    },
  );

  testWidgets(
    'a decision POST that never answers re-arms the controls when the send times out',
    (tester) async {
      // A hung connection must not pin the deciding window forever: the
      // opener's send carries a timeout, the failure surfaces, and the
      // finally re-arms the pair — the pause stays decidable for the rest
      // of the session. Bounded pumps only: the decision POST's own
      // future never completes, so a settle-driven wait would never
      // return (and a NotificationService subscription must not be
      // opened here — a stream subscription opened against the static
      // controller inside the test's FakeAsync zone pins the harness's
      // own teardown past the test's end).
      final mock = _HangingDecisionMockClient(tree);
      await mountPaused(tester, mock);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pump();

      // In flight: the pair is disabled.
      expect(pauseButtonOf(tester, 'agent_pause_approve').onPressed, isNull);

      // Past the opener's send timeout: the send failed and the controls
      // re-armed — the pause is decidable again.
      await tester.pump(const Duration(seconds: 16));
      await tester.pump();

      expect(pauseButtonOf(tester, 'agent_pause_approve').onPressed, isNotNull);
      expect(pauseButtonOf(tester, 'agent_pause_decline').onPressed, isNotNull);
      // The never-answered POST was sent exactly once — no retry fired,
      // and no resumed answer arrived behind the timed-out send.
      expect(mock.decisionPaths, hasLength(1));
      expect(find.textContaining('Booked.'), findsNothing);
    },
  );

  testWidgets(
    'an already-decided refusal stamps its reason on the card that stays',
    (tester) async {
      // A retried send after a timed-out one (or the double-tap that
      // raced the disabled pair) answers 409 PAUSE_ALREADY_DECIDED: a
      // decision LANDED and no retry can change it. In the retried-send
      // flow the winning decision's answer may never render anywhere
      // (it streamed into the abandoned first connection), so the card
      // STAYS as the visible trace of the turn's outcome, carrying the
      // server's reason — a further tap re-answers with the same
      // visible refusal.
      final mock = _AlreadyDecidedMockClient(tree);
      await mountPaused(tester, mock);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();

      expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);
      expect(find.byKey(const ValueKey('agent_pause_refusal')), findsOneWidget);
      expect(
        find.text('this pause was already decided — single use'),
        findsOneWidget,
      );
      expect(mock.decisionPaths, hasLength(1));
    },
  );

  testWidgets(
    'a refusal body that stalls past the send bound re-arms the controls too',
    (tester) async {
      // The send's timeout bounds the OPEN, but a server that flushes
      // non-200 headers and then stalls the BODY holds the deciding
      // window through the refusal-body read. The read carries the same
      // bound: past it the failure surfaces and the pair re-arms.
      final mock = _StallingRefusalMockClient(tree);
      await mountPaused(tester, mock);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pump();

      expect(pauseButtonOf(tester, 'agent_pause_approve').onPressed, isNull);

      await tester.pump(const Duration(seconds: 16));
      await tester.pump();

      expect(pauseButtonOf(tester, 'agent_pause_approve').onPressed, isNotNull);
      expect(mock.decisionPaths, hasLength(1));

      // The stalled body's stream must settle for the harness: a
      // subscription that never closes pins the test's own teardown.
      mock.closeBody();
      await tester.pump();
    },
  );

  testWidgets(
    'a failed resumed decision marks the paused turn question, not a newer one',
    (tester) async {
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _DyingDecisionAfterNewerTurnMockClient(tree);
      await mountPaused(tester, mock, chatKey: chatKey);

      await tester.enterText(find.byType(TextField).first, 'newer question');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pumpAndSettle();
      expect(mock.rawQuestionBodies, hasLength(2));

      // The follow-up context excludes the paused exchange (question and
      // its paused assistant), keeping only the newer question.
      final second =
          jsonDecode(mock.rawQuestionBodies[1]) as Map<String, dynamic>;
      final contextMessages = second['messages'] as List<dynamic>;
      expect(contextMessages, hasLength(1));
      expect(contextMessages.single['content'], 'newer question');

      // The chained card renders where the chained turn sits — after the
      // in-place insertion the viewport has moved on to the newer turn,
      // so the approve needs the scroll a real user makes first.
      await tester.ensureVisible(
        find.byKey(const ValueKey('agent_pause_approve')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();

      final messages = chatKey.currentState!.messages;
      expect(_userOf(messages, 'book a slot')['isError'], isTrue);
      expect(_userOf(messages, 'newer question')['isError'], isNot(true));

      // Retry re-asks the paused turn's own question and leaves the newer
      // turn in the transcript.
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(mock.rawQuestionBodies, hasLength(3));
      final retry =
          jsonDecode(mock.rawQuestionBodies[2]) as Map<String, dynamic>;
      expect(retry['userQuestion'], 'book a slot');
      expect(find.text('newer question'), findsOneWidget);
      expect(find.text('Second answer.'), findsOneWidget);
      expect(find.text('Retried answer.'), findsOneWidget);
    },
  );

  testWidgets(
    'a chained pause keeps the original triggering question across the chain',
    (tester) async {
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _ChainedPauseThenFailMockClient(tree);
      await mountPaused(tester, mock, chatKey: chatKey);

      await tester.enterText(find.byType(TextField).first, 'newer question');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);

      // A follow-up while the chained pause is pending: the paused
      // exchange stays out of the wire context even though its resumed
      // placeholder sits behind the newer turn.
      await tester.enterText(find.byType(TextField).first, 'third question');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pumpAndSettle();
      final third =
          jsonDecode(mock.rawQuestionBodies[2]) as Map<String, dynamic>;
      final contextMessages = third['messages'] as List<dynamic>;
      expect(contextMessages, hasLength(3));
      expect(contextMessages[0]['content'], 'newer question');
      expect(contextMessages[1]['content'], 'Second answer.');
      expect(contextMessages[2]['content'], 'third question');

      // The chained card renders where the chained turn sits — after the
      // in-place insertion the viewport has moved on to the newer turn,
      // so the approve needs the scroll a real user makes first.
      await tester.ensureVisible(
        find.byKey(const ValueKey('agent_pause_approve')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();

      final messages = chatKey.currentState!.messages;
      expect(_userOf(messages, 'book a slot')['isError'], isTrue);
      expect(_userOf(messages, 'newer question')['isError'], isNot(true));

      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(mock.rawQuestionBodies, hasLength(4));
      final retry =
          jsonDecode(mock.rawQuestionBodies[3]) as Map<String, dynamic>;
      expect(retry['userQuestion'], 'book a slot');
    },
  );

  testWidgets(
    'a successful resumed answer keeps its question in the next context',
    (tester) async {
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _SuccessfulResumeAfterNewerTurnMockClient(tree);
      await mountPaused(tester, mock, chatKey: chatKey);

      await tester.enterText(find.byType(TextField).first, 'newer question');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();
      expect(find.text('Booked. Confirmed.'), findsOneWidget);

      await tester.enterText(find.byType(TextField).first, 'third question');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pumpAndSettle();

      final body =
          jsonDecode(mock.rawQuestionBodies[2]) as Map<String, dynamic>;
      final contextMessages = body['messages'] as List<dynamic>;
      expect(contextMessages, hasLength(5));
      // The resumed answer sits where the paused turn was (the in-place
      // retry contract), so the wire history carries it before the newer
      // turn even though it was decided later.
      expect(contextMessages.map((m) => m['content']).toList(), [
        'book a slot',
        'Booked. Confirmed.',
        'newer question',
        'Second answer.',
        'third question',
      ]);
    },
  );

  testWidgets(
    'a resumed stream that dies mid-answer keeps the partial answer and never resurfaces the card',
    (tester) async {
      // The ordinary transport failure after the acceptance: the card
      // is already dismissed and stays dismissed, and the deciding
      // window is long over. The chunk that landed before the
      // connection died stays on screen — mobile renders no error
      // marker on a mid-stream death today (the web failStream parity
      // gap is filed separately), so what this pins is exactly: the
      // partial answer is kept, nothing of the pause comes back.
      final mock = _DyingResumeMockClient(tree);
      await mountPaused(tester, mock);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();

      expect(find.byKey(const ValueKey('agent_pause_card')), findsNothing);
      expect(find.textContaining('Booked.'), findsOneWidget);
    },
  );

  testWidgets(
    'the question send carries the idle budget, not the decision POST\'s tight bound',
    (tester) async {
      // The backend legitimately spends unbounded-but-finite time before
      // the question's headers: failing it at the decision's bound would
      // record a duplicate query on the user's resend. Past the budget
      // the send fails into the generic failure bubble.
      final mock = _HangingQuestionMockClient(tree);
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        httpClient: mock,
        streamBaseUrl: 'http://mock',
      );
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, 'book a slot');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pump();

      await tester.pump(const Duration(seconds: 16));
      // Still streaming at the decision bound: the question send is not
      // bound by it.
      expect(find.text('Error processing your request.'), findsNothing);

      await tester.pump(const Duration(seconds: 290));
      await tester.pump();
      expect(find.text('Error processing your request.'), findsOneWidget);
    },
  );

  testWidgets(
    'a send during the deciding window is refused — no question interleaves',
    (tester) async {
      // The web twin's composer guard: a question sent while the
      // decision POST is in flight would interleave two answers into one
      // transcript, and the resumed run's response would rebind the one
      // stream subscription over the question's.
      final mock = _CountingPauseMockClient(tree);
      await mountPaused(tester, mock);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pump();

      await tester.enterText(find.byType(TextField).first, 'a racing question');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pump();

      // Only the original paused turn's stream POST exists: the racing
      // send never reached the wire.
      expect(mock.questionStreams, 1);

      mock.releaseDecision();
      await tester.pumpAndSettle();
    },
  );

  testWidgets(
    'a turn that paused carries nothing of the pause onto a saved conversation',
    (tester) async {
      // The reload posture: the pause is live-SSE state, a paused turn
      // never joins the conversation. The save's per-message payload is
      // the wire this pin reads: no pause id, no items, no options may
      // appear in it — whatever the bubble held on screen.
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _SavingPauseMockClient(tree);
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        httpClient: mock,
        streamBaseUrl: 'http://mock',
      );
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, 'book a slot');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();

      expect(mock.savedMessageBodies, isEmpty);
      expect(mock.conversationPosts, 0);
    },
  );

  testWidgets(
    'a paused turn resumed interrupted saves question and answer together',
    (tester) async {
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _InterruptedSavingPauseMockClient(tree);
      usePhoneSurface(tester);
      mockChatbotConfigAsset(tester, config);
      await pumpChatBot(
        tester,
        mock,
        chatKey: chatKey,
        httpClient: mock,
        streamBaseUrl: 'http://mock',
      );
      await tester.tap(find.text('Births Card'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, 'book a slot');
      await tester.tap(find.byIcon(Icons.send));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
      await tester.pumpAndSettle();

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();
      final contents = mock.savedMessageBodies
          .map((body) => body['content'])
          .toList();
      expect(contents, contains('book a slot'));
      expect(contents, contains('Partial resumed answer.'));
    },
  );

  testWidgets('a paused exchange stays out of a later question context', (
    tester,
  ) async {
    final mock = _PauseMockClient(tree);
    await mountPaused(tester, mock);
    expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);

    await tester.enterText(find.byType(TextField).first, 'later question');
    await tester.tap(find.byIcon(Icons.send));
    await tester.pumpAndSettle();

    expect(mock.questionBodies, hasLength(2));
    final messages = mock.questionBodies.last['messages'] as List<dynamic>;
    // The storable-turn builder drops what the pre-merge history kept:
    // the welcome bubble (no queryId) and the pending pause's question
    // (marked _pausedExchange beside its live answer), so only the new
    // question rides the wire.
    expect(messages, hasLength(1));
    expect(messages.single['content'], 'later question');
  });

  testWidgets(
    'an answer the server acknowledged with a blank query id is not saved',
    (tester) async {
      // A blank id is no server id: the answer is not history (the web
      // twin gates on the id's truthiness). The question still saves.
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _SavingFramesMockClient(tree, [
        {'type': 'chunk', 'content': 'the answer'},
        {'type': 'done', 'queryId': ''},
      ]);
      await mountPaused(tester, mock, chatKey: chatKey);

      // The answer RENDERED: the test is about the save predicate, not
      // about a dropped answer that would trivially save nothing.
      expect(find.textContaining('the answer'), findsOneWidget);

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();

      expect(mock.savedMessageBodies.map((body) => body['sender']), ['user']);
    },
  );

  testWidgets(
    'a whitespace-only done query id settles the answer unacknowledged',
    (tester) async {
      // The acknowledged gate reads the SAME trimmed authority as the
      // save predicate (#3046): '   ' is no id a save can key by, so the
      // turn settles like a blank one — errored (Retry reachable), never
      // a normal answer whose acknowledged path would delete the saved
      // fallback halves while the save loop refuses the answer.
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _SavingFramesMockClient(tree, [
        {'type': 'chunk', 'content': 'the answer'},
        {'type': 'done', 'queryId': '   '},
      ]);
      await mountPaused(tester, mock, chatKey: chatKey);

      final answer = chatKey.currentState!.messages
          .where((m) => m['role'] == 'assistant')
          .last;
      expect(answer['isError'], isTrue);
      expect(answer['errorKey'], 'chatbot.streamingError');

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();

      expect(mock.savedMessageBodies.map((body) => body['sender']), ['user']);
    },
  );

  testWidgets(
    'the save persists the trimmed query id the predicate validated',
    (tester) async {
      // The positive control of the blank-id case: a padded id is usable,
      // so the answer saves — carrying the same trimmed id the pause URL
      // and the storable predicate read, never the padded text.
      final chatKey = GlobalKey<ChatBotComponentState>();
      final mock = _SavingFramesMockClient(tree, [
        {'type': 'chunk', 'content': 'the answer'},
        {'type': 'done', 'queryId': ' q-padded '},
      ]);
      await mountPaused(tester, mock, chatKey: chatKey);

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();

      expect(mock.savedMessageBodies.map((body) => body['sender']), [
        'user',
        'assistant',
      ]);
      expect(mock.savedMessageBodies.last['queryId'], 'q-padded');
    },
  );

  testWidgets(
    'a save while a pause card waits persists nothing of the exchange',
    (tester) async {
      // A paused turn never joins the conversation while the decision
      // waits: the question carries _pausedExchange and the answer
      // carries the live agentPause, so BOTH halves are non-storable
      // (the web twin's isStorableTurn agentPause exclusion, plus the
      // exchange marker) and the save persists nothing — the truncated
      // text must never store as a final, and its question never travels
      // without it.
      final mock = _SavingPauseMockClient(tree);
      final chatKey = GlobalKey<ChatBotComponentState>();
      await mountPaused(tester, mock, chatKey: chatKey);
      expect(find.byKey(const ValueKey('agent_pause_card')), findsOneWidget);

      await chatKey.currentState!.saveConversation();
      await tester.pumpAndSettle();

      expect(mock.savedMessageBodies, isEmpty);
      expect(mock.createdConversations, 0);
    },
  );

  testWidgets('a save during the decision POST is refused', (tester) async {
    // The decision POST is a turn in flight (the same triple the send
    // path refuses on): the save must refuse while it runs, then go
    // through once the resumed turn has settled.
    final mock = _HangingSavingPauseMockClient(tree);
    final chatKey = GlobalKey<ChatBotComponentState>();
    await mountPaused(tester, mock, chatKey: chatKey);
    await tester.tap(find.byKey(const ValueKey('agent_pause_approve')));
    await tester.pump(); // the decision POST hangs in flight

    await chatKey.currentState!.saveConversation();
    await tester.pump();

    expect(mock.createdConversations, 0);
    expect(mock.savedMessageBodies, isEmpty);

    mock.releaseDecision();
    await tester.pumpAndSettle();

    await chatKey.currentState!.saveConversation();
    await tester.pumpAndSettle();

    // The settled pair: the question and the resumed answer.
    expect(mock.createdConversations, 1);
    expect(mock.savedMessageBodies, hasLength(2));
    expect(mock.savedMessageBodies.last['queryId'], 'q-resume-1');
  });
}

/// The save-side mock whose DECISION POST hangs until the test releases
/// it: the in-flight decision window the save must refuse on.
class _HangingSavingPauseMockClient extends _SavingPauseMockClient
    with _HangingDecisionGate {
  _HangingSavingPauseMockClient(super.tree);
}

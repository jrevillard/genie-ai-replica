import 'package:flutter_test/flutter_test.dart';
import 'package:genie_ai_mobile/services/sse_parser.dart';

void main() {
  group('SseParser', () {
    late SseParser parser;

    setUp(() {
      parser = SseParser();
    });

    test('parses a single chunk event', () {
      final events = parser.parseChunk(
        'data: {"type":"chunk","content":"Hello"}\n\n',
      );
      expect(events, hasLength(1));
      expect(events[0], isA<SseChunkEvent>());
      expect((events[0] as SseChunkEvent).content, 'Hello');
    });

    test('parses multiple chunk events in one chunk', () {
      final events = parser.parseChunk(
        'data: {"type":"chunk","content":"Hello"}\n'
        'data: {"type":"chunk","content":" world"}\n\n',
      );
      expect(events, hasLength(2));
      expect((events[0] as SseChunkEvent).content, 'Hello');
      expect((events[1] as SseChunkEvent).content, ' world');
    });

    test('buffers incomplete lines across chunks', () {
      // First chunk: incomplete (no trailing newline)
      final events1 = parser.parseChunk('data: {"type":"chunk","content":"Hel');
      expect(events1, isEmpty);

      // Second chunk: completes the line
      final events2 = parser.parseChunk('lo"}\n\n');
      expect(events2, hasLength(1));
      expect((events2[0] as SseChunkEvent).content, 'Hello');
    });

    test('parses done event', () {
      final events = parser.parseChunk(
        'data: {"type":"done","queryId":"abc123"}\n\n',
      );
      expect(events, hasLength(1));
      expect(events[0], isA<SseDoneEvent>());
      expect((events[0] as SseDoneEvent).queryId, 'abc123');
    });

    test('degrades a badly typed field instead of dropping the frame', () {
      // A numeric queryId (a proxy that rewrites the body, a deployment that
      // sends a number) must cost THAT field, not the whole frame: the
      // translation flag and the status still reach the client.
      final events = parser.parseChunk(
        'data: {"type":"done","queryId":123,"translationFailed":true}\n\n',
      );
      expect(events, hasLength(1));
      expect(events[0], isA<SseDoneEvent>());
      expect((events[0] as SseDoneEvent).queryId, isNull);
      expect((events[0] as SseDoneEvent).translationFailed, isTrue);
    });

    test('carries the translation failure flag on the done event', () {
      final events = parser.parseChunk(
        'data: {"type":"done","queryId":"abc123","translationFailed":true}\n\n',
      );
      expect(events, hasLength(1));
      expect((events[0] as SseDoneEvent).translationFailed, isTrue);
    });

    test('reports no translation failure when the done event omits it', () {
      final events = parser.parseChunk(
        'data: {"type":"done","queryId":"abc123"}\n\n',
      );
      expect((events[0] as SseDoneEvent).translationFailed, isFalse);
    });

    test('parses [DONE] sentinel', () {
      final events = parser.parseChunk('data: [DONE]\n\n');
      expect(events, hasLength(1));
      expect(events[0], isA<SseDoneEvent>());
      expect((events[0] as SseDoneEvent).queryId, isNull);
    });

    test('parses metadata event', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[{"title":"Doc1"}],"confidence_score":0.95,"responseTime":1200}\n\n',
      );
      expect(events, hasLength(1));
      final meta = events[0] as SseMetadataEvent;
      expect(meta.sourceDocuments, hasLength(1));
      expect(meta.confidenceScore, 0.95);
      expect(meta.responseTime, 1200);
    });

    test('parses is_grounded flag in metadata event', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0,"is_grounded":true}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.isGrounded, isTrue);
    });

    test('defaults is_grounded to false when absent', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.isGrounded, isFalse);
    });

    test('parses query_translation_status in metadata event', () {
      // What the query-translation step fed the embedder (issue #1026): the
      // streamed path rebuilds the metadata map, so the field has to be
      // carried here for streamed and non-streamed turns to agree.
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,'
        '"query_translation_status":"fallback_timeout"}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.queryTranslationStatus, 'fallback_timeout');
    });

    test('leaves query_translation_status null when absent', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.queryTranslationStatus, isNull);
    });

    test('passes unknown chatqna metadata keys through in extra', () {
      // A diagnostic field chatqna adds must reach mobile without a parser
      // edit — the backend parser passes unknown metadata keys through the
      // same way, and the whitelist here is how abstained, abstention_reason,
      // filter_labels and self_confidence were each lost until a hand edit.
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,'
        '"abstained":false,"abstention_reason":null,"filter_labels":["health"],'
        '"self_confidence":0.85}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.extra, {
        'abstained': false,
        'abstention_reason': null,
        'filter_labels': ['health'],
        'self_confidence': 0.85,
      });
    });

    test('keeps known metadata keys out of extra', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,'
        '"is_grounded":true,"responseTime":42,"query_translation_status":"translated"}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.extra, isEmpty);
    });

    test('parses grounding_status in metadata event', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,'
        '"grounding_status":"unverified"}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.groundingStatus, 'unverified');
    });

    test('leaves grounding_status null when absent (legacy metadata)', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,"is_grounded":false}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.groundingStatus, isNull);
    });

    test('keeps grounding_status out of extra', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,'
        '"grounding_status":"grounded","is_grounded":true}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.extra, isEmpty);
    });

    test('parses answer_interrupted in metadata event', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,'
        '"answer_interrupted":true}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.answerInterrupted, isTrue);
    });

    test('leaves answer_interrupted null when absent', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.answerInterrupted, isNull);
    });

    test('keeps answer_interrupted out of extra', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,'
        '"answer_interrupted":true}\n\n',
      );
      final meta = events[0] as SseMetadataEvent;
      expect(meta.extra, isEmpty);
    });

    test('parses agent_activity started frame', () {
      final events = parser.parseChunk(
        'data: {"type":"agent_activity","version":1,"status":"started","operation":"search_knowledge","callId":"c1"}\n\n',
      );
      expect(events, hasLength(1));
      final activity = events[0] as SseAgentActivityEvent;
      expect(activity.status, 'started');
      expect(activity.operation, 'search_knowledge');
      expect(activity.callId, 'c1');
    });

    test('parses agent_activity completed and failed frames', () {
      final events = parser.parseChunk(
        'data: {"type":"agent_activity","version":1,"status":"completed","operation":"search_knowledge","callId":"c1"}\n'
        'data: {"type":"agent_activity","version":1,"status":"failed","operation":"read_source","callId":"c2"}\n\n',
      );
      expect(events, hasLength(2));
      expect((events[0] as SseAgentActivityEvent).status, 'completed');
      final failed = events[1] as SseAgentActivityEvent;
      expect(failed.status, 'failed');
      expect(failed.operation, 'read_source');
    });

    test('degrades a missing agent_activity status to started', () {
      final events = parser.parseChunk(
        'data: {"type":"agent_activity","version":1,"operation":"search_knowledge"}\n\n',
      );
      expect((events[0] as SseAgentActivityEvent).status, 'started');
    });

    test('parses the agent_pause frame: camelCase envelope, verbatim items', () {
      // The wire contract: the ENVELOPE keys are the BFF's camelCase of the
      // core's display-safe scalars; the fields INSIDE each item stay the
      // core's snake_case, forwarded verbatim (the BFF never re-derives, so
      // the client reads item.argument_summary).
      final events = parser.parseChunk(
        'data: {"type":"agent_pause","version":1,"pauseId":"p-1","kind":"approval",'
        '"items":[{"tool":"book_slot","label":"Book the slot","argument_summary":"{\\"slot_id\\":\\"tue-1000\\"}","risk":"write"}],'
        '"mintedAt":1764300000.5,"lifetimeS":3600}\n\n',
      );
      expect(events, hasLength(1));
      final pause = events[0] as SseAgentPauseEvent;
      expect(pause.pauseId, 'p-1');
      expect(pause.kind, 'approval');
      expect(pause.items, hasLength(1));
      // The item is the core's payload VERBATIM — snake_case keys survive
      // the parser boundary untouched.
      expect(pause.items[0]['tool'], 'book_slot');
      expect(pause.items[0]['label'], 'Book the slot');
      expect(pause.items[0]['argument_summary'], '{"slot_id":"tue-1000"}');
      expect(pause.items[0]['risk'], 'write');
      expect(pause.mintedAt, 1764300000.5);
      expect(pause.lifetimeS, 3600);
      // An approval pause names no options: the key is absent on the wire.
      expect(pause.options, isNull);
    });

    test('parses an input pause: the options ride the frame', () {
      final events = parser.parseChunk(
        'data: {"type":"agent_pause","version":1,"pauseId":"p-2","kind":"input",'
        '"items":[{"tool":"book_slot","label":"Pick a slot","argument_summary":"{}"}],'
        '"options":["Tue 10:00","Wed 14:00"],"mintedAt":1764300000,"lifetimeS":3600}\n\n',
      );
      final pause = events[0] as SseAgentPauseEvent;
      expect(pause.kind, 'input');
      expect(pause.options, ['Tue 10:00', 'Wed 14:00']);
    });

    test(
      'degrades a badly typed agent_pause field instead of dropping the frame',
      () {
        // A numeric lifetimeS (a proxy rewriting the body) costs THAT field,
        // not the frame: the pauseId and the items must still reach the
        // client — the card cannot render from a dropped frame.
        final events = parser.parseChunk(
          'data: {"type":"agent_pause","version":1,"pauseId":"p-3","kind":"approval",'
          '"items":"not-a-list","lifetimeS":"3600"}\n\n',
        );
        expect(events, hasLength(1));
        final pause = events[0] as SseAgentPauseEvent;
        expect(pause.pauseId, 'p-3');
        expect(pause.items, isEmpty);
        expect(pause.lifetimeS, isNull);
      },
    );

    test('parses agent_verdict frame with projection extra', () {
      final events = parser.parseChunk(
        'data: {"type":"agent_verdict","version":1,"grounding_status":"grounded","is_grounded":true,'
        '"translation_mode":"none","policy":"verdict-marked","marking":{"required":false,"reason":null}}\n\n',
      );
      expect(events, hasLength(1));
      final verdict = events[0] as SseAgentVerdictEvent;
      expect(verdict.groundingStatus, 'grounded');
      expect(verdict.isGrounded, isTrue);
      // The delivery mode the BFF annotates normalizes into its field.
      expect(verdict.translationMode, 'none');
      // The projection keys beyond the normalized set ride verbatim.
      expect(verdict.extra, {
        'policy': 'verdict-marked',
        'marking': {'required': false, 'reason': null},
      });
    });

    test('defaults agent_verdict is_grounded to false when absent', () {
      final events = parser.parseChunk(
        'data: {"type":"agent_verdict","version":1,"grounding_status":"unverified"}\n\n',
      );
      final verdict = events[0] as SseAgentVerdictEvent;
      expect(verdict.groundingStatus, 'unverified');
      expect(verdict.isGrounded, isFalse);
      expect(verdict.extra, isEmpty);
    });

    test('keeps the metadata frame when a string field is not a string', () {
      // A malformed field degrades THAT field; it must never throw and drop
      // the whole event (the metadata frame carries the sources, the
      // confidence and the verdict the answer renders from).
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.9,'
        '"query_translation_status":42,"grounding_status":true}\n\n',
      );
      expect(events, hasLength(1));
      final meta = events[0] as SseMetadataEvent;
      expect(meta.queryTranslationStatus, isNull);
      expect(meta.groundingStatus, isNull);
    });

    test('keeps the metadata frame when a list field is not a list', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":"not-a-list",'
        '"confidence_score":0.9,"is_grounded":"yes"}\n\n',
      );
      expect(events, hasLength(1));
      final meta = events[0] as SseMetadataEvent;
      expect(meta.sourceDocuments, isEmpty);
      expect(meta.isGrounded, isFalse);
    });

    test('keeps the verdict frame when a string field is not a string', () {
      final events = parser.parseChunk(
        'data: {"type":"agent_verdict","version":1,"grounding_status":7,'
        '"is_grounded":"yes","translation_mode":true}\n\n',
      );
      expect(events, hasLength(1));
      final verdict = events[0] as SseAgentVerdictEvent;
      expect(verdict.groundingStatus, isNull);
      expect(verdict.isGrounded, isFalse);
      expect(verdict.translationMode, isNull);
    });

    test('parses translation event', () {
      final events = parser.parseChunk(
        'data: {"type":"translation","content":"Bonjour"}\n\n',
      );
      expect(events, hasLength(1));
      expect((events[0] as SseTranslationEvent).content, 'Bonjour');
    });

    test('parses error event', () {
      final events = parser.parseChunk(
        'data: {"type":"error","message":"Rate limited","code":"RATE_LIMIT"}\n\n',
      );
      expect(events, hasLength(1));
      final err = events[0] as SseErrorEvent;
      expect(err.message, 'Rate limited');
      expect(err.code, 'RATE_LIMIT');
    });

    test('skips SSE comments (keepalive)', () {
      final events = parser.parseChunk(': this is a keepalive\n\n');
      expect(events, isEmpty);
    });

    test('skips blank lines', () {
      final events = parser.parseChunk('\n\n\n');
      expect(events, isEmpty);
    });

    test('skips malformed JSON', () {
      final events = parser.parseChunk('data: {invalid json}\n\n');
      expect(events, isEmpty);
    });

    test('skips lines without data: prefix', () {
      final events = parser.parseChunk('event: chunk\nid: 123\n\n');
      expect(events, isEmpty);
    });

    test('skips unknown event types', () {
      final events = parser.parseChunk(
        'data: {"type":"unknown_type","foo":"bar"}\n\n',
      );
      expect(events, isEmpty);
    });

    test('flush returns remaining buffered content', () {
      parser.parseChunk('data: {"type":"chunk","content":"Hi"}\n');
      // Line is complete but not yet processed because no trailing \n
      // Actually, split('\n') on "data: {...}\n" gives ["data: {...}", ""]
      // so the line IS processed. Let's test a truly incomplete buffer:
      final events = parser.parseChunk(
        'data: {"type":"chunk","content":"Hi"}\ndata: {"type":"chunk","content":" Bye"}',
      );
      expect(events, hasLength(1));
      expect((events[0] as SseChunkEvent).content, 'Hi');

      final flushed = parser.flush();
      expect(flushed, hasLength(1));
      expect((flushed[0] as SseChunkEvent).content, ' Bye');
    });

    test('flush returns empty when buffer is empty', () {
      parser.parseChunk('data: {"type":"chunk","content":"X"}\n\n');
      expect(parser.flush(), isEmpty);
    });

    test('handles metadata with missing optional fields', () {
      final events = parser.parseChunk(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.5}\n\n',
      );
      expect(events, hasLength(1));
      final meta = events[0] as SseMetadataEvent;
      expect(meta.sourceDocuments, isEmpty);
      expect(meta.confidenceScore, 0.5);
      expect(meta.responseTime, isNull);
    });

    test('handles error event without code', () {
      final events = parser.parseChunk(
        'data: {"type":"error","message":"Something went wrong"}\n\n',
      );
      expect(events, hasLength(1));
      final err = events[0] as SseErrorEvent;
      expect(err.message, 'Something went wrong');
      expect(err.code, isNull);
    });

    test('full stream simulation: chunks + metadata + done', () {
      final allEvents = <SseEvent>[];

      allEvents.addAll(
        parser.parseChunk(
          'data: {"type":"chunk","content":"The "}\n'
          'data: {"type":"chunk","content":"answer "}\n'
          'data: {"type":"chunk","content":"is 42"}\n\n',
        ),
      );

      allEvents.addAll(
        parser.parseChunk(
          'data: {"type":"metadata","source_documents":[],"confidence_score":0.88}\n\n',
        ),
      );

      allEvents.addAll(
        parser.parseChunk('data: {"type":"done","queryId":"q789"}\n\n'),
      );

      expect(allEvents, hasLength(5));
      expect(allEvents[0], isA<SseChunkEvent>());
      expect(allEvents[1], isA<SseChunkEvent>());
      expect(allEvents[2], isA<SseChunkEvent>());
      expect(allEvents[3], isA<SseMetadataEvent>());
      expect(allEvents[4], isA<SseDoneEvent>());

      final content = allEvents
          .whereType<SseChunkEvent>()
          .map((e) => e.content)
          .join();
      expect(content, 'The answer is 42');

      final meta = allEvents.whereType<SseMetadataEvent>().first;
      expect(meta.confidenceScore, 0.88);

      final done = allEvents.whereType<SseDoneEvent>().first;
      expect(done.queryId, 'q789');
    });
  });
}

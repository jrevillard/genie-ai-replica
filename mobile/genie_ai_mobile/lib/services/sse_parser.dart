import 'dart:convert';

/// Parsed SSE event from the backend /queries/stream endpoint.
///
/// Event types:
/// - chunk: Incremental LLM token
/// - metadata: Source documents and confidence score
/// - translation: Translated response replacing streamed content
/// - done: Stream complete, carries queryId and the translation failure flag
/// - error: Stream-level error from the backend
/// - agent_activity: One agent tool call's lifecycle (additive, versioned
///   frame; the BFF writes it between the chunks)
/// - agent_pause: The turn's pause for a human decision (additive,
///   versioned frame; the BFF writes it when the agent run pauses)
/// - agent_verdict: The grounding verdict of the finished answer (additive,
///   versioned frame; the BFF writes it after the last chunk, before
///   metadata)
sealed class SseEvent {
  const SseEvent();
}

class SseChunkEvent extends SseEvent {
  final String content;
  const SseChunkEvent(this.content);
}

class SseMetadataEvent extends SseEvent {
  final List<dynamic> sourceDocuments;
  final double confidenceScore;
  final int? responseTime;
  final bool isGrounded;

  /// What the query-translation step fed the embedder ("translated",
  /// "passthrough_english", "passthrough_unknown_language",
  /// "fallback_timeout" or "fallback_error").
  ///
  /// A non-English query whose translation timed out is embedded in its
  /// source language, which degrades retrieval against the English corpus.
  /// The non-streaming path keeps the whole metadata map; the streamed path
  /// rebuilds it, so the field has to be carried here for the two paths to
  /// report the same thing.
  final String? queryTranslationStatus;

  /// The grounding verdict of the finished answer, tri-state (`grounded` |
  /// `ungrounded` | `unverified`). Present only on the agentic path — its
  /// absence is how a legacy turn is told apart, and the legacy
  /// `is_grounded` fallback then decides the answer-level warning alone.
  final String? groundingStatus;

  /// The mechanical insufficiency decision (`{required: bool, reasons:
  /// [...]}`), verdict-carrying on the agentic path (#2363). The dedicated
  /// no-evidence caption keys on `required` beside [groundingStatus];
  /// absence reads as "decision never reported" (a pre-#2363 doc) and
  /// decides the caption exactly like a not-required one.
  final Map<String, dynamic>? insufficientEvidence;

  /// The backend's honesty marker for a truncated agent stream
  /// (agent-frame-writer.js): the turn settles COMPLETE with partial
  /// answer text, and only this field says the answer was cut. Null when
  /// the metadata frame carries no marker — an unmarked turn is a normal
  /// completion, never an interrupted one.
  final bool? answerInterrupted;

  /// Chatqna metadata keys outside the known set above, carried verbatim on
  /// the parsed event so a new diagnostic field survives the parser boundary
  /// without a parser edit. The backend parser (query-service.js) passes
  /// chatqna's unknown metadata keys through the same way; a field-by-field
  /// whitelist here is how `abstained`, `abstention_reason`, `filter_labels`
  /// and `self_confidence` were each lost on mobile until a hand edit. The
  /// keys in `SseParser._knownMetadataKeys` are normalized above and never
  /// appear here.
  final Map<String, dynamic> extra;

  const SseMetadataEvent({
    required this.sourceDocuments,
    required this.confidenceScore,
    required this.isGrounded,
    this.responseTime,
    this.queryTranslationStatus,
    this.groundingStatus,
    this.insufficientEvidence,
    this.answerInterrupted,
    this.extra = const {},
  });
}

class SseTranslationEvent extends SseEvent {
  final String content;
  const SseTranslationEvent(this.content);
}

class SseDoneEvent extends SseEvent {
  final String? queryId;

  /// Whether the answer could not be translated into the requested language.
  ///
  /// The backend translates the answer after the stream ends. When that
  /// translation fails, the answer the client holds is the English original:
  /// the flag is what tells the client to say so instead of showing English
  /// as if it were the requested language.
  final bool translationFailed;

  /// What the answer-translation step recorded about the query
  /// translation ("translated", "passthrough_english",
  /// "passthrough_unknown_language", "fallback_timeout" or
  /// "fallback_error").
  ///
  /// It rides the DONE frame: the metadata frame is written before the
  /// translation settles (the sources and the grounding must reach the
  /// client with the answer, not after the translation), so the terminal
  /// frame is the live carrier. Null when the turn recorded no status.
  final String? queryTranslationStatus;

  const SseDoneEvent(
    this.queryId, {
    this.translationFailed = false,
    this.queryTranslationStatus,
  });
}

class SseErrorEvent extends SseEvent {
  final String message;
  final String? code;
  const SseErrorEvent(this.message, {this.code});
}

/// One agent tool call's lifecycle (`agent_activity` frame, version 1).
///
/// The BFF writes one frame per tool-call event, interleaved with the
/// chunks; [status] is the raw wire value (`started` | `completed` |
/// `failed`) and the renderer maps it — an unknown status degrades to a
/// running row rather than dropping the frame.
class SseAgentActivityEvent extends SseEvent {
  final String? operation;

  /// Raw wire status: `started`, `completed` or `failed`.
  final String status;
  final String? callId;

  const SseAgentActivityEvent({
    required this.status,
    this.operation,
    this.callId,
  });
}

/// The turn's pause for a human decision (`agent_pause` frame, version 1).
///
/// The envelope keys are the BFF's camelCase of the core's display-safe
/// scalars; every entry of [items] stays the core's snake_case payload
/// VERBATIM (`tool`, `label`, `argument_summary`, `risk?`) — the BFF
/// forwards it without re-deriving, so the renderer reads
/// `item['argument_summary']` under that exact key. [options] rides only
/// on an input pause (the declared choices); the continuation lives in
/// the agent's own store, keyed by [pauseId] — no field of it ever rides
/// the frame.
class SseAgentPauseEvent extends SseEvent {
  final String? pauseId;
  final String? kind;

  /// The pending calls, verbatim: each `{tool, label, argument_summary,
  /// risk?}` — `label` is the display text, `argument_summary` the bounded
  /// secondary detail (never a raw argument).
  final List<dynamic> items;

  /// The declared choices of an input pause; null on an approval one.
  final List<dynamic>? options;

  /// The display-safe lifetime scalars: when the pause was minted and for
  /// how long it stays decidable. The server enforces the bound; these
  /// feed nothing here beyond the card's context.
  final num? mintedAt;
  final int? lifetimeS;

  const SseAgentPauseEvent({
    required this.items,
    this.pauseId,
    this.kind,
    this.options,
    this.mintedAt,
    this.lifetimeS,
  });
}

/// The grounding verdict of the finished answer (`agent_verdict` frame,
/// version 1), written after the last chunk and before metadata.
///
/// The answer-level warning renders from the METADATA frame, which carries
/// the same `grounding_status`/`is_grounded` pair and is what a restored
/// conversation persists — the verdict frame itself is typed here so the
/// envelope is pinned, its projection keys beyond the two normalized ones
/// ride [extra] verbatim.
class SseAgentVerdictEvent extends SseEvent {
  final String? groundingStatus;
  final bool isGrounded;

  /// The translation mode the BFF annotated onto the projection
  /// (`streaming-units` when the relay delivered translated units and did
  /// not fail; the finalize-time payload says 'none' — the agent service
  /// cannot know the delivery). The translation-scope caption's live
  /// signal; the `translation` frame carries the post-stream mode.
  final String? translationMode;

  /// Verdict-projection keys outside the normalized set above (`policy`,
  /// `judge`, `marking`, …), carried verbatim so a new projection field
  /// survives the parser boundary without a parser edit — the same
  /// contract as [SseMetadataEvent.extra].
  final Map<String, dynamic> extra;

  const SseAgentVerdictEvent({
    this.groundingStatus,
    this.isGrounded = false,
    this.translationMode,
    this.extra = const {},
  });
}

/// Parses an SSE text stream from the backend into typed [SseEvent] objects.
///
/// Usage:
/// ```dart
/// final streamedResponse = await request.send();
/// await for (final chunk in streamedResponse.stream.transform(utf8.decoder)) {
///   for (final event in SseParser.parseChunk(chunk)) {
///     // handle event
///   }
/// }
/// // Flush any remaining buffered lines:
/// for (final event in SseParser.flush()) { ... }
/// ```
class SseParser {
  String _buffer = '';

  /// Feed a raw text chunk from the HTTP stream.
  /// Returns parsed events (may be empty if chunk was incomplete).
  List<SseEvent> parseChunk(String chunk) {
    _buffer += chunk;
    final events = <SseEvent>[];
    final lines = _buffer.split('\n');
    _buffer = lines.removeLast();

    for (final line in lines) {
      final trimmed = line.trim();
      if (trimmed.isEmpty) continue;
      if (trimmed.startsWith(': ')) continue; // SSE comment / keepalive
      if (!trimmed.startsWith('data: ')) continue;

      final data = trimmed.substring(6);
      if (data == '[DONE]') {
        events.add(const SseDoneEvent(null));
        continue;
      }

      try {
        final json = jsonDecode(data) as Map<String, dynamic>;
        final event = _parseEvent(json);
        if (event != null) events.add(event);
      } catch (_) {
        // Malformed JSON — skip
      }
    }

    return events;
  }

  /// Flush any remaining buffered content.
  List<SseEvent> flush() {
    if (_buffer.trim().isEmpty) return [];
    final remaining = _buffer;
    _buffer = '';
    return parseChunk('$remaining\n');
  }

  /// The metadata keys the parser normalizes into typed fields. Everything
  /// else chatqna (or the backend envelope) sends goes to
  /// [SseMetadataEvent.extra] verbatim.
  static const _knownMetadataKeys = {
    'type',
    'source_documents',
    'confidence_score',
    'is_grounded',
    'responseTime',
    'query_translation_status',
    'grounding_status',
    'insufficient_evidence',
    'answer_interrupted',
  };

  SseMetadataEvent _parseMetadata(Map<String, dynamic> json) {
    return SseMetadataEvent(
      sourceDocuments: _asList(json, 'source_documents'),
      confidenceScore: _asNum(json, 'confidence_score')?.toDouble() ?? 0.0,
      isGrounded: _asBool(json, 'is_grounded') ?? false,
      // Tolerant num read, like confidenceScore above: a double from the wire
      // must degrade this one field, not throw and drop the whole event.
      responseTime: _asNum(json, 'responseTime')?.toInt(),
      queryTranslationStatus: _asString(json, 'query_translation_status'),
      groundingStatus: _asString(json, 'grounding_status'),
      insufficientEvidence: _asMapOf(json, 'insufficient_evidence'),
      answerInterrupted: _asBool(json, 'answer_interrupted'),
      extra: _extraOf(json, _knownMetadataKeys),
    );
  }

  SseAgentVerdictEvent _parseVerdict(Map<String, dynamic> json) {
    return SseAgentVerdictEvent(
      groundingStatus: _asString(json, 'grounding_status'),
      isGrounded: _asBool(json, 'is_grounded') ?? false,
      translationMode: _asString(json, 'translation_mode'),
      extra: _extraOf(json, _knownVerdictKeys),
    );
  }

  /// Tolerant reads of the wire values.
  ///
  /// WHY: the parser's own discipline is that a bad field degrades THIS
  /// one field — it must never throw and drop the whole SSE event. A hard
  /// `as` cast on a `dynamic` map value threw a TypeError inside
  /// `_parseMetadata`/`_parseVerdict`, and the `catch` in [parseChunk]
  /// then swallowed it: the metadata frame, the verdict frame and every
  /// other field they carried were LOST. A value of another type (a
  /// number where a string was expected, a string where a list was
  /// expected) now degrades to the field's own default and the frame
  /// survives.
  static String? _asString(Map<String, dynamic> json, String key) {
    final Object? value = json[key];
    return value is String ? value : null;
  }

  static bool? _asBool(Map<String, dynamic> json, String key) {
    final Object? value = json[key];
    return value is bool ? value : null;
  }

  static num? _asNum(Map<String, dynamic> json, String key) {
    final Object? value = json[key];
    return value is num ? value : null;
  }

  /// A list field: a list passes through, anything else degrades to the
  /// empty list the field's default is.
  static List<dynamic> _asList(Map<String, dynamic> json, String key) {
    final Object? value = json[key];
    return value is List<dynamic> ? value : const <dynamic>[];
  }

  /// A map field: a map passes through, anything else degrades to null
  /// (the absent decision — the same meaning an omitted key carries).
  static Map<String, dynamic>? _asMapOf(Map<String, dynamic> json, String key) {
    final Object? value = json[key];
    return value is Map<String, dynamic> ? value : null;
  }

  /// The keys of [json] outside [known] — the verbatim passthrough every
  /// extra-bearing frame rides: a new diagnostic or projection field
  /// reaches mobile without a parser edit.
  static Map<String, dynamic> _extraOf(
    Map<String, dynamic> json,
    Set<String> known,
  ) {
    final extra = <String, dynamic>{};
    json.forEach((key, value) {
      if (!known.contains(key)) {
        extra[key] = value;
      }
    });
    return extra;
  }

  /// The `agent_verdict` keys the parser normalizes into typed fields;
  /// the rest of the projection rides [SseAgentVerdictEvent.extra].
  static const _knownVerdictKeys = {
    'type',
    'version',
    'grounding_status',
    'is_grounded',
    'translation_mode',
  };

  SseEvent? _parseEvent(Map<String, dynamic> json) {
    final type = _asString(json, 'type');
    return switch (type) {
      'chunk' => SseChunkEvent(_asString(json, 'content') ?? ''),
      'metadata' => _parseMetadata(json),
      'translation' => SseTranslationEvent(_asString(json, 'content') ?? ''),
      'done' => SseDoneEvent(
        _asString(json, 'queryId'),
        translationFailed: _asBool(json, 'translationFailed') ?? false,
        queryTranslationStatus: _asString(json, 'queryTranslationStatus'),
      ),
      'error' => SseErrorEvent(
        _asString(json, 'message') ?? 'Unknown error',
        code: _asString(json, 'code'),
      ),
      'agent_activity' => SseAgentActivityEvent(
        status: _asString(json, 'status') ?? 'started',
        operation: _asString(json, 'operation'),
        callId: _asString(json, 'callId'),
      ),
      'agent_pause' => SseAgentPauseEvent(
        pauseId: _asString(json, 'pauseId'),
        kind: _asString(json, 'kind'),
        items: _asList(json, 'items'),
        options: json['options'] is List<dynamic>
            ? json['options'] as List<dynamic>
            : null,
        mintedAt: _asNum(json, 'mintedAt'),
        lifetimeS: _asNum(json, 'lifetimeS')?.toInt(),
      ),
      'agent_verdict' => _parseVerdict(json),
      _ => null,
    };
  }
}

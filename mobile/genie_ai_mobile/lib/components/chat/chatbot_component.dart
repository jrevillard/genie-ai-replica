import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown/flutter_markdown.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:genie_ai_mobile/components/shared/confirm_dialog.dart';
import 'package:genie_ai_mobile/components/chat/agent_activity_line.dart';
import 'package:genie_ai_mobile/components/chat/agent_pause_card.dart';
import 'package:genie_ai_mobile/components/chat/answer_sources_bar.dart';
import 'package:genie_ai_mobile/components/chat/chat_response_feedback_dialog.dart';
import 'package:genie_ai_mobile/design_system/components/ds_button.dart';
import 'package:genie_ai_mobile/design_system/components/ds_card.dart';
import 'package:genie_ai_mobile/design_system/components/ds_spinner.dart';
import 'package:genie_ai_mobile/design_system/tokens/app_tokens.dart';
import 'package:genie_ai_mobile/design_system/tokens/color_utils.dart';
import 'package:genie_ai_mobile/design_system/tokens/radii.dart';
import 'package:genie_ai_mobile/services/genie_ai_config.dart';
import 'package:genie_ai_mobile/design_system/tokens/spacing.dart';
import 'package:genie_ai_mobile/providers/api_providers.dart';
import 'package:genie_ai_mobile/services/i18n_service.dart'; // IMPORTED I18N
import 'package:genie_ai_mobile/services/language_refusal.dart';
import 'package:genie_ai_mobile/services/notification_service.dart';
import 'package:genie_ai_mobile/services/sse_parser.dart';
import 'package:genie_ai_mobile/services/translation_status.dart';
import 'package:genie_ai_mobile/utils/okf_citation.dart';
import 'package:genie_ai_mobile/utils/theme_manager.dart';
import 'package:http/http.dart' as http;
import 'package:openapi/api.dart';
import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' as pw;
import 'package:printing/printing.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:genie_ai_mobile/utils/config_resolver.dart';
import 'package:genie_ai_mobile/okf/okf_citation.dart';
import 'package:genie_ai_mobile/okf/okf_citation_open.dart';
import 'package:genie_ai_mobile/okf/concept_browser_repository.dart';

import 'quick_help_scope.dart';

/// The identity of the restored scope whose title the context bar
/// carries: the raw source (the conversation's category id, the Quick
/// Help button id) plus the category key the localized tree re-names
/// the title by. ONE spelling — the fetch's stale-response capture and
/// the "title source moved" guard must compare the same shape, and a
/// structurally-identical record would unify silently.
typedef _RestoredTitleSource = ({
  String? categoryId,
  String? buttonId,
  String? key,
});

class ChatBotComponent extends ConsumerStatefulWidget {
  final String userId;
  final VoidCallback onRefreshSidebar;
  final Function(List<dynamic>) onRelatedDocumentsUpdate;
  final VoidCallback? onChatStateChanged;

  /// AuthInterceptor-wrapped client for streaming requests.
  /// When null, the component falls back to non-streaming mode.
  final http.Client? httpClient;

  /// Base URL for the backend API (e.g. 'https://example.com/api').
  /// Required when [httpClient] is provided for streaming support.
  final String? streamBaseUrl;

  const ChatBotComponent({
    super.key,
    required this.userId,
    required this.onRefreshSidebar,
    required this.onRelatedDocumentsUpdate,
    this.onChatStateChanged,
    this.httpClient,
    this.streamBaseUrl,
  });

  @override
  ChatBotComponentState createState() => ChatBotComponentState();
}

class ChatBotComponentState extends ConsumerState<ChatBotComponent> {
  // The bound every hierarchy fetch (the EN tree, the localized title
  // tree) rides under: the generated client carries no timeout of its
  // own, and a request that never answers must land in the FAILED state
  // the captions describe, not wedge the scope.
  static const Duration _treeFetchTimeout = Duration(seconds: 15);

  // The turn stream's ONE budget, in both phases: the silence bound
  // between frames and the question opener's send bound. It matches the
  // web idle watch's DEFAULT budget (chatbotService's
  // streamIdleTimeoutMs, 300000): the backend legitimately spends
  // unbounded-but-finite time before the headers (language resolution,
  // the query insert, the upstream's accept) and between frames (a slow
  // model), and failing a slow-but-alive answer early would record a
  // duplicate on the user's resend. DELIBERATE divergence: the web
  // budget is a deployment knob (window.APP_CONFIG.streamIdleTimeoutMs);
  // mobile has no runtime config surface for it, so this constant stands
  // for every deployment.
  static const Duration _turnStreamBudget = Duration(seconds: 300);

  // The decision POST's open bound is tight: its deciding flag only
  // clears when its future settles, and the endpoint answers in one
  // round trip. The resumed stream it opens rides the turn budget above.
  static const Duration _decisionOpenTimeout = Duration(seconds: 15);

  // Conversation State
  String? _currentConversationId;
  String _conversationTitle = "New Chat";
  List<Map<String, dynamic>> _messages = [];
  List<Map<String, dynamic>> get messages => _messages;
  // Monotonic suffix for the ids this state generates (the user send's
  // bubble-handle discriminator): the millisecond alone can repeat.
  int _sendSeq = 0;
  bool _isLoading = false;
  bool _isStreaming = false;
  String? _streamingPlaceholderId;
  // A pause decision POST is in flight: between the tap and the resumed
  // stream's opening the turn is still on screen and `_isStreaming` is
  // still false, so this flag is what closes the double-decision window
  // (the web `agentPauseDeciding` getter's twin).
  bool _agentPauseDeciding = false;
  // The save's reentrancy latch (the web twin's isSaving): a second save
  // entering while one is still posting would create a second conversation
  // and POST every unsaved turn twice.
  bool _isSaving = false;

  // Whether a turn is in flight and the transcript may still grow a half:
  // a load, an open stream, or a pending pause decision. ONE read for the
  // send, retry and save refusals — a new in-flight phase added to the
  // send path must refuse the other two the same way (the #3049 save race
  // was exactly a guard that lagged the send guard by one flag).
  bool get _turnInFlight => _isLoading || _isStreaming || _agentPauseDeciding;

  // The agent activity line's per-turn state. `active` flips on the first
  // agent_activity frame of the turn — which is the ONLY turn phase the
  // line ever renders in: a frame seen after this turn's first chunk is
  // accepted but unrendered (`chunkSeen`), whatever the line's state —
  // and while it is active it supersedes the legacy in-flight indicator.
  // `active` + `chunkSeen` together collapse the turn's trailing slot —
  // the line never coexists with answer text and never re-opens. The
  // (operation, status) pair is the single current row (a started frame
  // replaces it, a completed/failed one holds until the next frame).
  // Nothing here persists.
  bool _agentLineActive = false;
  bool _agentChunkSeen = false;
  String? _agentOperation;
  String _agentStatus = 'started';

  /// Whether the line has collapsed this turn: it rendered, and the
  /// answer has taken over.
  bool get _agentLineCollapsed => _agentLineActive && _agentChunkSeen;

  StreamSubscription<String>? _streamSubscription;
  // The silence watch of the open turn stream: re-armed on every parsed
  // frame, it aborts the request and finalizes the turn as errored when
  // the stream goes silent past [_turnStreamBudget]. A field (not a local)
  // so dispose() and a new turn can cancel it.
  Timer? _streamIdleTimer;
  // The abort trigger of the in-flight turn request (the one [http.AbortableRequest]
  // watches): kept on the state so dispose() can abort a request still opening,
  // and so a new send abandons the previous one.
  Completer<void>? _turnAbort;

  /// Aborts the in-flight turn request, if any. Idempotent: the trigger is
  /// dropped once completed, and a completed turn clears it without aborting.
  void _abortTurnRequest() {
    final abort = _turnAbort;
    _turnAbort = null;
    if (abort != null && !abort.isCompleted) abort.complete();
  }

  /// Stops the stream's silence watch.
  void _cancelStreamIdleWatch() {
    _streamIdleTimer?.cancel();
    _streamIdleTimer = null;
  }

  /// Ends the current turn's transport: the silence watch, the request and
  /// the stream subscription. Every termination site outside the frame
  /// listener calls this, so none can forget a step (a leftover timer fires
  /// into the NEXT turn's closure and can kill its request).
  void _abandonTurn() {
    _cancelStreamIdleWatch();
    _abortTurnRequest();
    _streamSubscription?.cancel();
    _streamSubscription = null;
  }

  /// The terminal UI state of a turn: not streaming, not loading, no
  /// activity line. Every terminal path (success, failure, failed open)
  /// releases through here.
  void _releaseStreamingState() {
    setState(() {
      _isStreaming = false;
      _isLoading = false;
      _streamingPlaceholderId = null;
      _resetAgentActivityLine();
    });
  }

  bool get _canStream => httpClient != null && streamBaseUrl != null;
  http.Client? get httpClient => widget.httpClient;
  String? get streamBaseUrl => widget.streamBaseUrl;

  // Inputs
  final ScrollController _scrollController = ScrollController();
  final TextEditingController _inputController = TextEditingController();
  final FocusNode _inputFocusNode = FocusNode();

  // Context & Related Data
  String? _selectedCategoryId;
  String _selectedCategoryName = "";
  // The ENGLISH spellings of the sidebar scope — the SSOT the wire speaks.
  // The localized name (_selectedCategoryName) is display-only.
  String _selectedCategoryNameEn = "";
  List<String> _sidebarServiceLabelsEn = [];
  // How many services the sidebar selection named (labels or not).
  int _sidebarServiceCount = 0;
  // The saved tags the live hierarchy can no longer carry — the tags a
  // RESTORED conversation was saved with whose labels vanished. The count
  // above already refuses the follow-up; this names the dead tags in the
  // context bar (the web restores them as unresolved chips), instead of
  // leaving the refusal's cause invisible until the first send. Quiet
  // during a hierarchy outage (an empty tree names every tag dropped —
  // a guess, and the outage is visible in the grid); the recovery
  // re-resolve installs the real verdict.
  List<String> _deadScopeTags = const [];
  // The live hierarchy, indexed once: the EN label vocabulary (what the
  // corpus filters on) and the categories, by key and by English name. Null
  // until the tree loads — then no button is judged broken, because a tree
  // that has not loaded says nothing.
  QuickHelpScopeResolver? _scopeResolver;

  /// The hierarchy has settled — it loaded, or it failed. Derivable from
  /// the two outcomes' own marks (a resolver exists, or the outage flag
  /// is up): a third field would only have to be kept in phase with them.
  bool get _treeSettled => _scopeResolver != null || _treeUnavailable;
  // The hierarchy load has settled — it loaded, or it failed. The Quick
  // Help grid waits for it: a button carries a scope, and the hierarchy
  // is what names it, so a button rendered before the hierarchy is known
  // cannot say whether its scope is valid — and a tap it cannot answer is
  // a dead tap.
  // The hierarchy could not be loaded: it names no scope at all, so every
  // button says so instead of looking healthy and swallowing the tap.
  bool _treeUnavailable = false;
  // The in-flight hierarchy fetch. It runs ONCE: every button is checked
  // against the resolver it builds, and a tap must not start a second one.
  Future<void>? _enTreeFuture;
  // The identity of the Quick Help button whose scope is active — the
  // value the conversation tag carries (quickHelpButtonIdentity: the
  // strict id-only rule, #3383). A tag is never a LABEL: a sidebar
  // selection and a button can carry the same label. The restore
  // resolves buttons by id, on both platforms.
  String? _activeQuickHelpIdentity;
  // The scope state of the ACTIVE Quick Help button against the live
  // hierarchy (stateFor's map): a restored button whose declared labels
  // or category left the hierarchy refuses the follow-up, with a caption
  // naming what is gone — the same refusal the press path gives the tap.
  Map<String, dynamic>? _activeQuickHelpScope;
  // English KB labels for the retriever filter, sourced from a Quick Help button's
  // serviceLabels. Set in _quickHelpPressed, kept for the conversation's turns.
  // Sidebar tree selections use _selectedCategoryId/_selectedCategoryName instead.
  List<String> _activeServiceLabels = [];
  List<dynamic> _relatedDocuments = [];

  // Quick Help Configuration
  List<Map<String, dynamic>> _quickHelpButtons = [];
  Map<String, dynamic> _quickHelpLayout = {};

  // Dialog States
  bool _showNewChatConfirm = false;
  bool _showLoadConfirm = false;
  String? _pendingLoadConversationId;
  bool _showExportDialog = false;
  String _exportFilename = "";
  bool _showSaveDialog = false;
  final TextEditingController _titleController = TextEditingController();

  // Quick Help Overlay Visibility
  bool _showQuickHelpOverlay = true;

  // Welcome message
  late String _welcomeMessage;

  // Cached config and locale
  Map<String, dynamic>? _cachedConfig;
  String _currentLocale = 'en';

  // The locale the Quick Help buttons were last resolved under. A
  // didChangeDependencies locale drift against it re-resolves the
  // buttons (and the active scope's context-bar title) — the marker,
  // not the welcome text, is what says the language changed.
  //
  // Two states:
  //   null — the FIRST load is in flight. That load resolves under the
  //          locale live at its completion and sets the marker itself,
  //          so the mount's own dependency change must not reload.
  //   else — the locale of the last load, WHETHER IT SUCCEEDED OR
  //          FAILED. A failed attempt marks the locale it ran under:
  //          the retry is then scoped to a LOCALE change (the trigger
  //          the pre-fix code used), not to every dependency change —
  //          a keyboard opening must not re-read the asset.
  String? _quickHelpButtonsLocale;

  // The overlay's broken/healthy split, memoized against the inputs it
  // reads: the button list (identity — a reload replaces it), the
  // resolver (identity — a tree fetch or retry replaces it), and the
  // outage flag (the resolver's null is not the outage's fact). The
  // locale marker is deliberately NOT a key: verdicts are
  // locale-independent and the titles live in the button maps, so the
  // only marker move without a button-list replacement (the failed-load
  // catch) could only trigger a re-walk for a result guaranteed
  // identical. While the overlay is open, every build of the chat
  // screen re-ran the resolver walk per button; with the memo the walk
  // runs when one of those inputs moves and a rebuild without one is a
  // field read — the hit path compares fields without building
  // anything.
  ({
    List<Map<String, dynamic>> buttons,
    QuickHelpScopeResolver? resolver,
    bool unavailable,
    QuickHelpPartition partition,
  })?
  _quickHelpPartitionMemo;

  // The locale the sidebar scope's title was last re-fetched under — the
  // drift marker the same way _quickHelpButtonsLocale is one, scoped to
  // its own fetch. A null marker names the state before any fetch: a
  // title the selection itself installed is current, and the first
  // dependency change must not start one. The fetch's completion guard
  // reads it as its staleness fact: a response whose captured locale no
  // longer matches the marker is a stale one (a newer drift started a
  // newer fetch), and its names — of the locale the UI has left — are
  // dropped. Same-locale responses are interchangeable: each carries the
  // join the current inputs produce.
  String? _sidebarTitleLocale;
  // Whether the active scope was installed by a LIVE sidebar selection —
  // the only scope whose context-bar title is the joined localized names
  // a localized tree can re-name. A restore or a button press installs a
  // title from another source (the conversation's edge, the button id)
  // and unsets it; the scope clears unset it through
  // _clearQuickHelpScopeFields.
  bool _sidebarTitleIsSelection = false;

  // The identity of the RESTORED scope whose title the context bar
  // carries: the raw source (the conversation's category, the button)
  // plus the category KEY the localized tree re-names the title by —
  // the ENGLISH hierarchy the scope was resolved against can only name
  // it in English. The record is what "the title source moved" reads:
  // comparing the RAW source (not the derived key alone) keeps two
  // different scopes the hierarchy cannot key distinct, and the key
  // inside it keeps a same-category scope whose key the recovering
  // hierarchy only now supplies distinct from its unnamed self. Null
  // when the title is something else: a live selection's join of
  // service names, a Quick Help button's title (the config reload
  // re-resolves that one by id), a scope-less restore, or no scope at
  // all.
  _RestoredTitleSource? _restoredTitleSource;

  // Per-message, like the web twin: a length watermark counts messages
  // the save loop skips (or that a cleanup delete removed) as saved. One
  // predicate for both cases: a brand-new chat has no saved message
  // either.
  bool get _hasUnsavedChanges =>
      _messages.any((m) => m['isSaved'] != true && _isStorableTurn(m));

  /// Whether a message carries the saved halves of the turn it replaces.
  bool _hasStaleHalves(Map<String, dynamic>? msg) {
    final carried = msg?['_staleHalves'];
    return carried is List && carried.isNotEmpty;
  }

  /// The insertion index of an in-place turn: inside the transcript, never
  /// past its end. ONE clamp for every insertion path.
  int _clampInsertIndex(int index) =>
      index < 0 ? 0 : (index > _messages.length ? _messages.length : index);

  /// Whether a turn belongs in the saved history (the web's
  /// isStorableTurn): a failed turn is not history, except the
  /// interrupted one the backend marked (#2857), and an answer the
  /// server never acknowledged (no done frame, or a blank query id) is
  /// not either; so are a replacement that still carries its fallback
  /// halves, a live pause, and a paused exchange. ONE predicate for the
  /// save loop, the unsaved-changes read, and the wire history.
  bool _isStorableTurn(Map<String, dynamic> msg) {
    if (msg['isError'] == true && !_isInterruptedAnswer(msg)) return false;
    // A retry keeping the original saved pair as the server-side fallback
    // must not save its replacement beside it; a paused turn never joins
    // the conversation until its decision resumes to a completed answer.
    if (_hasStaleHalves(msg)) return false;
    if (msg['agentPause'] is Map) return false;
    if (msg['_pausedExchange'] == true) return false;
    // #3046: a blank query id is no server id — the answer is not history,
    // and the save loop uploads the same trimmed id this gate read.
    return msg['role'] == 'user' || _usableQueryId(msg['queryId']) != null;
  }

  /// The wire history for the conversation-with-labels context (the web
  /// context builder's twin): only completed storable turns enter it, so
  /// a failed or interrupted answer and its question stay out of every
  /// later query (an errored answer also drops its preceding question,
  /// leaving no unanswered half). Paused exchanges are live-only and stay
  /// out too. The just-inserted final user question stays (role user,
  /// not errored), and the synthesized welcome bubble (no queryId) is
  /// dropped. An in-place retry bounds the history at [upTo] (its own
  /// question's index + 1): the re-ask's wire history ends at the
  /// re-asked question, never carrying the later turns.
  List<Map<String, dynamic>> _messagesForApi({int? upTo}) {
    final List<Map<String, dynamic>> transcript = upTo == null
        ? _messages
        : _messages.take(upTo).toList();
    // The just-inserted question at the window's tail always rides the
    // wire — the web twin's exception. A retry's replacement question
    // carries its fallback halves, which _isStorableTurn refuses for the
    // save loop, but the re-ask must still be SEEN by the model it asks.
    final bool hasTailQuestion =
        transcript.isNotEmpty && transcript.last['role'] == 'user';
    bool excluded(Map<String, dynamic> msg) =>
        msg['isError'] == true ||
        msg['agentPause'] is Map<String, dynamic> ||
        (!_isStorableTurn(msg) &&
            !(hasTailQuestion && identical(msg, transcript.last)));
    final Set<Map<String, dynamic>> excludedMessages = {};
    for (final m in transcript) {
      if (m['role'] != 'assistant' || !excluded(m)) continue;
      final question = _triggeringQuestionOf(m);
      if (question != null) excludedMessages.add(question);
    }
    final List<Map<String, dynamic>> out = [];
    for (final m in transcript) {
      if (excluded(m) || excludedMessages.contains(m)) continue;
      out.add({
        'role': m['role'],
        'content': m['actualContent'] ?? m['content'],
      });
    }
    return out;
  }

  /// Marks the user question that triggered [answer] errored, the web
  /// failStream's markTriggeringQuestion twin: a failed exchange leaves
  /// the transcript as a unit, so the save loop and the context skip both
  /// halves. An interrupted answer is stamped separately, never through a
  /// failure, and keeps its question storable (#2857). A resumed pause
  /// decision passes [triggeringQuestion] explicitly: its paused message
  /// was removed and the placeholder sits after any newer turn, so a
  /// backward scan would mark the wrong question.
  void _markTriggeringQuestionFailed(
    Map<String, dynamic>? answer, {
    Map<String, dynamic>? triggeringQuestion,
  }) {
    // The interrupted turn keeps its question (#2857): the honesty
    // marker makes that partial pair storable on purpose, and marking
    // the question would split it. The caller-side sites that can never
    // see an interrupted answer (a freshly built open-failure bubble)
    // simply never trigger this return.
    if (answer != null && _isInterruptedAnswer(answer)) return;
    final Map<String, dynamic>? question =
        triggeringQuestion ??
        (answer == null ? null : _triggeringQuestionOf(answer));
    question?['isError'] = true;
  }

  /// The user question that owns [answer]: the stamped trigger id when the
  /// answer is a resumed pause placeholder (so a newer turn ahead of it in
  /// the list is never mistaken for its question), otherwise the nearest
  /// preceding user message. An explicit id that resolves to no user turn
  /// answers null — never a different question.
  Map<String, dynamic>? _triggeringQuestionOf(Map<String, dynamic> answer) {
    final Object? triggerId = answer['_triggeringQuestionId'];
    if (triggerId == null) return _precedingUserOf(answer);
    final int answerIndex = _messages.indexOf(answer);
    final int end = answerIndex >= 0 ? answerIndex : _messages.length;
    for (int i = 0; i < end; i++) {
      if (_messages[i]['role'] == 'user' && _messages[i]['id'] == triggerId) {
        return _messages[i];
      }
    }
    return null;
  }

  @override
  void initState() {
    super.initState();
    debugPrint("[CHATBOT] Mounting component for user: ${widget.userId}");

    // Initialize default text from I18n
    _conversationTitle = tr('chatbot.newChatTitle');
    _welcomeMessage = _getConfigWelcomeMessage();

    // Through the single-flight wrapper: a bare _loadQuickHelpConfig
    // here left _quickHelpConfigFuture unpopulated, so a startup restore
    // started a SECOND full config parse — and this load's late failure
    // nulled the future of that in-flight second load (a third fetch).
    _ensureQuickHelpConfig();
    _ensureEnTree();
    _titleController.text = _conversationTitle;

    _messages.add(_buildWelcomeMessage());
  }

  /// The transcript's opening bubble. ONE literal for both add sites (the
  /// state's init and the reset path): the bubble test handle's
  /// discriminator (message-bubble-bot-welcome) rides on the id, and a
  /// field added at one site only would silently drop the handle at the
  /// other. At most one welcome bubble exists at a time, so the id stays
  /// stable across resets.
  Map<String, dynamic> _buildWelcomeMessage() => {
    'id': 'welcome',
    'role': 'assistant',
    'content': _welcomeMessage,
    'timestamp': DateTime.now().toIso8601String(),
    'isSaved': true,
  };

  @override
  void dispose() {
    _abandonTurn();
    _scrollController.dispose();
    _inputController.dispose();
    _inputFocusNode.dispose();
    _titleController.dispose();
    super.dispose();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();

    // Track current locale
    _currentLocale = Localizations.localeOf(context).languageCode;

    // The Quick Help buttons are per-locale text: a switch re-resolves
    // them by the LOCALE they were last resolved under. The welcome
    // message is not the trigger — a deployment whose welcome text is a
    // plain, locale-invariant string would otherwise pin the cards (and
    // the active scope's context-bar title) to one language.
    if (shouldReloadQuickHelpButtons(
      loadedLocale: _quickHelpButtonsLocale,
      currentLocale: _currentLocale,
    )) {
      _startQuickHelpConfigReload();
    }

    // A sidebar scope's context-bar title is the JOIN of the localized
    // service names the panel installed it with — a locale switch leaves
    // those names in the language they were picked under, while the web
    // re-maps its chips from the per-locale tree it re-fetches. A RESTORED
    // scope's title is the category its conversation's edge names, which
    // the ENGLISH hierarchy the restore resolved against can only name in
    // English. A drift re-fetches the hierarchy in the CURRENT locale —
    // display only, the wire keeps the stored ENGLISH labels — and
    // re-titles the bar from it, whichever of the two sources the active
    // title has. The marker is consumed by every dependency change,
    // whether or not a title is re-fetched: the FIRST marking is not a
    // drift (the title the selection installed is current), and a marker
    // left behind would hide the NEXT switch. A failed fetch marked its
    // locale — the retry is scoped to the next one.
    final bool titleDrift = isLocaleDrift(
      loadedLocale: _sidebarTitleLocale,
      currentLocale: _currentLocale,
    );
    _sidebarTitleLocale = _currentLocale;
    if (titleDrift &&
        (sidebarTitleFollowsLocale(
              fromSelection: _sidebarTitleIsSelection,
              activeIdentity: _activeQuickHelpIdentity,
              serviceCount: _sidebarServiceCount,
              serviceLabelsEn: _sidebarServiceLabelsEn,
            ) ||
            restoredScopeTitleFollowsLocale(
              fromSelection: _sidebarTitleIsSelection,
              activeIdentity: _activeQuickHelpIdentity,
              categoryKey: _restoredTitleSource?.key,
            ))) {
      _fetchSidebarTitleTree();
    }

    // Check for language changes and update welcome message
    _refreshWelcomeMessage();
  }

  String _getConfigWelcomeMessage() {
    // The rule lives in the config layer, where it is unit-tested: a
    // configuration that declares no usable message leaves the built-in
    // greeting in place. The ADOPTED runtime config is the fallback
    // while the widget's own cache is still cold (#1211): the startup
    // load is gated before the first frame, so the configured greeting
    // is on screen at the FIRST render — the web is config-ready at
    // mount, and a runtime-declared message must not flash past a
    // built-in one.
    final resolved = resolveWelcomeMessage(
      _cachedConfig ?? GenieAiConfig.config,
      _currentLocale,
    );
    return resolved ?? tr('chatbot.welcomeMessage');
  }

  /// Recomputes the welcome message under the CURRENT config and locale.
  ///
  /// The config load is asynchronous: the first render ran before the
  /// config was cached, and the load's completion — not only a locale
  /// switch — must land the configured message (the web is config-ready
  /// at mount). The FIELD always follows, so a New Chat opened after the
  /// load seeds the configured text; the VISIBLE bubble follows only
  /// while NO conversation is open — the first bubble of a restored
  /// conversation is history, not the welcome slot.
  void _refreshWelcomeMessage() {
    final String newWelcomeMessage = _getConfigWelcomeMessage();
    if (_welcomeMessage == newWelcomeMessage) {
      return;
    }
    if (_currentConversationId == null &&
        _messages.isNotEmpty &&
        _messages.first['role'] == 'assistant' &&
        _messages.first['content'] == _welcomeMessage) {
      setState(() {
        _messages.first['content'] = newWelcomeMessage;
      });
    }
    _welcomeMessage = newWelcomeMessage;
  }

  /// The Quick Help configuration load, once started. A restore that
  /// needs the buttons (a Quick Help tag is a button id) awaits this —
  /// resolving a tag against a config that has not parsed yet loses the
  /// conversation's scope.
  Future<void>? _quickHelpConfigFuture;

  Future<void> _ensureQuickHelpConfig() {
    // A failed load is not cached: the next need for the buttons retries
    // it (the tree's fetch does the same).
    return _quickHelpConfigFuture ??= _loadQuickHelpConfig().whenComplete(() {
      if (_quickHelpLoadFailed) _quickHelpConfigFuture = null;
    });
  }

  /// A FORCED reload (a locale drift). The single-flight wrapper caches a
  /// completed load, so a reload cannot go through it as-is: the cached
  /// future is invalidated and the wrapper re-entered, which re-resolves
  /// the config under the wrapper's own failure policy — a restore
  /// arriving mid-reload awaits THIS load, not a duplicate one.
  ///
  /// One reload at a time. A reload over a CACHED config resolves in
  /// memory and finishes inside the dependency change that triggered it;
  /// a reload after a FAILED load has nothing cached and reads the asset
  /// asynchronously — and a second dependency change arriving then would
  /// start a concurrent load, whose late failure would null the tracked
  /// future of the load still in flight.
  bool _quickHelpReloadInFlight = false;

  void _startQuickHelpConfigReload() {
    if (_quickHelpReloadInFlight) return;
    _quickHelpReloadInFlight = true;
    _quickHelpConfigFuture = null;
    _ensureQuickHelpConfig().whenComplete(() {
      _quickHelpReloadInFlight = false;
    });
  }

  bool _quickHelpLoadFailed = false;

  Future<void> _loadQuickHelpConfig() async {
    _quickHelpLoadFailed = false;
    try {
      // The RUNTIME configuration wins when the startup load adopted
      // one (#1211): the deployment's served file, fetched once, is
      // what the web re-resolves too. The adoption test is the load
      // having SUCCEEDED (isLoaded), not the map being non-empty: an
      // empty served document is a legal bare deployment, and the
      // bundled cards must not resurface behind it. The bundled asset
      // is the fallback for the not-adopted case (transport failure,
      // offline start). A reload (a locale drift) re-resolves the
      // CACHED parse instead of re-reading the source — the same rule
      // the web states for its own re-resolve. A failed first load
      // caches nothing, so its retry re-reads.
      Map<String, dynamic> config;
      if (_cachedConfig != null) {
        config = _cachedConfig!;
      } else if (GenieAiConfig.isLoaded) {
        config = GenieAiConfig.config;
      } else {
        // The not-adopted fallback reads the bundled asset RAW — outside
        // the load gate's authority (the gate lives in
        // GenieAiConfig._adopt, #3383). Gate it HERE: the runtime must
        // not render, through this second read path, the very document
        // the gate just refused. The throw lands in the catch below as
        // a failed load (a retry on the next locale drift, or the next
        // ensure call) — never ungated cards.
        config = jsonDecode(
          await rootBundle.loadString(GenieAiConfig.bundledConfigAsset),
        );
        validateQuickHelpButtons(config);
      }
      // A setState after dispose is a FlutterError in debug and E2E runs
      // — the same guard the other async loaders carry. A locale switch
      // can start this load and unmount the screen before it lands.
      if (!mounted) return;

      // Cache the config for later use
      _cachedConfig = config;

      // The config just landed: the welcome message it declares lands
      // NOW - before the Quick Help section is parsed, so a malformed
      // button cannot keep the greeting stale.
      _refreshWelcomeMessage();

      // The section pipeline — descent, container guards, hidden filter,
      // per-entry skip, button parse, dedupe — runs beside the other
      // config rules, where it is unit-tested; the widget keeps only
      // cache, mount and state.
      final (layout, buttons) = parseQuickHelpConfig(config, _currentLocale);

      setState(() {
        _quickHelpLayout = layout;
        // The id is the button's IDENTITY. Two cards sharing one is a
        // configuration error the load gate refuses (#3383) — a
        // gate-passing document never reaches the parse with one; the
        // parse's first-wins dedupe is the defensive copy for the
        // hand-built shapes (the web's parse carries none — its gate is
        // the only rule there).
        _quickHelpButtons = buttons;
        // The locale these titles were resolved under — the drift marker
        // didChangeDependencies reloads on.
        _quickHelpButtonsLocale = _currentLocale;
        // The config just settled: a restore resolved while it was
        // unavailable re-resolves now (button tags read as dead sidebar
        // tags against an empty button list).
        _maybeReResolveRestoredScope();
        // A locale switch reloaded the buttons in the new language: the
        // context bar's title of an ACTIVE Quick Help scope follows, by
        // id. The restore path above only re-resolves a scope it still
        // owns — a PRESSED scope would otherwise keep the title of the
        // language it was pressed under (the web re-titles the same way
        // on its locale watcher). A sidebar scope has no active button
        // id and keeps its own name.
        final activeTitle = activeQuickHelpTitleFor(
          _quickHelpButtons,
          _activeQuickHelpIdentity,
        );

        if (activeTitle != null) {
          _selectedCategoryName = activeTitle;
        }
      });
    } catch (e) {
      debugPrint("[CHATBOT] Failed to load genie-ai-config.json: $e");
      _quickHelpLoadFailed = true;
      // The attempt ran under this locale, whether it succeeded or not:
      // a marker left at the OLD locale would hide the failure for the
      // rest of the session (the buttons would never speak the new
      // language), and a marker of "nothing resolved" would re-read the
      // asset on every dependency change.
      _quickHelpButtonsLocale = _currentLocale;
    }
  }

  void _updateQuickHelpVisibility() {
    final bool hasInteraction = _messages.any(
      (m) =>
          m['role'] == 'user' ||
          (m['role'] == 'assistant' && m['content'] != _welcomeMessage),
    );

    setState(() {
      _showQuickHelpOverlay = !hasInteraction;
    });
    widget.onChatStateChanged?.call();
  }

  /// The overlay's broken/healthy split, memoized (see the memo field
  /// beside the locale marker): the walk runs when the buttons, the
  /// resolver, the outage flag or the locale moved; a rebuild without
  /// such a move reads the record, compared field-wise so the hit path
  /// builds nothing.
  QuickHelpPartition _quickHelpOverlayPartition() {
    final memo = _quickHelpPartitionMemo;
    final buttons = _quickHelpButtons;
    final resolver = _scopeResolver;
    final unavailable = _treeUnavailable;
    if (memo != null &&
        identical(memo.buttons, buttons) &&
        identical(memo.resolver, resolver) &&
        memo.unavailable == unavailable) {
      return memo.partition;
    }
    final partition = quickHelpPartitionButtons(
      buttons,
      (button) => unavailable
          ? QuickHelpScopeResolver.unavailableScopeFor(button)
          : (resolver?.stateFor(button) ?? QuickHelpScopeResolver.pending),
    );
    _quickHelpPartitionMemo = (
      buttons: buttons,
      resolver: resolver,
      unavailable: unavailable,
      partition: partition,
    );
    return partition;
  }

  /// The scope facts BOTH send paths encode onto the wire — ONE argument
  /// list, read once per send: Quick Help sets _activeServiceLabels;
  /// sidebar sets the category; the category id speaks its own
  /// truthiness ('' and 'general' name NO scope). A second hand-synced
  /// call site is the drift that once sent the fallback's question over
  /// the whole corpus while the chip promised a filtered one.
  ({bool hasContext, String? categoryLabelEn, List<String> serviceLabels})
  get _wireScopeFacts => queryScopeFacts(
    categoryId: _selectedCategoryId,
    categoryNameEn: _selectedCategoryNameEn,
    serviceLabels: _activeServiceLabels,
    sidebarServiceLabels: _sidebarServiceLabelsEn,
  );

  void _scrollToBottom({bool animated = true}) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scrollController.hasClients) {
        final double maxScroll = _scrollController.position.maxScrollExtent;
        if (animated) {
          _scrollController.animateTo(
            maxScroll,
            duration: const Duration(milliseconds: 300),
            curve: Curves.easeOut,
          );
        } else {
          _scrollController.jumpTo(maxScroll);
        }
      }
    });
  }

  /// Whether the streaming placeholder is the transcript's last row: a
  /// tail row may show the in-flight indicator at the end; an in-place
  /// retry renders it inside the replaced turn instead.
  bool get _streamTargetIsTail {
    final id = _streamingPlaceholderId;
    if (id == null || _messages.isEmpty) return true;
    return _messages.last['id'] == id;
  }

  Widget _buildStreamingIndicator() {
    final tokens = ThemeManager().tokens;
    if (_agentLineActive) {
      return AgentActivityLine(
        status: _agentStatus,
        operation: _agentOperation,
      );
    }
    return Padding(
      // The test handle the web declares on the same surface
      // (streaming-indicator).
      key: const ValueKey('streaming-indicator'),
      padding: const EdgeInsets.symmetric(vertical: DsSpacing.md),
      child: Row(
        children: [
          const DsSpinner(size: DsSpinnerSize.sm, strokeWidth: 2),
          const SizedBox(width: 12),
          // The label flexes: the row's full width is the list's, and the
          // localized strings clip on phone widths otherwise.
          Expanded(
            child: Text(
              _isStreaming ? tr('chatbot.generating') : tr('chatbot.thinking'),
              style: TextStyle(color: tokens.fg),
            ),
          ),
        ],
      ),
    );
  }

  /// The live hierarchy at locale=en — the label vocabulary the corpus
  /// filters on. The fetch runs once per SUCCESS: a failed one is not
  /// cached, so the next need for the hierarchy retries it — one
  /// transient error must not disable every scope for the whole session.
  Future<void> _ensureEnTree() {
    return _enTreeFuture ??= _fetchEnTree().whenComplete(() {
      if (_treeUnavailable) _enTreeFuture = null;
    });
  }

  /// Applies a resolved conversation scope to the chat state. Called by
  /// the restore and by the hierarchy-retry re-resolve — the SAME
  /// mapping, never two copies of it.
  void _applyRestoredScope(ConversationScope scope) {
    // The title source the scope carried BEFORE this apply: the
    // hierarchy-retry re-resolve re-applies the SAME scope, and
    // re-installing its title would clobber the localized name a drift
    // fetch committed. The install below happens only when the source
    // moved.
    final previousSource = _restoredTitleSource;
    _selectedCategoryId = scope.categoryId;
    _selectedCategoryNameEn = scope.categoryNameEn ?? '';
    // A restored scope's title comes from the conversation's edge and the
    // button list, not from a live selection's join.
    _sidebarTitleIsSelection = false;
    // A SIDEBAR scope's title is the CATEGORY the conversation's edge
    // names, and the ENGLISH tree the resolver reads can only name it in
    // English. The category KEY is what the localized tree re-names it by
    // — on the restore below and on every locale switch — resolved
    // through the same hierarchy that named the scope, so the re-title
    // names the entity the installed title names. A Quick Help scope's
    // title is its BUTTON's own localized title — the same thing the
    // press and the web show — and the config reload re-resolves it by
    // id, never through the category. The key is recorded exactly when
    // the hierarchy NAMES the category on the wire — the same predicate
    // (the nameEN lookup) the scope's own health check applies: an entry
    // the EN tree can filter on but not display still records its key,
    // and the localized fetch may name it where the ENGLISH tree could
    // not. The SOURCE is recorded for every scope that DECLARES one —
    // an unkeyable category still owns the bar until another scope
    // replaces it, and a BUTTON scope always records its source (the
    // moved guard must see the button appear or vanish), whatever its
    // effective category. A BUTTON-LESS restore of 'general' (the
    // no-scope placeholder) records nothing: it names no category whose
    // title could move.
    final String? restoredKey =
        scope.quickHelpButtonId == null && scope.categoryNameEn != null
        ? _scopeResolver?.categoryIdFor(scope.categoryId)
        : null;
    _restoredTitleSource =
        scope.quickHelpButtonId != null ||
            declaresCategoryScope(scope.categoryId)
        ? (
            categoryId: scope.categoryId,
            buttonId: scope.quickHelpButtonId,
            key: restoredKey,
          )
        : null;
    // The button the conversation's tag names — ONE lookup (the same
    // shared one the locale re-title reads), and both reads below
    // (the title, the outage state) resolve the same entity. The
    // RESERVED just-chat scope is titled and judged WITHOUT a button —
    // the web builds its chip from the id alone — so the lookup is
    // skipped here; the locale re-title, like the web's own chip-id
    // remap, may still meet a config entry that declares the id.
    final bool reservedJustChat = scope.quickHelpButtonId == justChatTagId;
    final button = reservedJustChat
        ? null
        : quickHelpButtonById(_quickHelpButtons, scope.quickHelpButtonId);
    // An EMPTY title is no title (the same rule the locale re-title
    // applies): the saved category name is the fallback, never a blank
    // context bar. The install happens only when the title source MOVED —
    // the first apply, a category the recovering tree now names, a button
    // the configuration swapped. An unchanged source's title is whatever
    // is installed — possibly the localized name a drift fetch just
    // committed — and re-installing the resolver's ENGLISH spelling over
    // it would clobber the bar and force a repair fetch on every switch.
    // A button whose TEXT the config changed is re-titled by the reload's
    // own id lookup right after this re-apply.
    final bool titleSourceMoved = previousSource != _restoredTitleSource;
    if (titleSourceMoved) {
      _selectedCategoryName = reservedJustChat
          ? tr('chatbot.justChat')
          : quickHelpTitleOf(button) ?? scope.categoryName ?? '';
    }
    _activeQuickHelpIdentity = scope.quickHelpButtonId;
    // A restore resolved during a hierarchy OUTAGE carries a verdict
    // the outage resolver produced (unavailableScopeFor at the source)
    // — the refusal names the outage, never a configuration problem
    // computed over an empty tree. No re-stamping here.
    _activeQuickHelpScope = scope.quickHelpScopeState;
    // A Quick Help scope narrows the FIRST follow-up by its declared
    // labels (the mobile's one-turn scope); the sidebar labels that
    // were selected BESIDE it keep narrowing the whole conversation —
    // a conversation can carry both, and the web restores both.
    _activeServiceLabels = scope.quickHelpButtonId == null
        ? const []
        : scope.serviceLabelsEn;
    // Both branches of the resolver set this field — a sidebar
    // scope's filter labels are its sidebar labels, a Quick Help
    // scope carries the ones selected beside the button.
    _sidebarServiceLabelsEn = scope.sidebarLabelsEn;
    // The tags the restore could not carry, named in the context bar.
    // The caption only states what a SETTLED source pair judged: an
    // empty tree reads every label dropped, and a configuration with no
    // successful parse yet — failed, or mid-read (the load resets its
    // flag at START) — has no button index, so a live button id would
    // fall to the sidebar branch and be captioned as a dead tag. The
    // cache is the settled mark: set only by a parse that succeeded.
    // The caption stays quiet (the outage is visible in the grid), and
    // the recovery re-resolve re-applies the real verdict.
    _deadScopeTags = _treeUnavailable || _cachedConfig == null
        ? const []
        : scope.droppedTags;
    // How many sidebar tags the conversation was saved with: a tag
    // the hierarchy no longer carries is dropped from the labels, and
    // the send guard refuses it instead of letting it vanish.
    _sidebarServiceCount = scope.sidebarTagCount;
    // The title just (re-)installed names the category in ENGLISH (the
    // resolver's tree is the wire's vocabulary). The localized tree
    // re-names it in the UI's language — the same re-title a locale
    // switch performs. For an English UI the ENGLISH tree IS the
    // localized one: the fetch would answer with the name the bar
    // already shows. An unchanged source re-applied by the re-resolve
    // keeps its installed title and starts no fetch of its own.
    if (titleSourceMoved &&
        _restoredTitleSource?.key != null &&
        _currentLocale != 'en') {
      _fetchSidebarTitleTree();
    }
  }

  /// Re-resolves the RESTORE's scope against whichever source just
  /// settled (the tree, the Quick Help config): a restore resolved
  /// during an outage of either froze its scope against empty data. Only
  /// when the restore still OWNS the scope — a user action since (epoch
  /// moved) means the saved scope no longer applies. The ownership rule
  /// lives in one predicate; a restore with NO tags (a category-only
  /// scope) is re-resolved too.
  void _maybeReResolveRestoredScope() {
    if (!shouldReResolveRestoredScope(
      restoredTags: _restoredTags,
      restoredCategoryKey: _restoredCategoryKey,
      restoredScopeEpoch: _restoredScopeEpoch,
      scopeEpoch: _scopeEpoch,
      hierarchyReady: _scopeResolver != null,
    )) {
      return;
    }
    final scope = ConversationScopeResolver(
      hierarchy: _scopeResolver!,
      quickHelpButtons: _quickHelpButtons,
    ).resolve(tags: _restoredTags, categoryKey: _restoredCategoryKey);
    _applyRestoredScope(scope);
  }

  Future<void> _fetchEnTree() async {
    try {
      final categoriesApi = ref.read(serviceCategoriesApiProvider);
      // A BOUNDED fetch: a request that never answers left the
      // hierarchy 'loading' forever — _isLoading stayed true, the send
      // returned early and the chat was unusable. The generated client
      // carries no timeout of its own (it is generated code), so the
      // bound is applied here: a timeout is the visible FAILED state
      // the captions describe.
      final response = await categoriesApi
          .apiServiceCategoriesCategoriesGetWithHttpInfo(locale: 'en')
          .timeout(_treeFetchTimeout);
      if (!mounted) return;
      if (response.statusCode == 200) {
        final tree = jsonDecode(response.body) as List<dynamic>;
        setState(() {
          _scopeResolver = QuickHelpScopeResolver(tree);
          // A retry that succeeded ends the outage: the cards are checked
          // against the tree that IS here now, not against the one that
          // failed to load.
          _treeUnavailable = false;
          // A restore resolved during an outage froze its whole scope
          // against an empty tree — a successful retry must RE-RESOLVE
          // it. The config retry below runs the same recovery.
          _maybeReResolveRestoredScope();
        });
        return;
      }
      _markTreeUnavailable();
    } catch (e) {
      debugPrint("[CHATBOT] EN tree fetch failed: $e");
      _markTreeUnavailable();
    }
  }

  /// The hierarchy could not be loaded: it names no scope, so every scope
  /// is unverifiable — and every button says so.
  void _markTreeUnavailable() {
    if (!mounted) return;
    setState(() {
      _treeUnavailable = true;
    });
  }

  /// The DISPLAY-only localized hierarchy fetch behind the sidebar
  /// scope's locale re-title. The EN tree above stays the wire's
  /// vocabulary; this one only names what the user reads.
  Future<void> _fetchSidebarTitleTree() async {
    // The scope the title will be rebuilt for, captured now: a fetch is
    // only allowed to re-title THE SELECTION it was started for. A
    // selection that changes while the fetch is in flight installs its
    // OWN localized names, and this response — of the locale the UI may
    // have left — must not overwrite them. A RESTORED scope's title is
    // captured the same way, as the source record whose key the
    // conversation's edge carries.
    final List<String> labels = List<String>.of(_sidebarServiceLabelsEn);
    final int serviceCount = _sidebarServiceCount;
    final _RestoredTitleSource? restoredSource = _restoredTitleSource;
    final String locale = _currentLocale;
    try {
      final categoriesApi = ref.read(serviceCategoriesApiProvider);
      final response = await categoriesApi
          .apiServiceCategoriesCategoriesGetWithHttpInfo(locale: locale)
          .timeout(_treeFetchTimeout);
      // A newer drift superseded this fetch, or the widget left.
      if (!mounted || locale != _sidebarTitleLocale) return;
      if (response.statusCode != 200) return;
      final tree = jsonDecode(response.body) as List<dynamic>;
      // A restored scope's title is its CATEGORY's display name, read by
      // the key the conversation's edge carries. The scope must still be
      // the one the fetch was started for: a live selection, a button
      // press or another restore since the fetch started cleared or
      // replaced the source, and the comparison alone drops the response.
      // All-or-nothing, the live join's own rule: the tree must name the
      // category, or the title the restore installed stands.
      if (restoredSource != null) {
        if (_restoredTitleSource != restoredSource) return;
        final String? categoryTitle = localizedCategoryDisplayNamesOf(
          tree,
        )[restoredSource.key];
        if (categoryTitle == null) return;
        setState(() {
          _selectedCategoryName = categoryTitle;
        });
        return;
      }
      // The scope the fetch was started for must still be the scope
      // installed — the capture rule lives beside the other sidebar
      // rules, where it is clause-tested.
      if (!sidebarTitleCaptureMatchesSelection(
        capturedLabels: labels,
        capturedCount: serviceCount,
        labels: _sidebarServiceLabelsEn,
        count: _sidebarServiceCount,
        fromSelection: _sidebarTitleIsSelection,
        activeIdentity: _activeQuickHelpIdentity,
      )) {
        return;
      }
      final title = sidebarScopeTitleFor(labels, localizedDisplayNamesOf(tree));
      // The tree names every stored label, or the title stays as it is —
      // a partial join would show a scope narrower than the one the
      // query filters on.
      if (title == null) return;
      setState(() {
        _selectedCategoryName = title;
      });
    } catch (e) {
      debugPrint("[CHATBOT] Localized tree fetch failed: $e");
    }
  }

  String _quickHelpErrorCaption(Map<String, dynamic> scope) {
    if (scope['unavailable'] as bool? ?? false) {
      return tr('chatbot.quickHelpScopeUnavailable');
    }
    final missing = (scope['missingLabels'] as List).cast<String>();
    final parts = <String>[];
    if (missing.isNotEmpty) {
      // Through the i18n service's own substitution: the web half of
      // this MR documented a hand-rolled replaceAll as exactly the bug
      // a locale copy edit re-introduces.
      parts.add(
        tr('chatbot.quickHelpLabelGone', args: {'labels': missing.join(', ')}),
      );
    }
    if (scope['categoryMissing'] == true) {
      parts.add(tr('chatbot.quickHelpCategoryGone'));
    }
    return parts.join(' ');
  }

  void setCategoryContext(
    String categoryId,
    String categoryName, {
    String categoryNameEn = '',
    List<String> serviceLabelsEn = const [],
    int serviceCount = 0,
  }) {
    setState(() {
      // A sidebar selection REPLACES the Quick Help scope: the two are
      // alternative ways of scoping the same query.
      _clearQuickHelpScopeFields();
      _selectedCategoryId = categoryId;
      _selectedCategoryName = categoryName;
      _selectedCategoryNameEn = categoryNameEn;
      // A LIVE selection installs this title (a non-empty serviceCount —
      // the clear's empty payload is not one): it is the one shape a
      // localized tree can re-name on a locale switch. The write lands
      // AFTER the clear, whose own rule unsets the flag.
      _sidebarTitleIsSelection = serviceCount > 0;
      _sidebarServiceLabelsEn = serviceLabelsEn;
      // How many services the selection named, beside the labels that
      // carry an EN translation. The send guard refuses when a picked
      // one contributed no label (its scope cannot be named).
      _sidebarServiceCount = serviceCount;
    });
  }

  Future<void> loadConversation(String conversationId) async {
    if (_isStreaming) return;
    if (_hasUnsavedChanges) {
      _pendingLoadConversationId = conversationId;
      setState(() => _showLoadConfirm = true);
    } else {
      await _loadConversationDirect(conversationId);
    }
  }

  // The restore's staleness guard: a slower load must never commit over
  // a newer one (the web's loadSeq, ported — the scope block added an
  // await into the window).
  int _loadSeq = 0;

  // The epoch of the LAST USER scope action (a card press, a sidebar
  // pick, a reset). A restore whose awaits outlive a user action must
  // not commit the conversation's saved scope OVER the one the user just
  // chose — loadSeq guards newer LOADS, this guards user actions.
  int _scopeEpoch = 0;
  // The restore's raw inputs, kept so a hierarchy retry that SUCCEEDS
  // can re-resolve the whole scope (a restore resolved during an outage
  // froze labels, count and names against an empty tree). Null when no
  // restore owns the current scope.
  List<dynamic>? _restoredTags;
  String? _restoredCategoryKey;
  int? _restoredScopeEpoch;

  Future<void> _loadConversationDirect(String conversationId) async {
    // The reset advances _loadSeq; this load claims the value its own
    // reset produced, so any later reset or load invalidates it.
    _resetChat(keepLoading: true);
    final seq = _loadSeq;
    setState(() => _isLoading = true);

    try {
      final cleanId = conversationId.replaceFirst('conversations/', '');
      final chatHistoryApi = ref.read(chatHistoryApiProvider);
      final res = await chatHistoryApi
          .apiChatConversationsConversationIdGetWithHttpInfo(cleanId);
      if (res.statusCode != 200) {
        throw Exception("Failed to load conversation: ${res.statusCode}");
      }

      final Map<String, dynamic> conv = jsonDecode(res.body);
      // The fetch resolved — a NEWER load may have landed while it was
      // in flight. The transcript commit carries the SAME seq guard the
      // scope commit below has: without it, a superseded-but-slower load
      // overwrote the newer conversation's messages with its own while
      // its scope commit was correctly thrown away.
      if (!mounted || seq != _loadSeq) return;

      List<Map<String, dynamic>> loadedMessages = [];
      if (conv['messages'] != null && conv['messages'] is List) {
        loadedMessages = (conv['messages'] as List).map((m) {
          // One shape guard for every metadata read (`_metadataOf`): a
          // corrupted record (a scalar where the map belongs) must degrade
          // the FIELDS, not fail the whole conversation load.
          final Map<String, dynamic>? metadata = _metadataOf(m['metadata']);
          final entry = {
            'id': m['_id'] ?? m['id'],
            'role': m['sender'] == 'user' ? 'user' : 'assistant',
            'content': m['content'],
            'timestamp': m['timestamp'],
            'isSaved': true,
            // The stored record's key: a retry of this turn deletes the
            // saved half through it.
            'serverId': m['_key'],
            // The server's query link: the storable predicate requires
            // it on an assistant turn, so a restored answer stays in the
            // follow-up context; it is also the feedback POST's target
            // and what the footer gates on. Absent on a legacy record
            // the join could not resolve.
            'queryId': m['queryId'],
            // The served record carries the score under the metadata map
            // (the web twin reads msg.metadata?.confidence_score); the
            // top-level read is kept for legacy records that wrote it there.
            'confidence': metadata?['confidence_score'] ?? m['confidence'],
            'metadata': metadata,
            // Whatever the live path sets, the restore sets too — the
            // restored conversation speaks the same verdict truth table
            // (the is_grounded derivation the web's own restore applies).
            'isGrounded': metadata?['is_grounded'],
            // Whether the answer the record carries is an untranslated
            // English original (the persisted translation_status, where
            // the lane persisted it): without this, a failed translation
            // restores as if its answer were a delivered translation —
            // the untranslated caption vanishes and the scope caption
            // (which a translation does not inherit) shows in its place.
            'translationFailed': isTranslationFailed(metadata),
            'sources':
                metadata?['sources'] ?? metadata?['source_documents'] ?? [],
          };
          // The persisted marker rides the metadata map verbatim: the
          // shared stamp derives the interrupted state from it — the same
          // read the live finalize folds into the map it builds (#2857).
          _stampInterruptedAnswer(entry);
          return entry;
        }).toList();
      }

      // The scope the conversation was asked in: its category, and the
      // labels it was narrowed by. The hierarchy NAMES the scope, so the
      // tree is awaited first — a scope that cannot be named must not
      // leave the follow-up unscoped, and an unscoped query answers from
      // the whole corpus.
      // The scope is resolved against BOTH async sources: the hierarchy
      // (a category key is named through it) and the Quick Help config
      // (a Quick Help tag is a button id). Waiting for the one and not
      // the other drops the scope of the other kind of tag.
      final scopeEpoch = _scopeEpoch;
      final restoredTags = conv['tags'] is List
          ? conv['tags'] as List<dynamic>
          : null;
      final restoredCategoryKey = _conversationCategoryKey(conv);
      await Future.wait([_ensureEnTree(), _ensureQuickHelpConfig()]);
      // A NEWER load replaced this one: it owns the view.
      if (!mounted || seq != _loadSeq) return;
      // A USER scope action while the fetches were pending keeps that
      // scope: the transcript still restores, the saved scope does not
      // override the one the user chose.
      ConversationScope? scope;
      if (scopeEpoch == _scopeEpoch) {
        // The outage resolver answers when the tree is DOWN — the same
        // precedence the grid reads (_treeUnavailable first, never
        // "resolver exists means healthy") — so a restore can never
        // resolve against a stale tree.
        final hierarchy = _treeUnavailable || _scopeResolver == null
            ? QuickHelpScopeResolver.unavailable()
            : _scopeResolver!;
        scope = ConversationScopeResolver(
          hierarchy: hierarchy,
          quickHelpButtons: _quickHelpButtons,
        ).resolve(tags: restoredTags, categoryKey: restoredCategoryKey);
      }
      // The transcript commits WITH the scope, after the scope wait: a
      // restored turn's Retry must never render before the scope it
      // rides is restored (the web restore's rule).
      setState(() {
        _currentConversationId = conv['_id'] ?? conv['_key'];
        _conversationTitle = conv['title'] ?? tr('chatbot.newChatTitle');
        _titleController.text = _conversationTitle;
        _messages = loadedMessages;
        if (scope != null) {
          _restoredTags = restoredTags;
          _restoredCategoryKey = restoredCategoryKey;
          _restoredScopeEpoch = scopeEpoch;
          _applyRestoredScope(scope);
        }
      });

      List<dynamic> accumulatedDocs = [];
      for (final msg in loadedMessages.reversed) {
        // The one-home sources guard (review round 1): a corrupted
        // record's sources (a Map, a String) contributes nothing to the
        // sidebar accumulation — the load degrades the field, it never
        // throws.
        final List<dynamic>? sources = _sourcesOf(msg['sources']);
        if (msg['role'] == 'assistant' && sources != null) {
          accumulatedDocs = _mergeUniqueDocs(accumulatedDocs, sources);
        }
      }

      _relatedDocuments = accumulatedDocs;
      widget.onRelatedDocumentsUpdate(_relatedDocuments);

      widget.onRefreshSidebar();
      _scrollToBottom(animated: false);
      _updateQuickHelpVisibility();
    } catch (e) {
      NotificationService.error(tr('chatbot.loadError'));
      debugPrint("[CHATBOT] Load error: $e");
    } finally {
      // The load AWAITS the hierarchy and the config before it commits
      // its scope: the user can navigate away inside that window, and a
      // setState after dispose is a FlutterError in debug and E2E runs.
      // The SEQ gate keeps a superseded load's finally from killing the
      // spinner of the NEWER load that replaced it.
      if (mounted && seq == _loadSeq) {
        setState(() => _isLoading = false);
      }
    }
  }

  void startNewChat() {
    if (_isStreaming) return;
    if (_hasUnsavedChanges) {
      setState(() => _showNewChatConfirm = true);
    } else {
      _resetChat();
    }
  }

  void _resetChat({bool keepLoading = false}) {
    // The reset is a termination site too: an opening request and its
    // silence watch are abandoned with the transcript. A restore in
    // flight loses ownership the same way: the loader's own reset runs
    // BEFORE it claims its seq, so it invalidates only older loads.
    _loadSeq++;
    _abandonTurn();
    setState(() {
      _resetAgentActivityLine();
      _currentConversationId = null;
      _conversationTitle = tr('chatbot.newChatTitle');
      _titleController.text = _conversationTitle;
      _messages = [];
      _relatedDocuments = [];
      if (!keepLoading) _isLoading = false;
      // A new chat inherits NOTHING from the previous one: a scope left
      // standing would filter the new conversation's questions and be
      // written into its tags at save time.
      _selectedCategoryId = null;
      _selectedCategoryName = '';
      _selectedCategoryNameEn = '';
      _sidebarServiceLabelsEn = [];
      _sidebarServiceCount = 0;
      _clearQuickHelpScopeFields();
    });
    widget.onRelatedDocumentsUpdate([]);
    _inputController.clear();

    _messages.add(_buildWelcomeMessage());
    _updateQuickHelpVisibility();
  }

  /// Clears the activity line's per-turn state. Called at every turn
  /// boundary — send start, reset, and every terminal path — so a stale
  /// collapse can never suppress a later turn's in-flight row.
  void _resetAgentActivityLine() {
    _agentLineActive = false;
    _agentChunkSeen = false;
    _agentOperation = null;
    _agentStatus = 'started';
  }

  /// The tri-state grounding verdict a message's metadata carries
  /// (`grounded` | `ungrounded` | `unverified`), or null when it has none
  /// — a legacy turn (its metadata never carries the field), which then
  /// decides its answer warning from `is_grounded` alone. Live and
  /// restored messages share this one derivation, so the truth table
  /// renders identically on both.
  String? _groundingStatusOf(Map<String, dynamic> msg) {
    final status = _metadataOf(msg['metadata'])?['grounding_status'];
    return status is String && status.isNotEmpty ? status : null;
  }

  /// The message's metadata as the typed map, or null — one shape guard
  /// for every metadata read: a corrupted record (a scalar where the map
  /// belongs) degrades the fields, not the load.
  Map<String, dynamic>? _metadataOf(dynamic raw) =>
      raw is Map<String, dynamic> ? raw : null;

  /// The interrupted-answer stamp (#2857): a truncated agent answer
  /// persists as a COMPLETE turn whose metadata carries the backend's
  /// `answer_interrupted` honesty marker (agent-frame-writer.js) — the
  /// streamed finalize folds the metadata frame's marker into the same
  /// map, and the non-streaming response and the persisted record carry
  /// it verbatim. Every surface that receives the message derives the
  /// interrupted state through this ONE read, so the arms cannot drift:
  /// the partial answer renders the existing errored state instead of
  /// reading as final. The errored state is the same surface the web's
  /// !1565 retry card rides — the answer-level Retry affordance (#2961)
  /// offers the re-ask on it, mobile included. Idempotent — an
  /// already-stamped message re-stamps to the same state.
  void _stampInterruptedAnswer(Map<String, dynamic> msg) {
    if (!_isInterruptedAnswer(msg)) return;
    msg['isError'] = true;
    msg['errorKey'] = 'chatbot.answerInterrupted';
  }

  /// Persists the current turn's hidden wire query on [msg]'s metadata
  /// when it differed from the visible text (a Quick Help card): a
  /// restored retry re-asks the hidden prompt. No-op for an ordinary send.
  void _stampWireQuery(Map<String, dynamic> msg) {
    final Map<String, dynamic>? user = _precedingUserOf(msg);
    final String? wireQuery = _pendingWireQuery(user);
    if (wireQuery == null) return;
    final Map<String, dynamic> metadata =
        _metadataOf(msg['metadata']) ?? <String, dynamic>{};
    metadata['wire_query'] = wireQuery;
    msg['metadata'] = metadata;
  }

  /// The wire query of the turn the answer belongs to, when it differed
  /// from the visible text (a Quick Help card's hidden prompt): stamped on
  /// the answer's metadata so a restored retry re-asks the hidden prompt.
  /// Null for an ordinary send.
  String? _pendingWireQuery(Map<String, dynamic>? user) {
    if (user == null) return null;
    final String display = user['content']?.toString() ?? '';
    final String? wire = user['actualContent']?.toString();
    return wire != null && wire.isNotEmpty && wire != display ? wire : null;
  }

  /// The answer-level Retry (the web `retryAnswer`'s twin, #2961):
  /// re-asks a failed or interrupted turn's question through the
  /// existing send path. The failed pair — the question and its errored
  /// answer — is replaced, not stacked under a second attempt, so no
  /// half of it leaks into the re-ask's context.
  ///
  /// The question is read off the turn's OWN user message, not a stamp
  /// on the answer: `actualContent` is the wire text a quick-help card
  /// rode and `content` the visible text, so the re-ask sends the wire
  /// question while the new bubble shows what the user saw. A restored
  /// hidden-prompt turn reads the wire query the answer's metadata
  /// persisted (`wire_query`); a turn saved before that key existed
  /// re-asks its VISIBLE text, the save persists `content`.
  ///
  /// The saved halves stay on the server as the fallback until the
  /// replacement succeeds: a failed retry keeps them and carries them
  /// into the next retry, and only a completed replacement deletes them.
  /// The re-ask rides the FAILED TURN'S scope: the user message carries
  /// the scope it was sent with (`_captureScope`), and the retry installs
  /// that stamp for the send, then puts the composer's own scope back
  /// (the web retry's twin). A turn saved before the stamp existed has
  /// none, and the re-ask falls back to the composer's current scope.
  ///
  /// The send path's refusals run BEFORE the pair leaves the transcript
  /// (review round 1): the state guards and the same scope predicate the
  /// composer reads — a bounced send must not take the failed question
  /// with it.
  void _retryAnswer(int index) {
    if (index < 0 || index >= _messages.length) return;
    if (_messages[index]['isError'] != true) return;
    if (_turnInFlight) return;
    // A resumed pause answer carries its triggering question's id: its
    // placeholder sits after any newer turn, so a backward scan would
    // find the wrong question. An explicit id that resolves to no user
    // turn refuses the re-ask rather than re-asking another question.
    final Map<String, dynamic>? triggeringQuestion = _triggeringQuestionOf(
      _messages[index],
    );
    if (triggeringQuestion == null) return;
    final int userIndex = _messages.indexOf(triggeringQuestion);
    if (userIndex < 0) return;
    final user = _messages[userIndex];
    final String displayText = user['content']?.toString() ?? '';
    final Object? persistedWire = _metadataOf(
      _messages[index]['metadata'],
    )?['wire_query'];
    final String? savedWire =
        persistedWire is String && persistedWire.trim().isNotEmpty
        ? persistedWire
        : null;
    final String wireText =
        user['actualContent']?.toString() ?? savedWire ?? displayText;
    // An unwireable question refuses HERE, before the pair leaves the
    // transcript: the send path refuses an empty display text and the
    // quick-help press refuses an empty prompt, but _sendMessage never
    // checks the HIDDEN prompt — an empty wire text with visible text
    // would go OUT as actualContent ''. No producer creates one today,
    // and this guard is the direct defense if one ever does.
    if (displayText.trim().isEmpty || wireText.isEmpty) return;
    final Map<String, dynamic>? stamp = user['scope'] is Map
        ? (user['scope'] as Map).cast<String, dynamic>()
        : null;
    final Map<String, dynamic> previous = _captureScope();
    late List<Map<String, dynamic>> removed;
    // No path may return between the assignment and the read below.
    late int afterSplice;
    if (stamp != null) setState(() => _installScopeFields(stamp));
    try {
      final String? scopeRefusal = _scopeRefusalCaption();
      if (scopeRefusal != null) {
        NotificationService.error(scopeRefusal);
        return;
      }
      removed = [user, _messages[index]];
      // The saved halves stay on the server until the replacement succeeds:
      // a failed re-ask keeps them as the honest fallback. A previous failed
      // retry carries the halves it could not delete yet.
      final savedHalves = <Map<String, dynamic>>[];
      final seenIds = <String>{};
      void collectHalf(dynamic half) {
        if (half is! Map) return;
        final serverId = half['serverId']?.toString();
        if (half['isSaved'] != true || serverId == null || serverId.isEmpty) {
          return;
        }
        if (!seenIds.add(serverId)) return;
        savedHalves.add(Map<String, dynamic>.from(half));
      }

      for (final half in removed) {
        collectHalf(half);
        final carried = half['_staleHalves'];
        if (carried is List) {
          for (final previousHalf in carried) {
            collectHalf(previousHalf);
          }
        }
      }
      setState(() {
        _messages.removeAt(index);
        _messages.removeAt(userIndex);
      });
      afterSplice = _messages.length;
      // The send reads the wire facts in its synchronous prefix; the
      // composer's scope goes back in the finally below. The replacement
      // pair is inserted at the failed turn's position, not appended.
      _sendMessage(
        displayText,
        hiddenPrompt: wireText,
        insertAt: userIndex,
        staleHalves: savedHalves,
      );
    } finally {
      setState(() => _installScopeFields(previous));
    }
    // A send that appended nothing (a guard refused it) keeps the turn:
    // restoring is the web twin's contract, and deleting the halves of a
    // turn that was never re-asked would lose it for good.
    if (_messages.length == afterSplice) {
      setState(() {
        _messages.insert(userIndex, removed[0]);
        _messages.insert(index, removed[1]);
      });
      return;
    }
  }

  /// Whether the message carries the backend's truncated-stream marker
  /// (#2857) — the ONE read of the marker, shared by the interrupted
  /// derivation above and the save loop's exemption for it.
  bool _isInterruptedAnswer(Map<String, dynamic> msg) =>
      _metadataOf(msg['metadata'])?['answer_interrupted'] == true;

  /// The message's citation rows as the typed list, or null — the same
  /// one-home rule for the sources reads (review round 1 + simplify): a
  /// corrupted record whose sources is a Map/String degrades to "nothing
  /// served", it never throws in a build or a load. Every `msg['sources']`
  /// consumer goes through THIS guard.
  List<dynamic>? _sourcesOf(dynamic raw) => raw is List ? raw : null;

  /// The verdict truth table for one message — the three answer-level
  /// outcomes, all false for a user message (nothing answer-level ever
  /// renders on one). Known tri-state values decide; a legacy turn (no
  /// field) — or a future state this client does not know — falls back
  /// to `is_grounded` alone, so an unfamiliar verdict can never silently
  /// retire the answer-level warning. The translated-grounded caption:
  /// grounded AND a translation DELIVERED (the delivery mode), never on
  /// an untranslated original. The mechanical insufficiency pair
  /// (#2363): nothing was drafted from evidence — the delivered text is
  /// the standard message — so the dedicated no-evidence caption renders
  /// instead of the generic one.
  ({bool ungrounded, bool unverified, bool insufficient, bool scopeCaption})
  _verdictTruthTableOf(Map<String, dynamic> msg, bool isUser) {
    if (isUser) {
      return (
        ungrounded: false,
        unverified: false,
        insufficient: false,
        scopeCaption: false,
      );
    }
    final groundingStatus = _groundingStatusOf(msg);
    final knownVerdict =
        groundingStatus == 'grounded' ||
        groundingStatus == 'ungrounded' ||
        groundingStatus == 'unverified';
    final ungrounded =
        groundingStatus == 'ungrounded' ||
        (!knownVerdict && msg['isGrounded'] == false);
    // The no-evidence-served rule (web parity, review-round-1 rule): the
    // one-home sources guard (`_sourcesOf`) decides "nothing served" — a
    // corrupted record degrades the field, it never throws inside the
    // truth table. `insufficient` is the DEDICATED-caption predicate:
    // EVERY unverified turn with nothing served — the mechanical
    // insufficiency (required: true), the zero-dispatch social carve-out
    // (required: false), an older producer's absent decision key — takes
    // the dedicated caption; silence would leave a self-knowledge factual
    // draft indistinguishable from a greeting.
    final servedSources = _sourcesOf(msg['sources'])?.isNotEmpty == true;
    final decision = _metadataOf(msg['metadata'])?['insufficient_evidence'];
    final requiredInsufficiency =
        groundingStatus == 'unverified' &&
        decision is Map &&
        decision['required'] == true;
    final insufficient =
        groundingStatus == 'unverified' &&
        (requiredInsufficiency || !servedSources);
    // The generic caption is the verification-failed-after-evidence note
    // (web parity, answerUnverified): unverified WITH served sources and
    // no required insufficiency. Nothing-served shapes take the dedicated
    // caption above — never silence.
    final unverified = groundingStatus == 'unverified' && !insufficient;
    // The translated-grounded caption, web parity (answerTranslationScoped):
    // grounded AND a translation delivered — the delivery mode the verdict
    // frame annotated ('streaming-units') or the translation frame marked
    // ('post-stream'), folded into the saved metadata so a restored answer
    // scopes exactly like a live one. 'none'/absent = the verified text
    // was delivered untranslated; a failed translation never earns a mode.
    final scopeCaption =
        groundingStatus == 'grounded' &&
        (msg['metadata']?['translation_mode'] ?? 'none') != 'none';
    return (
      ungrounded: ungrounded,
      unverified: unverified,
      insufficient: insufficient,
      scopeCaption: scopeCaption,
    );
  }

  /// The send path's scope refusal caption, or null when the wire scope
  /// is sendable. ONE home for the two gates — the composer and the
  /// answer-level Retry read the same predicate, so a re-ask is refused
  /// exactly like a fresh send (review round 1: a bounced send must not
  /// take the failed question with it). The composer's own refusal
  /// happens BEFORE the turn is committed, so the question stays in the
  /// composer; a broken restored Quick Help scope names what is gone
  /// rather than the generic unnameable message.
  String? _scopeRefusalCaption() {
    final scope = _activeQuickHelpScope;
    if (scope != null && quickHelpScopeBroken(scope)) {
      return _quickHelpErrorCaption(scope);
    }
    if (!scopeCanGoOnTheWire(
      categoryId: _selectedCategoryId,
      categoryNameEn: _selectedCategoryNameEn,
      serviceLabels: _activeServiceLabels,
      sidebarServiceLabels: _sidebarServiceLabelsEn,
      sidebarServiceCount: _sidebarServiceCount,
    )) {
      // A hierarchy that could not be loaded is not a configuration
      // problem: naming it as one points the operator at the wrong thing.
      return _treeUnavailable
          ? tr('chatbot.quickHelpScopeUnavailable')
          : tr('chatbot.scopeNotNameable');
    }
    return null;
  }

  void _sendMessage(
    String text, {
    String? hiddenPrompt,
    int? insertAt,
    List<Map<String, dynamic>>? staleHalves,
  }) async {
    final String trimmedText = text.trim();
    // The deciding window refuses sends, the web twin's composer guard:
    // a question sent while the decision POST is in flight would
    // interleave two answers into one transcript, and the resumed run's
    // response would rebind the one stream subscription over the
    // question's (uncancellable by Stop, which aborts only the newest).
    if (trimmedText.isEmpty || _turnInFlight) {
      return;
    }

    // The scope the user SEES is the scope the query must carry. A
    // selection whose scope has no ENGLISH name — an entity without an EN
    // translation, a label the hierarchy no longer carries — would leave
    // the query with NO filter at all: the corpus would answer from
    // outside the scope the selection declared. The send is refused, and
    // the user is told why.
    final String? scopeRefusal = _scopeRefusalCaption();
    if (scopeRefusal != null) {
      NotificationService.error(scopeRefusal);
      return;
    }

    final userMessage = {
      // The bubble test handle's discriminator (message-bubble-user-<id>):
      // millisecond + a per-state send counter — the counter keeps two
      // sends in the same millisecond (a quick-help auto-send racing a
      // manual one) from colliding on one sibling key.
      'id': 'user_${DateTime.now().millisecondsSinceEpoch}_${_sendSeq++}',
      'role': 'user',
      'content': trimmedText,
      'actualContent': hiddenPrompt ?? trimmedText,
      'timestamp': DateTime.now().toIso8601String(),
      // The scope this question is ASKED with: a retry of this turn
      // re-installs it instead of answering over whatever the composer
      // shows later (the web retry's twin).
      'scope': _captureScope(),
      'isSaved': false,
      if (staleHalves != null && staleHalves.isNotEmpty)
        '_staleHalves': staleHalves,
    };

    final int? userAt = insertAt == null ? null : _clampInsertIndex(insertAt);
    setState(() {
      if (userAt == null) {
        _messages.add(userMessage);
      } else {
        _messages.insert(userAt, userMessage);
      }
      _isLoading = true;
      _resetAgentActivityLine();
    });

    _inputController.clear();
    if (userAt == null || userAt == _messages.length - 1) {
      _scrollToBottom();
    }
    _updateQuickHelpVisibility();

    final String sessionId =
        _currentConversationId ?? 'session_${widget.userId}';

    // A retry inserted at the failed turn's position: its wire history
    // ends at the re-asked question, never carrying the later turns,
    // filtered to completed storable turns (the web context builder).
    final List<Map<String, dynamic>> messagesForApi = _messagesForApi(
      upTo: userAt == null ? null : userAt + 1,
    );

    // The visible text of the last user turn: the backend records it as the
    // query text (pickUserText prefers userQuestion over the messages tail,
    // which carries the hidden prompt for a Quick Help card).
    final int? assistantAt = userAt == null ? null : userAt + 1;
    if (_canStream) {
      _sendStreaming(
        sessionId,
        messagesForApi,
        trimmedText,
        insertAt: assistantAt,
        staleHalves: staleHalves,
      );
    } else {
      _sendNonStreaming(
        sessionId,
        messagesForApi,
        trimmedText,
        insertAt: assistantAt,
        staleHalves: staleHalves,
      );
    }
  }

  void _sendStreaming(
    String sessionId,
    List<Map<String, dynamic>> messagesForApi,
    String userQuestion, {
    int? insertAt,
    List<Map<String, dynamic>>? staleHalves,
  }) async {
    // Abandon any previous turn before starting a new one: its request is
    // aborted (not only unsubscribed) so it cannot stream into nobody.
    _abandonTurn();

    final uri = Uri.parse('$streamBaseUrl/api/queries/stream');
    final facts = _wireScopeFacts;

    try {
      final streamedResponse = await _openTurnStream(
        uri,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'text/event-stream',
        },
        payload: jsonEncode({
          'sessionId': sessionId,
          if (_currentConversationId != null)
            'conversationId': _currentConversationId,
          'userQuestion': userQuestion,
          if (facts.hasContext) ...{
            'messages': messagesForApi,
            'context': {
              // ENGLISH is the SSOT of the filter wire: chunk_labels carry the
              // EN translation, so the query speaks EN. The localized name is
              // display-only.
              'categoryLabel': facts.categoryLabelEn,
              'serviceLabels': facts.serviceLabels,
              'language': I18nService().currentLocale.languageCode
                  .toUpperCase(),
            },
            // The mode token comes from the generated contract, ONE spelling
            // for both send paths — a spec rename moves both.
            'contextOption': ApiQueriesPostRequestContextOptionEnum
                .conversationWithContextLabels
                .value,
          } else ...{
            'messages': messagesForApi,
            'context': {
              'language': I18nService().currentLocale.languageCode
                  .toUpperCase(),
            },
            'contextOption':
                ApiQueriesPostRequestContextOptionEnum.singleMessage.value,
          },
          'timestamp': DateTime.now().toUtc().toIso8601String(),
        }),
        openTimeout: _turnStreamBudget,
        onRefusal: (body, statusCode) async {
          // The backend refuses a language the deployment cannot answer in
          // before the stream opens. The refusal names the refused side in
          // its body: the client shows its own text for it.
          final String? code = languageRefusalCode(body);
          if (code != null) {
            throw LanguageRefusal(code);
          }
          throw Exception('SSE returned $statusCode');
        },
      );

      if (streamedResponse == null) return;

      _beginTurnStream(
        streamedResponse,
        insertAt: insertAt,
        staleHalves: staleHalves,
      );
    } catch (e) {
      debugPrint('[SSE] Connection error: $e');
      if (!mounted) return;
      _failOpenTurn(e, insertAt: insertAt);
    }
  }

  /// Opens a turn stream: POSTs [uri] with [headers] and [payload] as an
  /// ABORTABLE request, and on a non-200 answer reads the refusal body
  /// and hands it to [onRefusal] — each opener's own refusal policy (the
  /// question send maps it to a LanguageRefusal, the pause decision shows
  /// its caption). Returns the OPENED stream for the ONE turn-stream
  /// consumer ([_beginTurnStream]), or null when the widget unmounted
  /// mid-send or the refusal was handled without a stream. A refusal the
  /// policy throws (the question send's LanguageRefusal) and a network
  /// failure both propagate to the caller's own catch.
  ///
  /// The request is [http.AbortableRequest]: a send that fails or times
  /// out aborts the REAL request (a client that supports abortion drops
  /// the connection instead of keeping its socket and its unread
  /// response in the pool), and the trigger stays on the state so the
  /// stream's silence watch and dispose() can abort it too. ONE scaffold
  /// for both ways a turn stream opens — the web client's openSsePost is
  /// the same shape: one opener, a per-caller refusal policy.
  Future<http.StreamedResponse?> _openTurnStream(
    Uri uri, {
    required Map<String, String> headers,
    required String payload,
    required Future<void> Function(String body, int statusCode) onRefusal,
    required Duration openTimeout,
  }) async {
    final abort = Completer<void>();
    _turnAbort = abort;
    final request =
        http.AbortableRequest('POST', uri, abortTrigger: abort.future)
          ..headers.addAll(headers)
          ..body = payload;

    try {
      final streamedResponse = await httpClient!
          .send(request)
          .timeout(openTimeout);

      if (!mounted) {
        _abortTurnRequest();
        return null;
      }

      if (streamedResponse.statusCode != 200) {
        // The refusal body read carries the same bound as the send: a
        // server that flushes non-200 headers and then stalls the body
        // would otherwise re-wedge the caller's window (the deciding
        // flag only clears when this future settles).
        final String refusalBody = await streamedResponse.stream
            .bytesToString()
            .timeout(openTimeout);
        await onRefusal(refusalBody, streamedResponse.statusCode);
        // The refusal was answered in full: nothing left to abort.
        if (identical(_turnAbort, abort)) _turnAbort = null;
        return null;
      }
      return streamedResponse;
    } catch (_) {
      // A newer owner (a reset, a dispose, a new turn) already released the
      // request: its abort is not this opener's failure to report. Web
      // parity: an aborted stream is swallowed, never surfaced.
      if (!identical(_turnAbort, abort)) return null;
      // The send failed or timed out on its own: abort it for real.
      _abortTurnRequest();
      rethrow;
    }
  }

  /// A query id a request can be keyed by: non-blank text, trimmed. The
  /// pause guard, the decision URL and the save predicate all read it, so
  /// an id cannot pass one gate padded and be served raw by another.
  static String? _usableQueryId(Object? id) {
    if (id is! String) return null;
    final trimmed = id.trim();
    return trimmed.isEmpty ? null : trimmed;
  }

  /// A pause id a card can be decided by: the decision POST is keyed by it
  /// and its controls are enabled only when it carries non-blank text.
  /// The SAME primitive as [_usableQueryId] under a pause-specific name —
  /// one id contract, two named gates, no second implementation to drift.
  static bool _usablePauseId(Object? id) => _usableQueryId(id) != null;

  /// The turn-pause state a message carries (`agentPause`): the frame's
  /// fields verbatim — the envelope keys camelCase, the items the core's
  /// snake_case rows. ONE builder for both arms that receive the frame
  /// (the live event loop and the end-of-stream flush), so the next
  /// envelope field is edited once. Null on an id-less frame: every
  /// decision endpoint is keyed by the pause id, so such a pause is
  /// undecidable from this client no matter what the UI renders — the
  /// card would be a permanently-dead surface (#2933). The callers fail
  /// the turn when this returns null, so the stream's `done` never
  /// settles it as a silent partial answer (#2944). Blank-after-trim
  /// counts: a whitespace id strings through the endpoints as %20 and
  /// serves nothing.
  Map<String, dynamic>? _pauseStateOf(SseAgentPauseEvent e) {
    final pauseId = e.pauseId;
    if (!_usablePauseId(pauseId)) return null;
    return {
      'pauseId': pauseId,
      'kind': e.kind,
      'items': e.items,
      'options': ?e.options,
      'mintedAt': e.mintedAt,
      'lifetimeS': e.lifetimeS,
    };
  }

  /// Consumes an OPENED turn stream: the streaming placeholder, the frame
  /// loop and the terminal finalize. ONE consumer for both ways a turn
  /// stream opens — the question send and the pause decision's resumed
  /// run (the POST /decision response is an SSE stream of exactly the
  /// same frames, so the resumed answer renders exactly like a new
  /// answer).
  void _beginTurnStream(
    http.StreamedResponse streamedResponse, {
    Map<String, dynamic>? triggeringQuestion,
    int? insertAt,
    List<Map<String, dynamic>>? staleHalves,
  }) async {
    String? streamQueryId;
    String accumulatedContent = '';
    // The last server error frame's prose: an error frame is the turn's
    // terminal on the web (failStream), so it is carried to the finalize
    // instead of being printed and forgotten.
    String? streamErrorMessage;
    // The turn already ended (failed, timed out or completed): later
    // frames, the stream's own terminal events and the abort's injected
    // error are all ignored. The subscription is NOT cancelled
    // mid-delivery; the stream closes on its own, aborted when possible.
    bool turnEnded = false;
    List<dynamic>? sources;
    double? confidence;
    bool? isGrounded;
    // The tri-state grounding verdict the metadata frame carries on the
    // agentic path (null on a legacy stream — the answer-level warning
    // then falls back to is_grounded alone).
    String? groundingStatus;
    // The mechanical insufficiency decision (#2363), verdict-carrying on
    // the agentic path (absent on a legacy stream): the dedicated
    // no-evidence caption keys on `required` beside groundingStatus.
    Map<String, dynamic>? insufficient;
    // The backend's honesty marker for a truncated agent stream (#2857):
    // the metadata frame carries it on a turn that settles COMPLETE with
    // partial answer text. finalizeTurn folds it into the message's own
    // metadata map, where the shared interruption derivation stamps the
    // errored state — the same read the restore arm makes on the
    // persisted record, so the two arms cannot drift.
    bool? metadataInterrupted;
    // The answer-translation delivery mode, the translation-scope
    // caption's live signal (web parity): the verdict frame annotates
    // 'streaming-units' when the relay delivered translated units; a
    // `translation` frame is the post-stream whole-answer delivery.
    // 'none'/absent = the verified text was delivered untranslated.
    String? translationMode;
    // What the query-translation step fed the embedder for this answer (the
    // non-streaming path keeps the whole metadata map; this path rebuilds
    // it, so the field is carried here for the two to agree). The METADATA
    // event's value — the legacy lane's query-side fact. The agentic lane's
    // answer-side status has its own carrier below.
    String? streamQueryTranslationStatus;
    // The agentic lane's ANSWER-side V05 status (the done frame's live
    // carrier `queryTranslationStatus`): the metadata frame is written
    // before the translation settles, so this lands later than the
    // query-side fact and saves under its own lane-explicit key — the two
    // facts must never share one saved key.
    String? streamAnswerTranslationStatus;
    // Whether the backend could not translate the answer into the requested
    // language. The answer that arrives is then the English original, and the
    // user has to be told — an English answer presented as a translated one
    // is the failure this flag exists to prevent. Each answer carries its own
    // outcome: a failure reported for the previous answer must not follow
    // this one.
    bool answerTranslationFailed = false;
    // The turn's pause (the agent_pause frame's fields): stamped on the
    // turn's message at the terminal, where the card renders from. Live
    // SSE state only — nothing of it persists onto a conversation.
    Map<String, dynamic>? turnPause;

    // The millisecond alone suffices (no send counter needed): only one
    // streaming placeholder exists at a time and it mutates in place.
    final String streamingId =
        'stream_${DateTime.now().millisecondsSinceEpoch}';
    final Map<String, dynamic> placeholder = {
      'id': streamingId,
      'role': 'assistant',
      'content': '',
      'timestamp': DateTime.now().toIso8601String(),
      'isSaved': false,
      if (staleHalves != null && staleHalves.isNotEmpty)
        '_staleHalves': staleHalves,
      // A resumed pause decision names its triggering question: the
      // placeholder may sit after any newer turn, so the failure marking
      // binds to the paused turn's own question by identity, not by a
      // backward scan.
      if (triggeringQuestion?['id'] != null)
        '_triggeringQuestionId': triggeringQuestion!['id'],
    };
    setState(() {
      _isStreaming = true;
      _streamingPlaceholderId = streamingId;
      if (insertAt == null) {
        _messages.add(placeholder);
      } else {
        _messages.insert(_clampInsertIndex(insertAt), placeholder);
      }
    });
    if (_messages.isNotEmpty && identical(_messages.last, placeholder)) {
      _scrollToBottom();
    }

    Map<String, dynamic>? findStreamingMessage() {
      try {
        return _messages.firstWhere((m) => m['id'] == streamingId);
      } catch (_) {
        return null;
      }
    }

    /// Ends the turn as errored: the partial answer is kept, the caption
    /// fills an empty turn, the streaming state is released and the
    /// request is aborted.
    void failTurn({String? message, String? errorKey}) {
      if (turnEnded) return;
      turnEnded = true;
      _cancelStreamIdleWatch();

      final msg = findStreamingMessage();
      if (msg != null) {
        setState(() {
          msg['content'] = accumulatedContent.isNotEmpty
              ? accumulatedContent
              : (message ?? '');
          msg['isError'] = true;
          if (errorKey != null) msg['errorKey'] = errorKey;
          // Every failed stream marks its question with the answer,
          // bound by identity for resumed pauses (#3038); the helper
          // keeps the interrupted exemption (#2857). A failed retry
          // whose saved halves could not be deleted keeps them as the
          // fallback (!1710) — errored with the dead replacement, and
          // the storable predicate already refuses a halves' carrier.
          _markTriggeringQuestionFailed(
            msg,
            triggeringQuestion: triggeringQuestion,
          );
        });
      }

      _releaseStreamingState();

      final String? caption = errorKey != null
          ? tr(errorKey)
          : (message?.isNotEmpty == true ? message : null);
      if (caption != null) NotificationService.error(caption);
      _abortTurnRequest();
    }

    /// The silence watch, the web idle watch's twin: armed before the
    /// first frame and re-armed on every parsed frame, it ends the turn
    /// when the stream goes silent past the turn budget.
    void armStreamIdleWatch() {
      if (turnEnded) return;
      _cancelStreamIdleWatch();
      _streamIdleTimer = Timer(
        _turnStreamBudget,
        () => failTurn(errorKey: 'chatbot.streamTimeout'),
      );
    }

    /// One policy for a server error frame, live or buffered: its prose
    /// fills an empty turn, and a frame without prose falls back to the
    /// generic localized caption.
    void failFromErrorFrame(String message) {
      failTurn(
        message: message.isEmpty ? null : message,
        errorKey: message.isEmpty ? 'chatbot.processingError' : null,
      );
    }

    /// Settles a completed turn: stamps the answer's fields and
    /// metadata, releases the streaming state and records the turn as
    /// completed.
    void finalizeTurn() {
      if (turnEnded) return;
      turnEnded = true;
      // The answer-translation OUTCOME, PRESENCE-KEYED (the
      // vocabulary the restore reads — isTranslationFailed): the
      // key is present only when a translation was actually
      // attempted. 'ok' means the answer WAS translated, 'failed'
      // means one was attempted and broke, absent means none was
      // asked for (an English UI) or none was delivered (a skipped
      // translation). Stamping 'ok' on every turn claimed a
      // translation that never happened. NOT the V05 status below:
      // this is the coarse outcome ('ok'/'failed'), that is the
      // leg's vocabulary — one renamed token apart, so the names
      // stay far apart on purpose.
      final String? translationOutcome = answerTranslationFailed
          ? 'failed'
          : (translationMode == 'post-stream' ||
                translationMode == 'streaming-units')
          ? 'ok'
          : null;

      final msg = findStreamingMessage();
      if (msg != null) {
        setState(() {
          msg['content'] = accumulatedContent.isNotEmpty
              ? accumulatedContent
              : tr('chatbot.noResponse');
          msg['queryId'] = streamQueryId;
          msg['sources'] = sources ?? [];
          msg['confidence'] = confidence;
          msg['isGrounded'] = isGrounded;
          msg['translationFailed'] = answerTranslationFailed;
          msg['metadata'] = {
            'sources': sources,
            'confidence_score': confidence,
            'is_grounded': isGrounded,
            'grounding_status': groundingStatus,
            // Presence-keyed by the removeWhere below (absence =
            // decision never reported — a legacy stream).
            'insufficient_evidence': insufficient,
            'query_translation_status': streamQueryTranslationStatus,
            // The agentic lane's answer-side V05 status (the done
            // frame's live carrier) under the backend's persisted
            // lane-explicit key — the taxonomy the legacy lane's
            // query-side fact above never shares. Diagnostic
            // persistence: no restore consumer reads it back yet.
            // Presence-keyed by the removeWhere below.
            'answer_translation_status': streamAnswerTranslationStatus,
            // The answer-translation outcome, in the vocabulary the
            // restore reads (isTranslationFailed): the mobile save
            // uploads THIS map (messages-post metadata), so the
            // record it stores must carry what the live turn knew
            // — the agent lane's server-side doc does not, and a
            // restored failed translation would otherwise read as
            // a delivered one.
            'translation_status': translationOutcome,
            // The delivery mode, folded when this turn learned it
            // (web's storableMetadata): the restored conversation's
            // scope caption reads it — a restored answer scopes its
            // verdict exactly like a live one.
            'translation_mode': ?translationMode,
            // The truncated-stream honesty marker, folded when the
            // metadata frame carried it (#2857): the shared stamp below
            // derives the interrupted state from THIS entry — the same
            // read the restore arm makes on the persisted record.
            'answer_interrupted': ?metadataInterrupted,
          }..removeWhere((key, value) => value == null);
          _stampWireQuery(msg);
          _stampInterruptedAnswer(msg);
          if (msg['isError'] == true) _markRetryQuestionFailed(msg);
          // The turn's pause, beside the message's fields — the
          // card renders from it and the decision POST reads it.
          // It rides NO save vocabulary: the pause is live-SSE
          // state, and a paused turn never joins the conversation.
          if (turnPause != null) {
            msg['agentPause'] = turnPause;
            final user = _precedingUserOf(msg);
            if (user != null) user['_pausedExchange'] = true;
          }
        });
      }

      _releaseStreamingState();

      // A stream that ends without a usable server query id is not an
      // acknowledged answer (#3046: blank-after-trim is no id): surface
      // the failed state so Retry stays reachable and save never treats
      // it as completed — the SAME gate the save predicate reads.
      final bool acknowledged = _usableQueryId(streamQueryId) != null;
      if (msg != null &&
          msg['isError'] != true &&
          turnPause == null &&
          !acknowledged) {
        setState(() {
          msg['isError'] = true;
          msg['errorKey'] = 'chatbot.streamingError';
          _markRetryQuestionFailed(msg);
        });
      }
      // A finished resumed turn releases its paused marker even when it
      // settles interrupted: the question and the interrupted answer then
      // save together (or both stay excluded when a retry carries stale
      // halves). The stale saved halves leave the server only on a
      // non-error success (#3000); an interrupted answer keeps the retry
      // affordance and the fallback; a pause waits for its decision; a
      // clean EOF without a done frame is not a storable success.
      if (msg != null && turnPause == null && acknowledged) {
        final precedingUser = _precedingUserOf(msg);
        precedingUser?.remove('_pausedExchange');
        if (msg['isError'] != true) {
          msg.remove('_staleHalves');
          _deleteStaleHalvesFor(precedingUser);
        }
      }

      // NOTE: _activeServiceLabels is NOT cleared here. Quick Help is a
      // persistent mode (parity with web: the selection stays in
      // selectedContextItems until replaced/removed). Follow-up manual
      // messages in the same Quick Help session remain filtered by the
      // labels. Cleared only in _quickHelpPressed (re-set) or on context reset.

      if (sources != null && sources!.isNotEmpty) {
        _relatedDocuments = _mergeUniqueDocs(sources!, _relatedDocuments);
        widget.onRelatedDocumentsUpdate(_relatedDocuments);
      }
      // The turn completed: its request needs no abort.
      _turnAbort = null;
      _updateQuickHelpVisibility();
    }

    try {
      final parser = SseParser();
      armStreamIdleWatch();

      _streamSubscription = streamedResponse.stream
          .transform(utf8.decoder)
          .listen(
            (chunk) {
              if (!mounted || turnEnded) return;
              final events = parser.parseChunk(chunk);
              // Only real frames reset the watch: SSE comments (the
              // backend's keepalives) parse to no event and must not keep
              // a silent stream alive.
              if (events.isNotEmpty) armStreamIdleWatch();
              for (final event in events) {
                final msg = findStreamingMessage();
                if (msg == null) {
                  // The placeholder was dropped (a reset or a new turn):
                  // the silence watch, the request and the subscription
                  // go with it.
                  _abandonTurn();
                  return;
                }
                switch (event) {
                  case SseChunkEvent(:final content):
                    // The turn's first chunk is remembered whatever the
                    // line's state: a frame that arrives after it is a
                    // post-chunk frame, and post-chunk frames are accepted
                    // but unrendered. The line collapses at the FIRST
                    // chunk — client-side, never to re-open this turn
                    // (the collapsed slot is dropped by itemCount, so no
                    // row state needs clearing here).
                    accumulatedContent += content;
                    setState(() {
                      msg['content'] = accumulatedContent;
                      _agentChunkSeen = true;
                    });
                    if (identical(_messages.last, msg)) _scrollToBottom();
                  case SseAgentActivityEvent(:final operation, :final status):
                    // The line renders BEFORE the first chunk only: a
                    // frame seen after it (the answer already streaming)
                    // never activates the line — the legacy in-flight
                    // indicator keeps the slot for the rest of the turn.
                    if (!_agentChunkSeen) {
                      setState(() {
                        _agentLineActive = true;
                        _agentOperation = operation;
                        _agentStatus = status;
                      });
                      if (identical(_messages.last, msg)) _scrollToBottom();
                    }
                  case SseAgentPauseEvent pauseEvent:
                    // The turn pauses: captured, like the verdict — the
                    // card stamps the turn's message at the terminal
                    // finalize, where the bubble renders it from. The
                    // envelope keys are camelCase, the items stay the
                    // core's snake_case verbatim. An id-less frame is the
                    // turn's failure instead (#2944): the pause is
                    // undecidable forever, so the turn ends errored here —
                    // the generic caption of any turn that ended without
                    // an answer — never a silent partial answer when the
                    // stream's done lands.
                    turnPause = _pauseStateOf(pauseEvent);
                    if (turnPause == null) {
                      failTurn(errorKey: 'chatbot.processingError');
                      return;
                    }
                  case SseAgentVerdictEvent(translationMode: final mode):
                    // The verdict is an answer-level statement, never a
                    // line state: the answer warning renders from the
                    // metadata frame (pinned to follow this one), which
                    // carries the same grounding_status a restored
                    // conversation persists. The delivery mode it
                    // annotates feeds the translation-scope caption.
                    translationMode = mode;
                  case SseMetadataEvent(
                    :final sourceDocuments,
                    :final confidenceScore,
                    isGrounded: final grounded,
                    :final queryTranslationStatus,
                    groundingStatus: final status,
                    :final insufficientEvidence,
                    :final answerInterrupted,
                  ):
                    sources = sourceDocuments;
                    confidence = confidenceScore;
                    isGrounded = grounded;
                    groundingStatus = status;
                    insufficient = insufficientEvidence;
                    streamQueryTranslationStatus = queryTranslationStatus;
                    metadataInterrupted = answerInterrupted;
                  case SseTranslationEvent(:final content):
                    // A translation frame carries ANSWER text: it marks
                    // the answer phase just like a chunk, so the line can
                    // never render under delivered answer content (today
                    // the envelope puts translation after the last chunk;
                    // the invariant does not lean on that order). It is
                    // also the post-stream delivery itself: the caption's
                    // mode marker, exactly as the web store records it.
                    accumulatedContent = content;
                    translationMode = 'post-stream';
                    setState(() {
                      msg['content'] = content;
                      _agentChunkSeen = true;
                    });
                    if (identical(_messages.last, msg)) _scrollToBottom();
                  case SseDoneEvent(
                    :final queryId,
                    :final translationFailed,
                    :final queryTranslationStatus,
                  ):
                    streamQueryId = queryId;
                    answerTranslationFailed = translationFailed;
                    // The V05 status rides the done frame (the metadata frame
                    // is written before the translation settles) — the
                    // agentic lane's ANSWER-side fact, saved under its own
                    // lane-explicit key, never beside the query-side one.
                    if (queryTranslationStatus != null) {
                      streamAnswerTranslationStatus = queryTranslationStatus;
                    }
                    // The answer is complete: `done` is terminal, as it is
                    // on the web (its reader stops there). The turn is
                    // finalized now, so a connection kept open past the
                    // last frame can neither flip a finished answer to
                    // errored nor leave the streaming state pending.
                    _cancelStreamIdleWatch();
                    // Close the request for real FIRST: the abort's
                    // injected error reaches onError asynchronously, after
                    // the finalize below has marked the turn completed.
                    _abortTurnRequest();
                    finalizeTurn();
                    // Terminal per EVENT, not only per chunk: nothing
                    // after the done frame may touch the settled turn.
                    return;
                  case SseErrorEvent(:final message, :final code):
                    // The error frame is the turn's terminal (the web
                    // failStream stops consuming here): finalize as
                    // errored, never as a normal "No response" answer.
                    debugPrint('[SSE] Error event: $message ($code)');
                    failFromErrorFrame(message);
                    return;
                }
              }
            },
            onDone: () {
              // A settled or completed turn already finalized itself; its
              // stream's end must not re-stamp the message.
              if (!mounted || turnEnded) return;
              _cancelStreamIdleWatch();
              // A buffered done makes the frames after it in the same
              // buffer post-terminal: the web stops reading at done.
              flushLoop:
              for (final event in parser.flush()) {
                switch (event) {
                  case SseChunkEvent(:final content):
                    accumulatedContent += content;
                  case SseDoneEvent(
                    :final queryId,
                    :final translationFailed,
                    :final queryTranslationStatus,
                  ):
                    streamQueryId = queryId;
                    answerTranslationFailed = translationFailed;
                    // The V05 status rides the done frame (the metadata frame
                    // is written before the translation settles) — the
                    // agentic lane's ANSWER-side fact, saved under its own
                    // lane-explicit key, never beside the query-side one.
                    if (queryTranslationStatus != null) {
                      streamAnswerTranslationStatus = queryTranslationStatus;
                    }
                    // Terminal: nothing buffered after done is read.
                    break flushLoop;
                  case SseMetadataEvent(
                    :final sourceDocuments,
                    :final confidenceScore,
                    isGrounded: final grounded,
                    :final queryTranslationStatus,
                    groundingStatus: final status,
                    :final insufficientEvidence,
                    :final answerInterrupted,
                  ):
                    sources = sourceDocuments;
                    confidence = confidenceScore;
                    isGrounded = grounded;
                    groundingStatus = status;
                    insufficient = insufficientEvidence;
                    streamQueryTranslationStatus = queryTranslationStatus;
                    metadataInterrupted = answerInterrupted;
                  case SseTranslationEvent(:final content):
                    accumulatedContent = content;
                    // The same delivery marker the live path stamps: the
                    // whole-answer translation frame IS the delivery, and the
                    // save reads this variable to know it.
                    translationMode = 'post-stream';
                  case SseErrorEvent(:final message, :final code):
                    debugPrint('[SSE] Error event (flush): $message ($code)');
                    streamErrorMessage = message;
                  case SseAgentActivityEvent():
                    // Buffered activity/verdict frames surface at the
                    // turn's end, where the line is already gone: accepted
                    // but unrendered, like any post-chunk frame.
                    break;
                  case SseAgentPauseEvent pauseEvent:
                    // A buffered pause is the turn's OUTCOME, not a
                    // post-chunk frame to drop: the finalize below stamps
                    // it on the message either way. An id-less one fails
                    // the turn instead (#2944, the live arm's rule): no
                    // card can ever be decided from it.
                    turnPause = _pauseStateOf(pauseEvent);
                    if (turnPause == null) {
                      failTurn(errorKey: 'chatbot.processingError');
                      return;
                    }
                  case SseAgentVerdictEvent(translationMode: final mode):
                    translationMode = mode;
                }
              }

              // A buffered error frame is the turn's outcome too: the
              // stream ended on a failure, not on a completed answer.
              if (streamErrorMessage != null) {
                failFromErrorFrame(streamErrorMessage!);
                return;
              }

              finalizeTurn();
            },
            onError: (error) {
              if (!mounted || turnEnded) return;
              debugPrint('[SSE] Stream error: $error');
              // A transport failure: the turn ended without an answer
              // frame, so it is errored with the generic caption (the web
              // streamHandlers.onError's non-server arm).
              failTurn(errorKey: 'chatbot.processingError');
            },
            cancelOnError: true,
          );
    } catch (e) {
      debugPrint('[SSE] Connection error: $e');
      if (!mounted) return;
      failTurn(message: _failureMessage(e));
    }
  }

  /// Fails a turn whose answer channel never opened (a streaming
  /// connection error, a pre-stream refusal, or a failed non-streaming
  /// request): no placeholder exists yet — the streaming placeholder is
  /// created inside [_beginTurnStream], after the stream opens — so the
  /// failure bubble is created HERE, with the same failure text and
  /// state reset the opened-stream path produces.
  void _failOpenTurn(Object e, {int? insertAt}) {
    if (!mounted) return;
    final String errorKey = _failureErrorKey(e);
    final Map<String, dynamic> errorMessage = {
      'id': 'stream_${DateTime.now().millisecondsSinceEpoch}',
      'role': 'assistant',
      'content': '',
      'timestamp': DateTime.now().toIso8601String(),
      'isSaved': false,
      'isError': true,
      'errorKey': errorKey,
    };
    setState(() {
      if (insertAt == null) {
        _messages.add(errorMessage);
      } else {
        _messages.insert(_clampInsertIndex(insertAt), errorMessage);
      }
      _markTriggeringQuestionFailed(errorMessage);
    });
    // Only a tail bubble deserves the bottom-scroll (#3045): since !1710
    // the insert path above drops the bubble at a failed mid-transcript
    // turn's position, where scrolling to the tail would hide it.
    if (_messages.isNotEmpty && identical(_messages.last, errorMessage)) {
      _scrollToBottom();
    }
    _releaseStreamingState();
    NotificationService.error(tr(errorKey));
  }

  /// POSTs the pause decision and consumes the resumed run's SSE stream
  /// through the ONE turn-stream consumer ([_beginTurnStream]) — the
  /// resumed answer renders exactly like a new answer.
  ///
  /// The decision goes to the turn's own endpoint with the ONE decision
  /// a one-pending-call pause takes today: `{call_index, approve}` for
  /// the approval pair, `{call_index, chosen_option}` for a picked
  /// option. On a refusal (foreign turn, already decided, expired) the
  /// error names itself and the card stays for another attempt where one
  /// is possible.
  /// The ONE definition of the pause decision window — the build site's
  /// `enabled:` binding and the `_sendPauseDecision` guard both read it,
  /// so the rendered controls and the handler cannot drift (the web twin
  /// is the store's `agentPauseDecidable` getter). The transport terms
  /// (`_canStream`, the base URL) stay handler-only: they are the POST's
  /// own readiness, not a state the controls can render.
  bool _pauseDecidable(Map<String, dynamic> msg) {
    final pause = msg['agentPause'];
    final pauseId = pause is Map<String, dynamic> ? pause['pauseId'] : null;
    return !_agentPauseDeciding &&
        !_isStreaming &&
        !_isLoading &&
        _usablePauseId(pauseId) &&
        _usableQueryId(msg['queryId']) != null;
  }

  void _sendPauseDecision(
    Map<String, dynamic> message,
    Map<String, dynamic> decision,
  ) async {
    final base = streamBaseUrl;
    if (!_canStream || base == null || !_pauseDecidable(message)) {
      return;
    }
    final Map<String, dynamic>? triggeringQuestion = _triggeringQuestionOf(
      message,
    );
    if (triggeringQuestion == null &&
        message['_triggeringQuestionId'] != null) {
      return;
    }

    setState(() {
      _agentPauseDeciding = true;
    });

    _abandonTurn();

    // The guard above proved both ids usable: the URL carries the SAME
    // trimmed ids it validated, never the raw padded text — both ids come
    // out of the ONE primitive.
    final String queryId = _usableQueryId(message['queryId'])!;
    final pause = message['agentPause'] as Map<String, dynamic>;
    final String pauseId = _usableQueryId(pause['pauseId'])!;

    // The decision endpoint is served at /api/queries (the query router's
    // mount) — the SAME mount the turn's own stream call below uses, never
    // /api/chat/queries.
    final uri = Uri.parse(
      '$base/api/queries/$queryId/agent-pause/$pauseId/decision',
    );
    try {
      final streamedResponse = await _openTurnStream(
        uri,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'text/event-stream',
        },
        payload: jsonEncode({'decision': decision}),
        openTimeout: _decisionOpenTimeout,
        onRefusal: (body, _) async {
          // An "already decided" answer means a decision LANDED server
          // side — a retried send after a timed-out one, or the
          // double-tap that raced the disabled pair. The winning
          // decision owns the turn: no retry can change it. The card
          // STAYS, carrying the server's reason: in the retried-send
          // flow the first, timed-out decision's answer may never
          // render anywhere (it streamed into the abandoned first
          // connection), so removing the card would leave the user's
          // question without any visible trace or explanation. The
          // reason also rides the notification service beside the
          // card, which the app shell's NotificationHost draws as a
          // transient notice. A further tap re-answers
          // with the same visible refusal; every other refusal names
          // its reason the same way and the card stays for another
          // attempt where one is possible.
          if (languageRefusalCode(body) == 'PAUSE_ALREADY_DECIDED') {
            if (!mounted) return;
            final String reason = _decisionFailureMessage(body);
            setState(() {
              final pause = message['agentPause'];
              if (pause is Map<String, dynamic>) {
                pause['refusal'] = reason;
              }
            });
            NotificationService.info(reason);
            return;
          }
          NotificationService.error(_decisionFailureMessage(body));
        },
      );
      if (streamedResponse == null) return;

      final int pausedIndex = _messages.indexOf(message);
      final Object? rawPausedStale =
          message['_staleHalves'] ??
          (pausedIndex > 0 ? _messages[pausedIndex - 1]['_staleHalves'] : null);
      final List<Map<String, dynamic>>? pausedStaleHalves =
          rawPausedStale is List
          ? rawPausedStale
                .whereType<Map>()
                .map((m) => Map<String, dynamic>.from(m))
                .toList()
          : null;
      setState(() {
        // The decided pause leaves the transcript: a paused turn never
        // joins the conversation, and the resumed run arrives as its own
        // turn below. The preceding user keeps its paused marker until
        // the resumed run settles.
        _messages.remove(message);
        _resetAgentActivityLine();
      });

      _beginTurnStream(
        streamedResponse,
        triggeringQuestion: triggeringQuestion,
        insertAt: pausedIndex < 0 ? null : pausedIndex,
        staleHalves: pausedStaleHalves,
      );
    } catch (e) {
      debugPrint('[SSE] Decision error: $e');
      if (!mounted) return;
      NotificationService.error(tr('chatbot.agentPause.decisionFailed'));
    } finally {
      // Every exit path — refusal, error, resumed stream handed off —
      // re-arms the controls. The deciding window spans exactly the POST.
      if (mounted) {
        setState(() {
          _agentPauseDeciding = false;
        });
      }
    }
  }

  /// The decision POST's refusal text: the endpoint's own reason
  /// (`message`) when it names one, the generic caption otherwise.
  String _decisionFailureMessage(String body) {
    try {
      final decoded = jsonDecode(body);
      if (decoded is Map) {
        final message = decoded['message'];
        if (message is String && message.isNotEmpty) return message;
      }
    } catch (_) {}
    return tr('chatbot.agentPause.decisionFailed');
  }

  void _sendNonStreaming(
    String sessionId,
    List<Map<String, dynamic>> messagesForApi,
    String userQuestion, {
    int? insertAt,
    List<Map<String, dynamic>>? staleHalves,
  }) async {
    // The transcript generation this request answers: a reset or a
    // conversation load advances _loadSeq while the request is in flight,
    // and the late outcome must not land in the new one. A failure after
    // the answer is committed (a parent callback threw) must not stack an
    // errored answer over the delivered one.
    final int seq = _loadSeq;
    bool answerCommitted = false;
    try {
      final queriesApi = ref.read(queriesApiProvider);

      final facts = _wireScopeFacts;
      final request = ApiQueriesPostRequest(
        sessionId: sessionId,
        userQuestion: userQuestion,
        messages: messagesForApi
            .map(
              (m) => ApiQueriesPostRequestMessagesInner(
                role: m['role'] == 'user'
                    ? ApiQueriesPostRequestMessagesInnerRoleEnum.user
                    : ApiQueriesPostRequestMessagesInnerRoleEnum.assistant,
                content: m['content'] as String,
              ),
            )
            .toList(),
        // The SAME facts the streaming path speaks (_wireScopeFacts — one
        // argument list for both send paths). Omitting the labels here
        // once sent the fallback's question over the WHOLE corpus while
        // the scope chip above promised a filtered one. ENGLISH stays the
        // SSOT of the filter wire — the localized name is display-only —
        // and an UNSCOPED query carries NO labels. The bodies are not
        // byte-identical (the generated DTO always emits its null/empty
        // keys where the streaming map omits them); they are
        // SEMANTICALLY equal because the backend reads a label list only
        // when its length is > 0.
        context: QueryContext(
          categoryLabel: facts.hasContext ? facts.categoryLabelEn : null,
          serviceLabels: facts.hasContext ? facts.serviceLabels : const [],
          language: I18nService().currentLocale.languageCode.toUpperCase(),
        ),
        contextOption: facts.hasContext
            ? ApiQueriesPostRequestContextOptionEnum
                  .conversationWithContextLabels
            : ApiQueriesPostRequestContextOptionEnum.singleMessage,
        categoryId: _selectedCategoryId,
        timestamp: DateTime.now().toUtc(),
      );

      final res = await queriesApi.apiQueriesPostWithHttpInfo(request);
      if (!mounted || seq != _loadSeq) return;

      if (res.statusCode != 200 && res.statusCode != 201) {
        // The backend refuses a language the deployment cannot answer in with
        // a body that names the refused side: the client shows its own text
        // for it instead of a bare status code.
        final String? code = languageRefusalCode(res.body);
        if (code != null) {
          throw LanguageRefusal(code);
        }
        throw Exception("Query failed: ${res.statusCode}");
      }

      final response = jsonDecode(res.body) as Map<String, dynamic>;
      final Map<String, dynamic>? metadata = response['metadata'];

      // The citation rows under ONE resolution: the backend answers carry
      // them as `source_documents` (chatqna's raw name) — `sources` alone
      // left the message's list empty while the sidebar resolved the same
      // rows through the fallback, and the answer's sources bar rendered
      // nothing (live-found 2026-11-19).
      final List<dynamic> responseSources =
          metadata?['sources'] ?? metadata?['source_documents'] ?? [];

      // What happened to the language of the answer: chatqna reports whether
      // it translated it. An answer that was not translated is flagged, so
      // What happened to the language of the answer: the metadata's
      // translation_status (the lanes that persist it) or the body's root
      // latch (the agent lane's metadata does not carry the field). An
      // answer that was not translated is flagged, so
      // the English original is never read as a translation of it.
      final bool translationFailed =
          isTranslationFailed(metadata) ||
          response['translationFailed'] == true;
      // The record the save uploads must carry what this turn knew: stamp
      // the outcome into the metadata when the lane did not, so a restored
      // conversation derives the same fact the live one showed.
      if (metadata != null && !metadata.containsKey('translation_status')) {
        // Only ever 'failed': the backend's own key is presence-keyed (it
        // carries 'ok' when a translation was delivered and stays absent when
        // none was), and an 'ok' written here would claim a translation that
        // never happened — the streaming path's rule (#2143).
        if (translationFailed) {
          metadata['translation_status'] = 'failed';
        }
      }

      final assistantMessage = {
        if (staleHalves != null && staleHalves.isNotEmpty)
          '_staleHalves': staleHalves,
        // The bubble handle's discriminator: the queryId when the answer
        // carries one, a generated id otherwise — a null here would make
        // the handle collide with the next id-less entry (the feedback
        // path already treats a missing queryId as a recognized state).
        'id':
            response['queryId'] ??
            // No send counter (unlike the user id): the awaited round
            // trip serializes the adds, so two cannot share a millisecond.
            'assistant_${DateTime.now().millisecondsSinceEpoch}',
        'queryId': response['queryId'],
        'role': 'assistant',
        'content': response['response'] ?? tr('chatbot.noResponse'),
        'timestamp': DateTime.now().toIso8601String(),
        'sources': responseSources,
        'confidence': metadata?['confidence_score'],
        'metadata': metadata,
        // Whatever the live path sets, this path sets too — the truth
        // table's legacy fallback (is_grounded alone) works on the JSON
        // path the same as on the stream and a restore.
        'isGrounded': metadata?['is_grounded'],
        'translationFailed': translationFailed,
        'isSaved': false,
      };
      // The non-streaming response keeps the backend's metadata map
      // verbatim, marker included: the shared stamps derive the
      // interrupted state and hidden wire query from it like the stream.
      _stampInterruptedAnswer(assistantMessage);

      final List<dynamic> newDocs = responseSources;

      setState(() {
        if (insertAt == null) {
          _messages.add(assistantMessage);
        } else {
          _messages.insert(_clampInsertIndex(insertAt), assistantMessage);
        }
        answerCommitted = true;
        _relatedDocuments = _mergeUniqueDocs(newDocs, _relatedDocuments);
        _isLoading = false;
      });
      // After insertion: the wire query belongs to this answer's own
      // preceding user, not the last user of the whole transcript.
      _stampWireQuery(assistantMessage);
      if (assistantMessage['isError'] != true &&
          _usableQueryId(assistantMessage['queryId']) == null) {
        setState(() {
          assistantMessage['isError'] = true;
          assistantMessage['errorKey'] = 'chatbot.streamingError';
          _markRetryQuestionFailed(assistantMessage);
        });
      }

      if (assistantMessage['isError'] != true &&
          _usableQueryId(assistantMessage['queryId']) != null) {
        final precedingUser = _precedingUserOf(assistantMessage);
        assistantMessage.remove('_staleHalves');
        precedingUser?.remove('_pausedExchange');
        _deleteStaleHalvesFor(precedingUser);
      }

      if (_messages.isNotEmpty && identical(_messages.last, assistantMessage)) {
        _scrollToBottom();
      }
      try {
        _updateQuickHelpVisibility();
      } finally {
        widget.onRelatedDocumentsUpdate(_relatedDocuments);
      }
    } catch (e) {
      debugPrint("[CHATBOT] Send error: $e");
      if (!mounted || seq != _loadSeq) return;
      if (!answerCommitted) _failOpenTurn(e, insertAt: insertAt);
    }
  }

  /// The message a failed request is shown with.
  ///
  /// A refused language is the caller's side of the boundary: the deployment
  /// cannot answer in that language, and saying so is more useful than a
  /// generic failure. Every other failure is shown as the generic one.
  String _failureMessage(Object error) => tr(_failureErrorKey(error));

  /// The i18n key a failed query maps to: a refused language is the
  /// caller's side of the boundary, every other failure is the generic
  /// caption. The errored bubble carries the KEY so a locale change
  /// re-renders the caption at build time, like the streaming
  /// error-frame path.
  String _failureErrorKey(Object error) =>
      error is LanguageRefusal && error.code == unsupportedLanguageCode
      ? 'chatbot.unsupportedLanguage'
      : 'chatbot.processingError';

  /// The text a message shows the reader: its body, or the localized
  /// caption when an errored answer carries only its `errorKey`.
  String _visibleContentOf(Map<String, dynamic> msg) {
    final String content = msg['content']?.toString() ?? '';
    if (content.trim().isNotEmpty) return content;
    final key = msg['errorKey'];
    return key is String ? tr(key) : '';
  }

  /// The identity a citation row is deduplicated by.
  ///
  /// An OKF concept's identity is the (repository, concept) PAIR: the same
  /// concept id can live in two repositories, and the open key carries the
  /// repository for that reason. Every other row keeps its own id.
  String? _citationKey(dynamic doc) {
    if (doc is Map<String, dynamic>) {
      final OkfConceptRef? conceptRef = okfConceptRef(doc);
      if (conceptRef != null) return conceptRef.openKey;
      // A malformed row can name its id with a non-string (a bare
      // number): the String? return type would throw on the implicit
      // cast, so the value coerces like the merge's other identities.
      return (doc['id'] ?? doc['_id'] ?? doc['document_id'])?.toString();
    }
    // A non-map row (a malformed backend entry) has no known identity:
    // null sends the merge to its containment path instead of throwing
    // on the index.
    return null;
  }

  List<dynamic> _mergeUniqueDocs(
    List<dynamic> priorityDocs,
    List<dynamic> secondaryDocs,
  ) {
    // A citation row is an object: a non-map entry (a malformed backend
    // payload) carries no citable identity and no renderable fields, so
    // it is dropped — letting it through would move the same throw this
    // merge guards against to the sidebar's render, whose row parameter
    // is typed.
    final List<dynamic> merged = priorityDocs.whereType<Map>().toList();

    for (var doc in secondaryDocs) {
      if (doc is! Map) continue;
      final String? docId = _citationKey(doc);
      bool exists = false;

      if (docId != null) {
        exists = merged.any((m) => _citationKey(m) == docId);
      } else {
        exists = merged.contains(doc);
      }

      if (!exists) {
        merged.add(doc);
      }
    }
    return merged;
  }

  // Installs a pressed Quick Help card as THE scope. ONE copy of the
  // field list for the press paths; the caller owns its own setState.
  void _installQuickHelpScopeFields(Map<String, dynamic> button) {
    // A card with no title installs NOTHING: the context bar would go
    // blank. The press gate refuses such a card before it gets here —
    // this is the callee's own guarantee, not the caller's.
    final name = quickHelpTitleOf(button);
    if (name == null) return;
    // A COPY: the conversation's filter labels live as long as the
    // scope, and the card's own list must not be aliased by them (an
    // in-place edit would rewrite the card's scope verdict).
    final declaredLabels = List<String>.of(quickHelpServiceLabelsOf(button));
    _showQuickHelpOverlay = false;
    // The configuration names its category; the hierarchy's own key is
    // what the conversation's edge speaks.
    final categoryRef = quickHelpCategoryOf(button);
    _selectedCategoryId =
        _scopeResolver?.categoryIdFor(categoryRef) ?? categoryRef;
    _selectedCategoryNameEn = _scopeResolver?.categoryLabelEn(button) ?? '';
    // The context bar carries the card's TITLE — the same name the
    // web's chip shows.
    _selectedCategoryName = name;
    // A button press is not a live selection: the title is the button's,
    // re-titled by the config reload on a locale switch. The restored
    // category title left with the scope it belonged to.
    _sidebarTitleIsSelection = false;
    _restoredTitleSource = null;
    _sidebarServiceLabelsEn = [];
    // A mode switch clears the sidebar count: the send guard would read a
    // count that remembers services that are no longer selected.
    _sidebarServiceCount = 0;
    // A live press installs a scope that exists: the caption of the
    // restored scope it replaces must not survive it.
    _deadScopeTags = const [];
    _scopeEpoch++;
    _restoredTags = null;
    _activeServiceLabels = declaredLabels;
    // The conversation tag carries the button's IDENTITY — the id (the
    // strict id-only rule: see quickHelpButtonIdentity).
    _activeQuickHelpIdentity = quickHelpButtonIdentity(button);
    _activeQuickHelpScope = _scopeResolver?.stateFor(button);
  }

  // Clears the Quick Help half of the scope. ONE field list for the three
  // clears (a new chat, a sidebar pick, a scope-less card press): an
  // eleventh scope field must be remembered here once, not three times.
  // The sidebar-title flag belongs here too — a clear is never a live
  // selection, whatever shape of clear it is.
  void _clearQuickHelpScopeFields() {
    _scopeEpoch++;
    _restoredTags = null;
    _activeQuickHelpIdentity = null;
    _activeQuickHelpScope = null;
    _activeServiceLabels = const [];
    _sidebarTitleIsSelection = false;
    // The restored scope's category title left with the scope: whatever
    // replaces it names itself.
    _restoredTitleSource = null;
    // Its dead tags' caption left with it too: a live selection, a new
    // chat or a scope-less press carries nothing that died.
    _deadScopeTags = const [];
  }

  /// The scope a question is sent with, as one plain value: what a retry
  /// re-installs before re-asking. The field list is the one the wire
  /// facts, the send guard and the context bar read; [_installScopeFields]
  /// writes exactly these back.
  Map<String, dynamic> _captureScope() => {
    'categoryId': _selectedCategoryId,
    'categoryName': _selectedCategoryName,
    'categoryNameEn': _selectedCategoryNameEn,
    'serviceLabels': List<String>.of(_activeServiceLabels),
    'sidebarLabels': List<String>.of(_sidebarServiceLabelsEn),
    'sidebarCount': _sidebarServiceCount,
    // A copy, like the lists: the resolver's state map must not be
    // aliased by a snapshot that outlives it.
    'quickHelpScope': _activeQuickHelpScope == null
        ? null
        : Map<String, dynamic>.of(_activeQuickHelpScope!),
    'quickHelpIdentity': _activeQuickHelpIdentity,
  };

  /// Installs a captured scope. A restore, not a user selection: the
  /// title-source flags and the dead-tags caption belong to whoever
  /// selected the scope, so they stay with the composer's own state —
  /// and the scope epoch is left alone, or a retry would disown the
  /// restored scope's outage recovery.
  void _installScopeFields(Map<String, dynamic> scope) {
    _selectedCategoryId = scope['categoryId'] as String?;
    _selectedCategoryName = (scope['categoryName'] as String?) ?? '';
    _selectedCategoryNameEn = (scope['categoryNameEn'] as String?) ?? '';
    _activeServiceLabels = List<String>.of(
      (scope['serviceLabels'] as List?)?.cast<String>() ?? const [],
    );
    _sidebarServiceLabelsEn = List<String>.of(
      (scope['sidebarLabels'] as List?)?.cast<String>() ?? const [],
    );
    _sidebarServiceCount = (scope['sidebarCount'] as int?) ?? 0;
    final quickHelpScope = scope['quickHelpScope'];
    _activeQuickHelpScope = quickHelpScope is Map
        ? Map<String, dynamic>.of(quickHelpScope.cast<String, dynamic>())
        : null;
    _activeQuickHelpIdentity = scope['quickHelpIdentity'] as String?;
  }

  /// The icon a Quick Help card shows: the warning of a broken scope,
  /// the card's own inline SVG markup, the card's bundled asset, or the
  /// neutral help icon (no icon at all, an asset still loading, or an
  /// asset the flavour did not bundle). ONE copy of the neutral icon,
  /// built only where it is used.
  Widget _quickHelpCardIcon({
    required bool broken,
    required String iconAsset,
    required String inlineSvg,
    required AppTokens tokens,
  }) {
    if (broken) {
      return Icon(Icons.warning_amber_rounded, size: 18, color: tokens.danger);
    }
    Widget neutralIcon() =>
        Icon(Icons.help_outline, size: 18, color: tokens.accent);
    if (inlineSvg.isNotEmpty) {
      return SvgPicture.string(
        inlineSvg,
        width: 18,
        height: 18,
        placeholderBuilder: (_) => neutralIcon(),
        errorBuilder: (_, _, _) => neutralIcon(),
      );
    }
    if (iconAsset.isEmpty) return neutralIcon();
    return SvgPicture.asset(
      iconAsset,
      width: 18,
      height: 18,
      placeholderBuilder: (_) => neutralIcon(),
      // A well-formed path that names an asset the flavour did not
      // bundle degrades to the same neutral icon, instead of an empty
      // slot.
      errorBuilder: (_, _, _) => neutralIcon(),
    );
  }

  /// The icon-and-title row a Quick Help card leads with — the grid
  /// tile's and the broken card row's shared header.
  Widget _quickHelpCardHeader({
    required bool broken,
    required String iconAsset,
    required String inlineSvg,
    required String title,
    required ThemeData theme,
    required AppTokens tokens,
  }) {
    return Row(
      children: [
        _quickHelpCardIcon(
          broken: broken,
          iconAsset: iconAsset,
          inlineSvg: inlineSvg,
          tokens: tokens,
        ),
        const SizedBox(width: _quickHelpCardHeaderGap),
        Expanded(
          child: Text(
            title,
            style: theme.textTheme.labelMedium?.copyWith(
              fontWeight: FontWeight.w600,
              fontSize: tokens.textXs,
              color: tokens.fg,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      ],
    );
  }

  /// The card chrome's step: the off-scale 12 the DS spacing scale
  /// cannot express (xs=4, sm=8, md=16) — the padding's horizontal
  /// measure and the icon-to-title gap are the SAME design fact, one
  /// constant.
  static const double _quickHelpCardChromeStep = 12;

  /// The Quick Help card's padding, on the chrome step.
  static const EdgeInsets _quickHelpCardPadding = EdgeInsets.symmetric(
    horizontal: _quickHelpCardChromeStep,
    vertical: DsSpacing.sm,
  );

  /// The gap between the card's icon and its title, on the chrome
  /// step.
  static const double _quickHelpCardHeaderGap = _quickHelpCardChromeStep;

  /// The container a Quick Help card renders in — the tile's and the
  /// broken row's shared chrome: a DsCard whose standard variant
  /// carries the surface, border side and DsRadii.lg radius, and whose
  /// overrideBg / overrideBorderColor are the points the deployment's
  /// tint (or the broken diagnosis's danger border) read through.
  Widget _quickHelpCardShell({
    required Color background,
    required Color borderColor,
    EdgeInsetsGeometry? margin,
    required Widget child,
  }) {
    return DsCard(
      variant: DsCardVariant.standard,
      // Flush by default: Card's own 4-side margin would slip an
      // unmeasured gap into the grid's spacing and the broken row's.
      margin: margin ?? EdgeInsets.zero,
      padding: _quickHelpCardPadding,
      overrideBg: background,
      overrideBorderColor: borderColor,
      child: child,
    );
  }

  /// The full-width row a BROKEN Quick Help card renders as, above the
  /// healthy grid: the card's diagnosis at natural height. A broken
  /// card cannot be used, so the row carries no gesture; its border
  /// and warning icon name the failure at a glance, the caption names
  /// it in words.
  Widget _quickHelpBrokenCard({
    required Map<String, dynamic> button,
    required Map<String, dynamic> scope,
    required ThemeData theme,
    required AppTokens tokens,
    required bool dark,
  }) {
    // The declared tint stays on a broken card — the failure names
    // itself in the danger BORDER (the web's .config-error overrides
    // only the border too); the surface keeps the deployment's colour.
    return _quickHelpCardShell(
      background: quickHelpCardBackgroundFor(
        button['styles'] as QuickHelpCardStyles,
        tokens,
        dark,
      ),
      borderColor: tokens.danger,
      margin: const EdgeInsets.only(bottom: quickHelpGridSpacing),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _quickHelpCardHeader(
            broken: true,
            iconAsset: button['iconAsset']?.toString() ?? '',
            inlineSvg: button['iconInlineSvg']?.toString() ?? '',
            title: quickHelpTitleOf(button) ?? '',
            theme: theme,
            tokens: tokens,
          ),
          // The caption's conditions are the broken verdict's OWN
          // predicates (quickHelpTitleMissing, quickHelpScopeBroken) —
          // a refusal the verdict gains cannot leave this caption
          // silent. No line cap: the row's height follows the text,
          // so the diagnosis stays whole where the fixed-aspect tile
          // clipped it mid-glyph — at any font scale.
          Text(
            [
              if (quickHelpTitleMissing(button))
                tr('chatbot.quickHelpTitleMissing'),
              if (quickHelpScopeBroken(scope)) _quickHelpErrorCaption(scope),
            ].join(' '),
            style: theme.textTheme.bodySmall?.copyWith(
              fontSize: tokens.textXs,
              color: tokens.danger,
            ),
          ),
        ],
      ),
    );
  }

  void _quickHelpPressed(Map<String, dynamic> button) {
    // One predicate for the three press refusals — a broken scope (a
    // VISIBLE failure: the overlay caption names the problem), a scope
    // the tree cannot EN-name, a card with no title — the same gates the
    // web's selectQuickHelpOption applies before any branch.
    if (!quickHelpPressable(button, _scopeResolver)) {
      return;
    }
    // The parse resolved the action texts under the load's locale (the
    // same values the web resolves at map time); the gates read the
    // RESOLVED strings — the raw config values are locale maps, whose
    // string form is never empty.
    final String visibleText = button['resolvedVisibleText']?.toString() ?? '';
    final String hiddenPrompt =
        button['resolvedHiddenPrompt']?.toString() ?? '';

    // ONE scope rule, shared with the grid's unavailable verdict.
    final declaresScope = quickHelpDeclaresScope(button);

    // The AUTO-SEND is armed only when BOTH texts resolved: a card with
    // a visible text but no hidden prompt would wire an EMPTY question
    // to the LLM while the bubble showed the visible text, and a card
    // with a hidden prompt but no visible text would ask the send guard
    // to bounce it after the overlay already closed. Net rule on the
    // web too: it arms on the hidden prompt but its sendMessage bounces
    // the empty composer (it also honours a legacy i18n-KEY shape the
    // mobile bundle never carries).
    if (hiddenPrompt.isEmpty || visibleText.isEmpty) {
      // A card that DECLARES a scope but has no hidden prompt is still a
      // scoped card — the web installs the same card's labels without
      // asking for a prompt, and wiping the scope here sent the question
      // over the whole corpus while the card promised its declared one.
      if (declaresScope) {
        setState(() {
          _installQuickHelpScopeFields(button);
        });
        _inputFocusNode.requestFocus();
        return;
      }
      setState(() {
        // A mode switch clears the WHOLE prior scope: a stale count would
        // make the send guard refuse every subsequent send (no label can
        // ever satisfy a count that remembers a selection that is gone),
        // and a stale button id would tag the next conversation with a
        // scope it never had.
        _showQuickHelpOverlay = false;
        _selectedCategoryId = null;
        _selectedCategoryName = '';
        _selectedCategoryNameEn = '';
        _sidebarServiceLabelsEn = [];
        _sidebarServiceCount = 0;
        _clearQuickHelpScopeFields();
      });
      _inputFocusNode.requestFocus();
      return;
    }

    // The card's declared English KB labels become the retriever filter —
    // the helper installs them; _sendStreaming reads them off the scope.
    setState(() {
      _installQuickHelpScopeFields(button);
    });

    // Send using the 2-prompt system
    // The UI shows 'visibleText', API receives 'hiddenPrompt'
    _sendMessage(visibleText, hiddenPrompt: hiddenPrompt);
  }

  void _openFeedbackDialog(Map<String, dynamic> message) {
    final tokens = ThemeManager().tokens;
    showDialog(
      context: context,
      barrierColor: tokens.scrim,
      builder: (context) => ChatResponseFeedbackDialog(
        message: message,
        onSubmit: (feedbackData) async {
          // The server query id, never the bubble id: a local-only bubble's
          // id is not a query, and the footer does not offer the button on
          // one. No caller may reintroduce that fallback.
          final String? queryId = _usableQueryId(message['queryId']);

          if (queryId == null) {
            NotificationService.error(tr('feedback.error'));
            return false;
          }

          try {
            final queriesApi = ref.read(queriesApiProvider);
            final cleanQueryId = queryId.replaceFirst('queries/', '');

            final feedbackRequest = ApiQueriesQueryIdFeedbackPostRequest(
              rating: feedbackData['rating'],
              comment: feedbackData['text'],
            );

            final res = await queriesApi
                .apiQueriesQueryIdFeedbackPostWithHttpInfo(
                  cleanQueryId,
                  feedbackRequest,
                );

            if (res.statusCode != 200 && res.statusCode != 201) {
              throw Exception("Feedback failed: ${res.statusCode}");
            }

            NotificationService.success(tr('feedback.success'));
            return true;
          } catch (e) {
            debugPrint("[FEEDBACK] Error submitting: $e");
            NotificationService.error(tr('feedback.error'));
            return false;
          }
        },
      ),
    );
  }

  // ===========================================================================
  // SAVING & EXPORT LOGIC
  // ===========================================================================
  /// The scope of the conversation, as the web writes it.
  List<String> _contextTags() => conversationScopeTags(
    quickHelpIdentity: _activeQuickHelpIdentity,
    sidebarServiceLabels: _sidebarServiceLabelsEn,
  );

  /// The category a saved conversation was asked in: its own field, or
  /// the edge the backend created for it.
  String? _conversationCategoryKey(Map<String, dynamic> conversation) {
    // The key in the WEB's form (jsFormOf): the restored key must index
    // the category the same serialized form the save wrote, so a
    // numeric field value renders '5', not Dart's '5.0'.
    final categoryId = jsFormOf(conversation['categoryId']);
    if (categoryId != null && categoryId.isNotEmpty) {
      return categoryId;
    }
    final categories = conversation['categories'];
    if (categories is List && categories.isNotEmpty) {
      final first = categories.first;
      if (first is Map) {
        final key = jsFormOf(first['_key']);
        if (key != null && key.isNotEmpty) return key;
      }
    }
    return null;
  }

  Future<void> saveConversation({String? folderId}) async {
    if (_isSaving) return;
    // A turn in flight is not history yet: the user question is storable but
    // its answer has no queryId, so a mid-stream save would persist the
    // question alone and leave it orphaned on the server if the stream then
    // failed. The pause-decision POST is a turn in flight too (the same
    // read the send path refuses on). Refuse, and let the user save once
    // the turn has settled.
    if (_turnInFlight) {
      NotificationService.info(tr('chatbot.saveWhileGenerating'));
      return;
    }
    // The storable set is taken ONCE, before ANY await: the create/patch
    // and every message POST await the network, and a send started during
    // those windows appends a question whose answer is still streaming.
    // Reading the live list would save that half; the snapshot cannot see
    // a message that did not exist when it was taken. The gate below and
    // the loop read THIS ONE list — the refusal and what the save stores
    // cannot disagree.
    final List<Map<String, dynamic>> storable = [
      for (final msg in _messages)
        // A failed turn is not history: saving it used to reload as a
        // normal answer. The interrupted turn is the exception (#2857):
        // its metadata carries the backend's honesty marker, the restore
        // derives the interrupted state from it, and on a mobile-created
        // conversation this loop is the answer's ONLY persistence path —
        // the query that carried it named no conversation yet. Skipping
        // it lost the partial answer for good.
        if (msg['isSaved'] != true && _isStorableTurn(msg)) msg,
    ];

    // A transcript that HOLDS turns but has none storable saves nothing
    // new (a failed exchange marks both of its halves; stale retry halves
    // and a live pause are excluded too) — the save is refused whether it
    // would create or patch, on either twin's shape. A scope-only save
    // (a Quick Help press with no question asked) still saves: the scope
    // tags ARE the payload there (#1194), and an EXISTING conversation
    // whose rows are all saved still patches — the patch path re-tags
    // and re-categorizes the restored scope.
    final bool hasUnsavedTurns = _messages.any((m) => m['isSaved'] != true);
    if (hasUnsavedTurns && storable.isEmpty) {
      NotificationService.info(tr('chatbot.nothingToSave'));
      // The web twin closes its save dialog on this refusal too: there
      // is nothing the retrying dialog could save.
      setState(() => _showSaveDialog = false);
      return;
    }

    setState(() {
      _conversationTitle = _titleController.text.trim().isEmpty
          ? tr('chatbot.newChatTitle')
          : _titleController.text.trim();
    });

    _isSaving = true;
    try {
      dynamic conversationResponse;
      final chatHistoryApi = ref.read(chatHistoryApiProvider);

      if (_currentConversationId == null) {
        final createRequest = ApiChatConversationsPostRequest(
          title: _conversationTitle,
          categoryId: _selectedCategoryId,
          tags: _contextTags(),
        );
        final res = await chatHistoryApi.apiChatConversationsPostWithHttpInfo(
          createRequest,
        );

        if (res.statusCode != 200 && res.statusCode != 201) {
          throw Exception("Create conversation failed: ${res.statusCode}");
        }

        conversationResponse = jsonDecode(res.body);
      } else {
        final id = _currentConversationId!.replaceFirst('conversations/', '');
        final updateRequest = ApiChatConversationsConversationIdPatchRequest(
          title: _conversationTitle,
          categoryId: _selectedCategoryId,
          tags: _contextTags(),
        );
        final res = await chatHistoryApi
            .apiChatConversationsConversationIdPatchWithHttpInfo(
              id,
              updateRequest,
            );

        if (res.statusCode != 200 && res.statusCode != 201) {
          throw Exception("Update conversation failed: ${res.statusCode}");
        }

        conversationResponse = jsonDecode(res.body);
      }

      final String conversationId =
          conversationResponse['_key'] ?? conversationResponse['_id'];
      final String conversationIdClean = conversationId.replaceFirst(
        'conversations/',
        '',
      );

      for (int i = 0; i < storable.length; i++) {
        final msg = storable[i];

        // CRITICAL: We save msg['content'] (Visible prompt), NOT actualContent (hidden prompt).
        // This ensures the user sees exactly what they clicked in history.
        try {
          final addMessageRequest =
              ApiChatConversationsConversationIdMessagesPostRequest(
                content: msg['content'] as String,
                sender: msg['role'] == 'user'
                    ? ApiChatConversationsConversationIdMessagesPostRequestSenderEnum
                          .user
                    : ApiChatConversationsConversationIdMessagesPostRequestSenderEnum
                          .assistant,
                // The id this loop validated: trimmed, blank as absent.
                queryId: _usableQueryId(msg['queryId']),
                metadata: msg['metadata'] as Map<String, dynamic>?,
              );

          final res = await chatHistoryApi
              .apiChatConversationsConversationIdMessagesPostWithHttpInfo(
                conversationIdClean,
                addMessageRequest,
              );

          if (res.statusCode != 200 && res.statusCode != 201) {
            throw Exception("Add message failed: ${res.statusCode}");
          }
          // The stored message's key: a retry of this turn deletes the
          // saved half through it (the client has no other way to name
          // the server copy). Decoded BEFORE the flag is set: a 2xx body
          // that is not JSON must not leave a half marked saved with no
          // key, half-way through the update.
          String? serverId;
          try {
            final saved = jsonDecode(res.body);
            if (saved is Map) {
              serverId =
                  saved['_key']?.toString() ??
                  saved['_id']?.toString().split('/').last;
            }
          } catch (_) {
            // Saved, key unknown: nothing to delete it by later.
          }
          setState(() {
            // The MAP reference, not _messages[i]: the awaited POST lets
            // the transcript mutate (the answer-level Retry removes a
            // failed pair), and an index read after the gap would mark a
            // shifted row — the map itself cannot shift.
            msg['isSaved'] = true;
            if (serverId != null) msg['serverId'] = serverId;
          });
        } catch (msgError) {
          debugPrint("[SAVE] Error saving message index $i: $msgError");
        }
      }

      setState(() {
        _currentConversationId =
            conversationResponse['_id'] ?? _currentConversationId;
        _showSaveDialog = false;
      });

      NotificationService.success(tr('chatbot.chatSaved'));
      widget.onRefreshSidebar();
    } catch (e) {
      debugPrint("[SAVE] ERROR: $e");
      NotificationService.error(tr('chatbot.errorUpdatingChat'));
    } finally {
      _isSaving = false;
    }
  }

  /// The bare key of the open conversation: `conversations/` stripped, the
  /// id shape the chat-history API paths take.
  String? get _conversationKey =>
      _currentConversationId?.replaceFirst('conversations/', '');

  /// The nearest user message before [message] in the open transcript.
  Map<String, dynamic>? _precedingUserOf(Map<String, dynamic>? message) {
    if (message == null) return null;
    final index = _messages.indexOf(message);
    if (index < 0) return null;
    for (int i = index - 1; i >= 0; i--) {
      if (_messages[i]['role'] == 'user') return _messages[i];
    }
    return null;
  }

  /// A failed replacement of a saved turn must not become storable beside
  /// the original saved pair still kept on the server as the fallback.
  void _markRetryQuestionFailed(Map<String, dynamic>? answer) {
    final user = _precedingUserOf(answer);
    if (user != null && _hasStaleHalves(user)) {
      user['isError'] = true;
    }
  }

  /// A failed retry carries the saved halves it could not delete yet on its
  /// user message; a successful replacement deletes them now (#3000).
  void _deleteStaleHalvesFor(Map<String, dynamic>? user) {
    if (user == null) return;
    final carried = user['_staleHalves'];
    if (carried is! List || carried.isEmpty) return;
    final halves = carried
        .whereType<Map>()
        .map((half) => Map<String, dynamic>.from(half))
        .toList();
    user.remove('_staleHalves');
    unawaited(_deleteSavedHalves(halves));
  }

  /// Deletes the server copies of saved halves a retry removed from the
  /// transcript, one at a time: each delete runs its own multi-collection
  /// transaction on the conversation, and two concurrent ones abort each
  /// other. An unsaved half has no server copy, and one failure stays its
  /// own (the other half is still tried).
  Future<void> _deleteSavedHalves(List<Map<String, dynamic>> halves) async {
    final String? conversationId = _conversationKey;
    if (conversationId == null) return;
    final chatHistoryApi = ref.read(chatHistoryApiProvider);
    for (final half in halves) {
      final serverId = half['serverId']?.toString();
      if (half['isSaved'] != true || serverId == null) continue;
      try {
        final res = await chatHistoryApi
            .apiChatConversationsConversationIdMessagesMessageIdDeleteWithHttpInfo(
              conversationId,
              serverId,
            );
        if (res.statusCode != 200 && res.statusCode != 204) {
          throw Exception("Delete message failed: ${res.statusCode}");
        }
      } catch (e) {
        // Best effort, like the web twin: the pair is gone locally and the
        // re-ask is out; a failed cleanup only leaves the server copy to
        // reappear on the next reload.
        debugPrint('[RETRY] Could not delete saved message $serverId: $e');
      }
    }
  }

  pw.TextSpan _buildInlineSpans(
    String text,
    pw.Font? font, {
    double fontSize = 14,
    PdfColor? color,
  }) {
    final baseStyle = pw.TextStyle(
      font: font,
      fontSize: fontSize,
      color: color,
    );
    final boldStyle = pw.TextStyle(
      font: font,
      fontSize: fontSize,
      fontWeight: pw.FontWeight.bold,
      color: color,
    );
    final italicStyle = pw.TextStyle(
      font: font,
      fontSize: fontSize,
      fontStyle: pw.FontStyle.italic,
      color: color,
    );

    final pattern = RegExp(r'\*\*(.+?)\*\*|\*([^*]+?)\*');
    final spans = <pw.TextSpan>[];
    int lastEnd = 0;

    for (final match in pattern.allMatches(text)) {
      if (match.start > lastEnd) {
        spans.add(
          pw.TextSpan(
            text: text.substring(lastEnd, match.start),
            style: baseStyle,
          ),
        );
      }
      if (match.group(1) != null) {
        spans.add(pw.TextSpan(text: match.group(1), style: boldStyle));
      } else if (match.group(2) != null) {
        spans.add(pw.TextSpan(text: match.group(2), style: italicStyle));
      }
      lastEnd = match.end;
    }

    if (lastEnd < text.length) {
      spans.add(pw.TextSpan(text: text.substring(lastEnd), style: baseStyle));
    }

    if (spans.isEmpty) {
      return pw.TextSpan(text: text, style: baseStyle);
    }
    return pw.TextSpan(children: spans);
  }

  pw.Widget _parseMarkdownBlock(
    String block,
    pw.Font? font,
    PdfColor textColor,
  ) {
    final trimmed = block.trim();
    if (trimmed.isEmpty) return pw.SizedBox.shrink();

    // Headers: # text → 18, ## text → 16, ### text → 15
    final headerMatch = RegExp(r'^(#{1,3})\s+(.*)').firstMatch(trimmed);
    if (headerMatch != null) {
      final level = headerMatch.group(1)!.length;
      final headerText = headerMatch.group(2)!;
      final headerSize = level == 1
          ? 18.0
          : level == 2
          ? 16.0
          : 15.0;
      return pw.RichText(
        text: _buildInlineSpans(
          headerText,
          font,
          fontSize: headerSize,
          color: textColor,
        ),
      );
    }

    // Bullet list: lines starting with - or *
    final lines = trimmed.split('\n');
    final isBulletList = lines.every(
      (l) =>
          l.trimLeft().startsWith('- ') ||
          l.trimLeft().startsWith('* ') ||
          l.trimLeft().isEmpty,
    );

    if (isBulletList) {
      return pw.Column(
        crossAxisAlignment: pw.CrossAxisAlignment.start,
        children: lines.where((l) => l.trimLeft().isNotEmpty).map((line) {
          final bulletText =
              RegExp(r'^[-*]\s+(.*)').firstMatch(line.trimLeft())?.group(1) ??
              line.trimLeft();
          return pw.Row(
            crossAxisAlignment: pw.CrossAxisAlignment.start,
            children: [
              pw.Text(
                '•  ',
                style: pw.TextStyle(font: font, fontSize: 14, color: textColor),
              ),
              pw.Expanded(
                child: pw.RichText(
                  text: _buildInlineSpans(
                    bulletText,
                    font,
                    fontSize: 14,
                    color: textColor,
                  ),
                ),
              ),
            ],
          );
        }).toList(),
      );
    }

    // Default: paragraph with inline formatting
    return pw.RichText(
      text: _buildInlineSpans(trimmed, font, fontSize: 14, color: textColor),
    );
  }

  Future<void> exportChatToPDF() async {
    final pdf = pw.Document();
    final tokens = ThemeManager().tokens;
    pw.Font? customFont;
    try {
      final fontData = await rootBundle.load("assets/fonts/Roboto-Regular.ttf");
      customFont = pw.Font.ttf(fontData);
    } catch (e) {
      customFont = null;
    }

    final pages = <pw.Widget>[];
    pages.add(
      pw.Center(
        child: pw.Text(
          _conversationTitle,
          style: pw.TextStyle(
            font: customFont,
            fontSize: 24,
            fontWeight: pw.FontWeight.bold,
          ),
        ),
      ),
    );
    pages.add(pw.SizedBox(height: 20));

    for (final msg in _messages) {
      final bool isUser = msg['role'] == 'user';
      final String sender = isUser ? "You" : "Genie";
      final String content = _visibleContentOf(msg);
      if (content.isEmpty) continue;

      final PdfColor bgColor = isUser
          ? ColorUtils.toPdfColor(tokens.accent10)
          : PdfColors.grey100;
      final PdfColor accentColor = isUser
          ? ColorUtils.toPdfColor(tokens.accent)
          : ColorUtils.toPdfColor(tokens.success);
      final PdfColor textColor = isUser
          ? ColorUtils.toPdfColor(tokens.fg)
          : PdfColors.grey800;

      // One sender label per message
      pages.add(
        pw.Text(
          sender,
          style: pw.TextStyle(
            font: customFont,
            fontSize: 12,
            fontWeight: pw.FontWeight.bold,
            color: isUser
                ? ColorUtils.toPdfColor(tokens.accent)
                : PdfColors.grey800,
          ),
        ),
      );
      pages.add(pw.SizedBox(height: 2));

      // Split by \n\n into blocks for markdown parsing
      final blocks = content.split('\n\n');
      for (final block in blocks) {
        if (block.trim().isEmpty) continue;
        pages.add(
          pw.Container(
            width: double.infinity,
            margin: const pw.EdgeInsets.only(bottom: 2),
            padding: const pw.EdgeInsets.only(
              left: 10,
              top: 6,
              bottom: 6,
              right: 12,
            ),
            decoration: pw.BoxDecoration(
              color: bgColor,
              border: pw.Border(
                left: pw.BorderSide(color: accentColor, width: 3),
              ),
            ),
            child: _parseMarkdownBlock(block, customFont, textColor),
          ),
        );
      }

      pages.add(pw.SizedBox(height: 12));
    }

    try {
      pdf.addPage(
        pw.MultiPage(
          pageFormat: PdfPageFormat.a4.copyWith(
            marginBottom: 60,
            marginTop: 60,
            marginLeft: 50,
            marginRight: 50,
          ),
          build: (pw.Context context) => pages,
        ),
      );

      final filename = _exportFilename.trim().isEmpty
          ? "genie_chat_${DateTime.now().toIso8601String().split('T').first}"
          : _exportFilename.trim();

      await Printing.sharePdf(
        bytes: await pdf.save(),
        filename: '$filename.pdf',
      );
      NotificationService.success(tr('chatbot.exportSuccess'));
      setState(() => _showExportDialog = false);
    } catch (e) {
      debugPrint("[PDF EXPORT] ERROR: $e");
      NotificationService.error(tr('chatbot.exportError'));
    }
  }

  Future<void> _shareToWhatsApp() async {
    if (_messages.isEmpty) {
      NotificationService.info("Nothing to share");
      return;
    }

    final StringBuffer buffer = StringBuffer();
    // Optional header
    buffer.writeln("Conversation with Genie ($_conversationTitle):\n");

    for (final msg in _messages) {
      // Skip system/welcome messages if desired, or keep them all
      final String role = msg['role'] == 'user' ? "Me" : "Genie";
      // Share visible content
      final String content = _visibleContentOf(msg);

      // clear formatting for cleaner text sharing if needed
      buffer.writeln("*$role*: $content\n");
    }

    final String text = buffer.toString();

    // 1. Try launching the native app scheme first
    final Uri whatsappAppUrl = Uri.parse(
      "whatsapp://send?text=${Uri.encodeComponent(text)}",
    );

    // 2. Fallback to web browser if app is not installed
    final Uri whatsappWebUrl = Uri.https("wa.me", "/", {"text": text});

    try {
      if (await canLaunchUrl(whatsappAppUrl)) {
        await launchUrl(whatsappAppUrl, mode: LaunchMode.externalApplication);
      } else {
        // Fallback to web
        await launchUrl(whatsappWebUrl, mode: LaunchMode.externalApplication);
      }
    } catch (e) {
      NotificationService.error("Could not launch WhatsApp");
      debugPrint("[SHARE] Error: $e");
    }
  }

  // ===========================================================================
  // CITATION OPENING (#1937/#1938)
  // ===========================================================================

  /// Routes a tapped citation row (the web's `openSourceDocument`):
  /// the OKF action lives in the ONE shared opener (`openOkfCitation` —
  /// browse push + unavailable notice, the /simplify review's unified
  /// ladder; an OKF row that cannot be browsed gets the notice, never a
  /// silent external launch). What remains here is this surface's own
  /// external-URL rung and the final honest notice.
  ///
  /// The opener resolves a concept's repository LIVE when the citation row
  /// carries none, so it is asynchronous: the external-URL rung runs after
  /// that resolution answered.
  Future<void> _openCitation(Map<String, dynamic> doc) async {
    final handled = await openOkfCitation(
      context,
      doc,
      logTag: 'chat.citation',
      repository: ref.read(conceptBrowserRepositoryProvider),
    );
    if (!mounted) return;
    if (handled) return;
    final url = (doc['url'] ?? doc['sourceUrl'] ?? '').toString();
    final uri = Uri.tryParse(url);
    if (uri != null &&
        (uri.scheme == 'http' || uri.scheme == 'https') &&
        uri.host.isNotEmpty) {
      debugPrint('chat.citation external url=$url');
      launchUrl(uri, mode: LaunchMode.externalApplication);
      return;
    }
    debugPrint('chat.citation unavailable ${citationLogTag(doc)}');
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(tr('chatbot.sourceUnavailable'))));
  }

  // ===========================================================================
  // UI BUILD
  // ===========================================================================
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = ThemeManager().tokens;
    final isDark = ThemeManager().isDarkMode;
    // The Quick Help cards derive ONCE per build, before the overlay
    // gate: the same scope derivation feeds both display halves, and
    // the gate reads the derived lists — a broken composer-only
    // configuration mounts (its diagnosis row has a channel), a
    // healthy composer-only one does not (every entry targets a
    // surface the platform lacks, and an empty overlay shell under the
    // greeting would render the nothing the config asked for).
    // The lists exist only while the overlay can show: once the
    // conversation has interaction the overlay never mounts, and the
    // per-chunk rebuilds of streaming must not pay the resolver walk.
    final (
      :broken,
      :healthy,
    ) = _showQuickHelpOverlay && _quickHelpButtons.isNotEmpty
        ? _quickHelpOverlayPartition()
        : (
            broken: <(Map<String, dynamic>, Map<String, dynamic>)>[],
            healthy: <Map<String, dynamic>>[],
          );
    // The grid's source: the healthy TILE placements. A healthy
    // composer-placed entry has no mobile surface.
    final List<Map<String, dynamic>> gridButtons = _showQuickHelpOverlay
        ? [
            for (final button in healthy)
              if (!quickHelpIsComposerPlaced(button)) button,
          ]
        : const <Map<String, dynamic>>[];
    // One read of the verdict the bar renders: the gate, the icon and
    // the caption below all follow it.
    final bool hasDeadScopeTags = _deadScopeTags.isNotEmpty;
    // A restored BUTTON scope that is already broken at restore time —
    // the tag names a live button, but the button's declared labels or
    // category have left the hierarchy — is the same visible failure:
    // the send guard would announce it at the first follow-up, and the
    // restore names it — the outage verdict among them, which names the
    // outage, never a configuration problem.
    final activeScope = _activeQuickHelpScope;
    final bool hasBrokenQuickHelpScope =
        activeScope != null && quickHelpScopeBroken(activeScope);
    final bool showWarning = hasDeadScopeTags || hasBrokenQuickHelpScope;

    // Wrap entire layout to detect taps outside input
    return GestureDetector(
      onTap: () {
        // Explicitly kill focus node to prevent "phantom" keyboard popups
        if (_inputFocusNode.hasFocus) _inputFocusNode.unfocus();
      },
      child: Stack(
        children: [
          Column(
            children: [
              // Context Bar
              if (_selectedCategoryName.isNotEmpty || showWarning)
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.symmetric(
                    horizontal: DsSpacing.md,
                    vertical: DsSpacing.sm,
                  ),
                  decoration: BoxDecoration(
                    color: tokens.accent10,
                    border: Border(bottom: BorderSide(color: tokens.border)),
                  ),
                  child: Row(
                    children: [
                      // The icon follows the caption: a scope the restore
                      // cannot carry is a failure — the broken Quick Help
                      // cards' warning, not the hint bulb.
                      Icon(
                        showWarning
                            ? Icons.warning_amber_rounded
                            : Icons.lightbulb_outline,
                        size: 20,
                        color: showWarning ? tokens.danger : tokens.accent,
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (_selectedCategoryName.isNotEmpty)
                              Text(
                                "${tr('chatbot.contextPrefix')} $_selectedCategoryName",
                                style: TextStyle(
                                  fontWeight: FontWeight.w600,
                                  color: tokens.fg,
                                ),
                                overflow: TextOverflow.ellipsis,
                              ),
                            // A restored conversation whose scope tag the
                            // live hierarchy cannot carry names the tag
                            // here — the same diagnosis-in-danger the
                            // broken Quick Help cards render, and the fact
                            // the send guard would only announce at the
                            // first attempted follow-up.
                            if (hasDeadScopeTags)
                              Text(
                                tr(
                                  'chatbot.scopeTagGone',
                                  // A display list: the saved tags may
                                  // repeat (the count keeps them for the
                                  // send guard), the diagnosis names each
                                  // once.
                                  args: {
                                    'tags': _deadScopeTags.toSet().join(', '),
                                  },
                                ),
                                style: theme.textTheme.bodySmall?.copyWith(
                                  fontSize: tokens.textXs,
                                  color: tokens.danger,
                                ),
                              ),
                            // The broken-button verdict the restore
                            // already carries: the SAME caption the
                            // send guard announces at the first
                            // follow-up, named where the scope is
                            // shown instead of as a one-shot toast.
                            if (hasBrokenQuickHelpScope)
                              Text(
                                _quickHelpErrorCaption(activeScope),
                                style: theme.textTheme.bodySmall?.copyWith(
                                  fontSize: tokens.textXs,
                                  color: tokens.danger,
                                ),
                              ),
                          ],
                        ),
                      ),
                      DsButton(
                        iconOnly: true,
                        icon: Icons.close,
                        variant: DsButtonVariant.ghost,
                        overrideFg: tokens.fg,
                        onPressed: () => setCategoryContext("", ""),
                      ),
                    ],
                  ),
                ),

              // Messages
              Expanded(
                child: ListView.builder(
                  controller: _scrollController,
                  padding: const EdgeInsets.all(DsSpacing.md),
                  itemCount:
                      _messages.length +
                      ((_isLoading || _isStreaming) &&
                              !_agentLineCollapsed &&
                              _streamTargetIsTail
                          ? 1
                          : 0),
                  itemBuilder: (context, index) {
                    if (index == _messages.length &&
                        (_isLoading || _isStreaming) &&
                        _streamTargetIsTail) {
                      // The agent activity line: from the turn's first
                      // agent_activity frame it supersedes the legacy
                      // in-flight indicator; the collapse removed the slot
                      // entirely (never reached here).
                      return _buildStreamingIndicator();
                    }

                    final msg = _messages[index];
                    final bool isUser = msg['role'] == 'user';
                    final verdict = _verdictTruthTableOf(msg, isUser);
                    // The one-home sources guard, computed once per tile
                    // in the builder's scope: a corrupted record whose
                    // sources is not a List degrades to "no bar", never a
                    // throw in the build.
                    final List<dynamic>? barSources = _sourcesOf(
                      msg['sources'],
                    );
                    // The turn's live pause: the card replaces the answer
                    // body (a paused turn has no answer — the resumed run
                    // streams a fresh one into its own turn).
                    final Map<String, dynamic>? pauseState =
                        (!isUser && msg['agentPause'] is Map<String, dynamic>)
                        ? msg['agentPause'] as Map<String, dynamic>
                        : null;
                    // The turn ended on a failure (transport, timeout or a
                    // server error frame): the answer reads as errored, not
                    // as a normal "No response" success.
                    final bool isErrored = !isUser && msg['isError'] == true;
                    // Retrying an unsupported-language refusal re-sends the
                    // refused language; the remedy is changing language.
                    final bool offersRetry =
                        isErrored &&
                        msg['errorKey'] != 'chatbot.unsupportedLanguage';
                    // The feedback POST's own predicate: a usable server
                    // query id (the done frame's, or a restored record's).
                    // A local-only bubble (the welcome greeting, the
                    // in-flight placeholder) has none, and neither has an
                    // errored turn that never reached a done frame.
                    final bool hasQueryId =
                        _usableQueryId(msg['queryId']) != null;
                    // The footer renders only when it has something to
                    // say: the button's query id, a verdict caption, or a
                    // confidence. Every bubble gets the same rule, so a
                    // fact-less one (the welcome greeting) renders no
                    // empty row.
                    final bool hasFooterFacts =
                        hasQueryId ||
                        verdict.ungrounded ||
                        verdict.insufficient ||
                        verdict.unverified ||
                        msg['confidence'] != null;
                    // An errored turn without a query id reports nothing,
                    // whatever a stale field suggests: no footer.
                    final bool showFooter =
                        !isUser && (!isErrored || hasQueryId) && hasFooterFacts;
                    // The retry-in-place placeholder (#3023 follow-up): a
                    // streaming answer whose turn was replaced in place is
                    // not the transcript tail, so the tile carries its own
                    // streaming marker instead of the list-tail one.
                    final bool isStreamingMid =
                        _streamingPlaceholderId != null &&
                        !isUser &&
                        msg['id'] == _streamingPlaceholderId &&
                        !identical(_messages.last, msg);

                    return Align(
                      alignment: isUser
                          ? Alignment.centerRight
                          : Alignment.centerLeft,
                      child: Container(
                        // The bubble test handle, named after the web's
                        // message-bubble-bot / message-bubble-user. Flutter
                        // keys must be unique among siblings, so — unlike
                        // the web's constant attribute — the handle carries
                        // the message's own id as its discriminator (the
                        // handle contract's list rule); the stable forms a
                        // spec can address are the server ids of a restored
                        // transcript and the welcome bubble's 'welcome'. A
                        // message whose id is missing falls back to its
                        // position: no two entries in one list can share
                        // it, which is what keeps the build from crashing
                        // on a transcript the backend served without ids.
                        key: ValueKey(
                          'message-bubble-${isUser ? 'user' : 'bot'}-${msg['id'] ?? index}',
                        ),
                        margin: const EdgeInsets.symmetric(
                          vertical: DsSpacing.sm,
                        ),
                        padding: const EdgeInsets.all(DsSpacing.md),
                        constraints: BoxConstraints(
                          maxWidth: MediaQuery.of(context).size.width * 0.75,
                        ),
                        decoration: BoxDecoration(
                          color: isUser
                              ? tokens.accent
                              : (isDark ? tokens.surface : tokens.muted20),
                          borderRadius: BorderRadius.circular(DsRadii.xl),
                        ),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            if (pauseState != null)
                              AgentPauseCard(
                                pause: pauseState,
                                // The web binding's twin: the decision
                                // controls live only in the settled,
                                // well-formed window — never mid-stream,
                                // mid-decision, or on a terminal frame
                                // that names no pause/turn id.
                                enabled: _pauseDecidable(msg),
                                onDecide: (decision) =>
                                    _sendPauseDecision(msg, decision),
                              )
                            else
                              MarkdownBody(
                                data: msg['content'] ?? '',
                                styleSheet: MarkdownStyleSheet(
                                  p: TextStyle(
                                    color: isUser
                                        ? tokens.accentFg
                                        : (isErrored
                                              ? tokens.danger
                                              : tokens.fg),
                                    fontSize: tokens.textMd,
                                    height: 1.5,
                                  ),
                                  codeblockDecoration: BoxDecoration(
                                    color: isUser
                                        ? tokens.accentFg.withValues(alpha: 0.1)
                                        : (isDark
                                              ? tokens.fg30
                                              : tokens.muted20),
                                    borderRadius: BorderRadius.circular(
                                      DsRadii.md,
                                    ),
                                  ),
                                ),
                                selectable: true,
                                onTapLink: (text, href, title) {
                                  if (href != null) {
                                    launchUrl(
                                      Uri.parse(href),
                                      mode: LaunchMode.externalApplication,
                                    );
                                  }
                                },
                              ),

                            // The errored turn's caption (the web answer-
                            // error row's twin): the server prose stays in
                            // the answer body when the frame carried one,
                            // and this row names the localized reason the
                            // body cannot (timeout, generic failure).
                            if (isStreamingMid && !_agentLineCollapsed)
                              _buildStreamingIndicator(),

                            if (isErrored && msg['errorKey'] is String)
                              Padding(
                                padding: const EdgeInsets.only(
                                  top: DsSpacing.sm,
                                ),
                                child: Row(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Icon(
                                      Icons.error_outline,
                                      size: 16,
                                      color: tokens.danger,
                                    ),
                                    const SizedBox(width: DsSpacing.xs),
                                    Expanded(
                                      child: Text(
                                        tr(msg['errorKey'] as String),
                                        style: TextStyle(
                                          color: tokens.danger,
                                          fontSize: tokens.textSm,
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),

                            // The answer-level Retry (the web retry card's
                            // twin, #2961): the failed turn's re-ask rides
                            // the errored state itself, below the caption
                            // row above.
                            if (offersRetry)
                              Padding(
                                padding: const EdgeInsets.only(
                                  top: DsSpacing.xs,
                                ),
                                child: DsButton(
                                  label: tr('chatbot.retry'),
                                  icon: Icons.refresh,
                                  variant: DsButtonVariant.ghost,
                                  small: true,
                                  overrideFg: tokens.danger,
                                  onPressed: () => _retryAnswer(index),
                                ),
                              ),

                            // The per-answer related-sources bar (#1937):
                            // the same citation rows the web chat renders
                            // under every answer. The bar is navigation-
                            // agnostic; _openCitation decides what a tap
                            // means (browse / launch / honest notice).
                            if (!isUser &&
                                barSources != null &&
                                barSources.isNotEmpty)
                              AnswerSourcesBar(
                                sources: barSources,
                                labelBuilder: (n) => tr(
                                  'chatbot.sourcesBarLabel',
                                  args: {'n': n},
                                ),
                                onOpen: _openCitation,
                              ),

                            // The backend could not translate the answer into
                            // the requested language: the text above is the
                            // original answer, not a translation of it. Saying
                            // so is what keeps an English answer from being
                            // read as a translated one.
                            if (!isUser && msg['translationFailed'] == true)
                              Padding(
                                padding: const EdgeInsets.only(
                                  top: DsSpacing.sm,
                                ),
                                child: Row(
                                  children: [
                                    Icon(
                                      Icons.translate,
                                      size: 14,
                                      color: tokens.warning,
                                    ),
                                    const SizedBox(width: DsSpacing.xs),
                                    Expanded(
                                      child: Text(
                                        tr('chatbot.translationUnavailable'),
                                        style: TextStyle(
                                          fontSize: tokens.textXs,
                                          color: tokens.warning,
                                          fontStyle: FontStyle.italic,
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),

                            // The translated-grounded caption: the
                            // verification covered the answer in its
                            // original language, and the text above is a
                            // translation of it — the user reads the
                            // scope of the grounded claim, never a
                            // translated answer silently inheriting it.
                            if (verdict.scopeCaption)
                              Padding(
                                padding: const EdgeInsets.only(
                                  top: DsSpacing.sm,
                                ),
                                child: Row(
                                  children: [
                                    Icon(
                                      Icons.translate,
                                      size: 14,
                                      color: tokens.fg50,
                                    ),
                                    const SizedBox(width: DsSpacing.xs),
                                    Expanded(
                                      child: Text(
                                        tr(
                                          'chatbot.agentActivity.verificationTranslationScope',
                                        ),
                                        style: TextStyle(
                                          fontSize: tokens.textXs,
                                          color: tokens.fg50,
                                          fontStyle: FontStyle.italic,
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),

                            // Footer: Confidence & Feedback
                            if (showFooter)
                              Padding(
                                key: const ValueKey('feedback-footer'),
                                padding: const EdgeInsets.only(
                                  top: DsSpacing.md,
                                ),
                                child: Row(
                                  mainAxisAlignment:
                                      MainAxisAlignment.spaceBetween,
                                  children: [
                                    // The verdict truth table, answer
                                    // level: ungrounded keeps the existing
                                    // warning; unverified is its own
                                    // NEUTRAL note — it must never read
                                    // as "not based on library documents",
                                    // which claims a different fact. The
                                    // text flexes: the bubble is narrower
                                    // than the phone, and the long
                                    // localized labels clip otherwise.
                                    if (verdict.ungrounded)
                                      Expanded(
                                        child: Text(
                                          tr('chatbot.aiGeneratedNoDocs'),
                                          style: TextStyle(
                                            fontSize: tokens.textXs,
                                            color: tokens.warning,
                                            fontStyle: FontStyle.italic,
                                          ),
                                        ),
                                      )
                                    else if (verdict.insufficient)
                                      // The mechanical insufficiency pair
                                      // (#2363): nothing was drafted from
                                      // evidence — the generic caption
                                      // would read as a failure of a
                                      // verification that never applied.
                                      Expanded(
                                        child: Text(
                                          tr(
                                            'chatbot.agentActivity.verificationNotApplicable',
                                          ),
                                          style: TextStyle(
                                            fontSize: tokens.textXs,
                                            color: tokens.fg50,
                                            fontStyle: FontStyle.italic,
                                          ),
                                        ),
                                      )
                                    else if (verdict.unverified)
                                      Expanded(
                                        child: Text(
                                          tr(
                                            'chatbot.agentActivity.verificationUnavailable',
                                          ),
                                          style: TextStyle(
                                            fontSize: tokens.textXs,
                                            color: tokens.fg50,
                                            fontStyle: FontStyle.italic,
                                          ),
                                        ),
                                      )
                                    else if (msg['confidence'] != null)
                                      Expanded(
                                        child: Text(
                                          "${tr('sidebar.confidence')}: ${((msg['confidence'] as num) * 100).toStringAsFixed(1)}%",
                                          style: TextStyle(
                                            fontSize: tokens.textXs,
                                            color: tokens.fg50,
                                            fontStyle: FontStyle.italic,
                                          ),
                                        ),
                                      ),
                                    // Feedback Button: offered only when
                                    // there is a query to attach it to
                                    // (the POST's own predicate, and the
                                    // web twin's gate).
                                    if (hasQueryId)
                                      Tooltip(
                                        message: tr('feedback.title'),
                                        child: InkWell(
                                          onTap: () => _openFeedbackDialog(msg),
                                          borderRadius: BorderRadius.circular(
                                            DsRadii.lg,
                                          ),
                                          child: Padding(
                                            padding: const EdgeInsets.all(
                                              DsSpacing.xs,
                                            ),
                                            child: Icon(
                                              Icons.thumb_up_alt_outlined,
                                              size: 16,
                                              color: tokens.fg50,
                                            ),
                                          ),
                                        ),
                                      ),
                                  ],
                                ),
                              ),
                          ],
                        ),
                      ),
                    );
                  },
                ),
              ),

              // Input Area
              Container(
                padding: const EdgeInsets.all(DsSpacing.md),
                decoration: BoxDecoration(
                  color: tokens.surface,
                  border: Border(top: BorderSide(color: tokens.border)),
                ),
                child: Column(
                  children: [
                    Row(
                      children: [
                        Tooltip(
                          message: tr('chatbot.newChatTitle'),
                          child: DsButton(
                            iconOnly: true,
                            icon: Icons.add_circle_outline,
                            variant: DsButtonVariant.ghost,
                            overrideFg: tokens.fg,
                            onPressed: startNewChat,
                          ),
                        ),
                        Tooltip(
                          message: tr('chatbot.saveChat'),
                          child: DsButton(
                            iconOnly: true,
                            icon: Icons.save_outlined,
                            variant: DsButtonVariant.ghost,
                            overrideFg: tokens.fg,
                            onPressed: () {
                              _titleController.text = _conversationTitle;
                              setState(() => _showSaveDialog = true);
                            },
                          ),
                        ),
                        Tooltip(
                          message: tr('chatbot.exportChat'),
                          child: DsButton(
                            iconOnly: true,
                            icon: Icons.picture_as_pdf_outlined,
                            variant: DsButtonVariant.ghost,
                            overrideFg: tokens.fg,
                            onPressed: () {
                              _exportFilename =
                                  "chat_${DateTime.now().toIso8601String().split('T').first}";
                              setState(() => _showExportDialog = true);
                            },
                          ),
                        ),
                        const SizedBox(width: DsSpacing.sm),
                        Tooltip(
                          message: tr('chatbot.shareWhatsApp'),
                          child: IconButton(
                            onPressed: _shareToWhatsApp,
                            icon: SvgPicture.string(
                              '''
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
          <path fill="#25D366" d="M12.04 2c-5.46 0-9.91 4.45-9.91 9.91 0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.816 9.816 0 0 0 12.04 2m.01 16.61c-1.48 0-2.94-.4-4.21-1.15l-.3-.18-3.11.82.83-3.04-.19-.31a8.19 8.19 0 0 1-1.26-4.38c0-4.54 3.7-8.24 8.24-8.24 2.2 0 4.27.86 5.82 2.42a8.183 8.183 0 0 1 2.41 5.83c.02 4.54-3.68 8.23-8.23 8.23m4.53-6.18c-.25-.12-1.47-.72-1.69-.81-.23-.08-.39-.12-.56.12-.17.25-.64.81-.78.97-.14.17-.29.19-.54.06-.25-.12-1.05-.39-1.99-1.23-.74-.66-1.23-1.47-1.38-1.72-.14-.25-.02-.38.11-.51.11-.11.25-.29.37-.43s.17-.25.25-.41c.08-.17.04-.31-.02-.43-.06-.12-.56-1.34-.76-1.84-.2-.48-.41-.42-.56-.43h-.48c-.17 0-.43.06-.66.31-.22.25-.86.85-.86 2.07 0 1.22.89 2.4 1.01 2.56.12.17 1.75 2.67 4.23 3.74.59.26 1.05.41 1.41.52.59.19 1.13.16 1.56.1.48-.07 1.47-.6 1.67-1.18.21-.58.21-1.07.14-1.18s-.22-.16-.47-.28z"/>
        </svg>
        ''',
                              width: 24,
                              height: 24,
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: DsSpacing.sm),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            // The test handle the web declares on the same
                            // surface (composer-field): a patrol spec
                            // addresses the composer only through it.
                            key: const ValueKey('composer-field'),
                            controller: _inputController,
                            focusNode: _inputFocusNode,
                            style: TextStyle(color: tokens.fg),
                            decoration: InputDecoration(
                              hintText: tr('chatbot.placeholder'),
                              hintStyle: TextStyle(color: tokens.mutedSoft),
                              filled: true,
                              fillColor: isDark
                                  ? tokens.muted20
                                  : Colors.transparent,
                              border: OutlineInputBorder(
                                borderRadius: BorderRadius.circular(DsRadii.md),
                                borderSide: BorderSide(color: tokens.border),
                              ),
                              enabledBorder: OutlineInputBorder(
                                borderRadius: BorderRadius.circular(DsRadii.md),
                                borderSide: BorderSide(color: tokens.border),
                              ),
                              contentPadding: const EdgeInsets.symmetric(
                                horizontal: DsSpacing.md,
                                vertical: 14,
                              ),
                            ),
                            maxLines: null,
                            onSubmitted: (_) =>
                                _sendMessage(_inputController.text),
                          ),
                        ),
                        const SizedBox(width: 12),
                        DsButton(
                          iconOnly: true,
                          icon: Icons.send,
                          variant: DsButtonVariant.ghost,
                          overrideFg: tokens.accent,
                          onPressed: _isLoading || _isStreaming
                              ? null
                              : () => _sendMessage(_inputController.text),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          ),

          // Quick Help Overlay
          if (_showQuickHelpOverlay &&
              (broken.isNotEmpty || gridButtons.isNotEmpty) &&
              _treeSettled)
            Container(
              // The test handle the web declares on the same surface
              // (quick-help-overlay).
              key: const ValueKey('quick-help-overlay'),
              color: tokens.bg,
              padding: const EdgeInsets.symmetric(
                horizontal: DsSpacing.md,
                vertical: DsSpacing.xl,
              ),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Text(
                    tr('chatbot.whatCanIHelp'),
                    style: theme.textTheme.titleLarge?.copyWith(
                      fontWeight: FontWeight.bold,
                      color: tokens.fg,
                    ),
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: DsSpacing.lg),
                  Expanded(
                    child: LayoutBuilder(
                      builder: (context, constraints) {
                        // The layout reads degrade to the defaults for
                        // any malformed value — one copy beside the other
                        // config rules (see quick_help_scope.dart).
                        final int crossAxisCount = quickHelpGridColumns(
                          _quickHelpLayout,
                          maxWidth: constraints.maxWidth,
                        );
                        final double aspectRatio = quickHelpGridAspectRatio(
                          _quickHelpLayout,
                        );

                        // ONE scroll view for rows and grid: an outage
                        // breaks EVERY card, and a column of full-width
                        // rows can exceed the viewport. The slivers keep
                        // the shared scroll AND a lazy viewport: a
                        // shrinkWrap grid inside this scroll view built
                        // and laid out EVERY card on every frame, where
                        // the sliver rows and grid build only what the
                        // viewport (plus its cache extent) needs.
                        return CustomScrollView(
                          slivers: [
                            // The diagnosis rows are a builder sliver too
                            // — an outage breaks EVERY card, and an eager
                            // list would rebuild them all per frame.
                            SliverList(
                              delegate: SliverChildBuilderDelegate((
                                context,
                                index,
                              ) {
                                final (button, scope) = broken[index];
                                return _quickHelpBrokenCard(
                                  button: button,
                                  scope: scope,
                                  theme: theme,
                                  tokens: tokens,
                                  dark: isDark,
                                );
                              }, childCount: broken.length),
                            ),
                            SliverGrid(
                              gridDelegate:
                                  SliverGridDelegateWithFixedCrossAxisCount(
                                    crossAxisCount: crossAxisCount,
                                    childAspectRatio: aspectRatio,
                                    mainAxisSpacing: quickHelpGridSpacing,
                                    crossAxisSpacing: quickHelpGridSpacing,
                                  ),
                              // The grid renders the healthy TILE
                              // placements only — a healthy
                              // composer-placed entry has no mobile
                              // surface (a BROKEN composer entry keeps
                              // its diagnosis row above the grid: a
                              // broken card is a VISIBLE failure, and
                              // the surface it has nowhere to occupy
                              // does not change the failure the row
                              // names).
                              delegate: SliverChildBuilderDelegate((
                                context,
                                index,
                              ) {
                                final button = gridButtons[index];
                                final String translatedTitle =
                                    quickHelpTitleOf(button) ?? '';
                                final String iconAsset =
                                    button['iconAsset']?.toString() ?? '';
                                final String inlineSvg =
                                    button['iconInlineSvg']?.toString() ?? '';
                                final QuickHelpCardStyles cardStyles =
                                    button['styles'] as QuickHelpCardStyles;

                                return Material(
                                  // The test handle the web declares on the
                                  // same surface (quick-help-item),
                                  // discriminated by the button's own id —
                                  // the grid carries one tile per button, so
                                  // the keys stay unique among siblings.
                                  key: ValueKey(
                                    'quick-help-item-${button['id']}',
                                  ),
                                  color: Colors.transparent,
                                  child: InkWell(
                                    borderRadius: BorderRadius.circular(
                                      DsRadii.lg,
                                    ),
                                    onTap: () => _quickHelpPressed(button),
                                    child: _quickHelpCardShell(
                                      background: quickHelpCardBackgroundFor(
                                        cardStyles,
                                        tokens,
                                        isDark,
                                      ),
                                      borderColor:
                                          cardStyles.outline ??
                                          tokens.borderLight,
                                      child: Column(
                                        crossAxisAlignment:
                                            CrossAxisAlignment.start,
                                        children: [
                                          // The header is a FLEX
                                          // child: at an extreme
                                          // accessibility font scale
                                          // its text alone can ask
                                          // for more height than the
                                          // fixed tile has, and the
                                          // flex bound clips the
                                          // header instead of the
                                          // row forcing the column
                                          // past the tile.
                                          Flexible(
                                            child: _quickHelpCardHeader(
                                              broken: false,
                                              iconAsset: iconAsset,
                                              inlineSvg: inlineSvg,
                                              title: translatedTitle,
                                              theme: theme,
                                              tokens: tokens,
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                  ),
                                );
                              }, childCount: gridButtons.length),
                            ),
                          ],
                        );
                      },
                    ),
                  ),
                ],
              ),
            ),

          // Confirm Dialogs & Save/Export Alerts
          ConfirmDialog(
            visible: _showNewChatConfirm,
            title: tr('chatbot.dialogs.newChatTitle'),
            message: tr('chatbot.dialogs.newChatContent'),
            confirmText: tr('chatbot.dialogs.actions.discardAndNew'),
            cancelText: tr('common.cancel'),
            secondaryText: tr('chatbot.dialogs.actions.saveFirst'),
            onConfirm: () {
              setState(() => _showNewChatConfirm = false);
              _resetChat();
            },
            onCancel: () => setState(() => _showNewChatConfirm = false),
            onSecondary: () {
              setState(() => _showNewChatConfirm = false);
              _titleController.text = _conversationTitle;
              setState(() => _showSaveDialog = true);
            },
          ),
          ConfirmDialog(
            visible: _showLoadConfirm,
            title: tr('chatbot.dialogs.loadChatTitle'),
            message: tr('chatbot.dialogs.loadChatContent'),
            confirmText: tr('chatbot.dialogs.actions.discardAndLoad'),
            cancelText: tr('common.cancel'),
            secondaryText: tr('chatbot.dialogs.actions.saveFirst'),
            onConfirm: () {
              setState(() => _showLoadConfirm = false);
              _loadConversationDirect(_pendingLoadConversationId!);
            },
            onCancel: () => setState(() => _showLoadConfirm = false),
            onSecondary: () {
              setState(() => _showLoadConfirm = false);
              _titleController.text = _conversationTitle;
              setState(() => _showSaveDialog = true);
            },
          ),
          if (_showSaveDialog)
            Dialog(
              backgroundColor: tokens.surface,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(DsRadii.xl),
              ),
              insetPadding: const EdgeInsets.all(DsSpacing.md),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 480),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(
                        DsSpacing.lg,
                        DsSpacing.lg,
                        DsSpacing.md,
                        DsSpacing.md,
                      ),
                      child: Text(
                        tr('chatbot.dialogs.saveTitle'),
                        style: TextStyle(
                          color: tokens.fg,
                          fontSize: tokens.textLg,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    const Divider(height: 1),
                    Padding(
                      padding: const EdgeInsets.all(DsSpacing.lg),
                      child: TextField(
                        controller: _titleController,
                        style: TextStyle(color: tokens.fg),
                        decoration: InputDecoration(
                          hintText: tr('chatbot.dialogs.saveHint'),
                          hintStyle: TextStyle(color: tokens.mutedSoft),
                          border: const OutlineInputBorder(),
                        ),
                        onChanged: (v) => _conversationTitle = v,
                        autofocus: true,
                      ),
                    ),
                    const Divider(height: 1),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(
                        DsSpacing.md,
                        DsSpacing.sm,
                        DsSpacing.md,
                        DsSpacing.md,
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.end,
                        children: [
                          DsButton(
                            label: tr('common.cancel'),
                            variant: DsButtonVariant.ghost,
                            onPressed: () =>
                                setState(() => _showSaveDialog = false),
                          ),
                          const SizedBox(width: DsSpacing.sm),
                          DsButton(
                            label: tr('common.save'),
                            variant: DsButtonVariant.primary,
                            onPressed: () {
                              saveConversation().then((_) {});
                            },
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          if (_showExportDialog)
            Dialog(
              backgroundColor: tokens.surface,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(DsRadii.xl),
              ),
              insetPadding: const EdgeInsets.all(DsSpacing.md),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 480),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(
                        DsSpacing.lg,
                        DsSpacing.lg,
                        DsSpacing.md,
                        DsSpacing.md,
                      ),
                      child: Text(
                        tr('chatbot.dialogs.exportTitle'),
                        style: TextStyle(
                          color: tokens.fg,
                          fontSize: tokens.textLg,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    const Divider(height: 1),
                    Padding(
                      padding: const EdgeInsets.all(DsSpacing.lg),
                      child: TextField(
                        style: TextStyle(color: tokens.fg),
                        decoration: InputDecoration(
                          hintText: tr('chatbot.dialogs.exportHint'),
                          hintStyle: TextStyle(color: tokens.mutedSoft),
                        ),
                        onChanged: (v) => _exportFilename = v,
                        controller: TextEditingController(
                          text: _exportFilename,
                        ),
                      ),
                    ),
                    const Divider(height: 1),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(
                        DsSpacing.md,
                        DsSpacing.sm,
                        DsSpacing.md,
                        DsSpacing.md,
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.end,
                        children: [
                          DsButton(
                            label: tr('common.cancel'),
                            variant: DsButtonVariant.ghost,
                            onPressed: () =>
                                setState(() => _showExportDialog = false),
                          ),
                          const SizedBox(width: DsSpacing.sm),
                          DsButton(
                            label: tr('chatbot.dialogs.actions.export'),
                            variant: DsButtonVariant.primary,
                            onPressed: _exportFilename.trim().isEmpty
                                ? null
                                : exportChatToPDF,
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }
}

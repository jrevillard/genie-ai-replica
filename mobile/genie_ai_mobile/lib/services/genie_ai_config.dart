import 'dart:async';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:genie_ai_mobile/config/keycloak_config.dart';
import 'package:genie_ai_mobile/services/auth/insecure_http_client.dart';
import 'package:genie_ai_mobile/services/connectivity_service.dart';
import 'package:genie_ai_mobile/utils/config_resolver.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

/// The Quick Help buttons' load gate and `hidden`-flag shape report —
/// the mobile twin of the web's `validateQuickHelpButtons` (#1360,
/// #3383). The id rules are the SHIPPED contract: the id is the button's
/// ONLY identity (the tag a saved conversation carries and the key the
/// restore reads), so a missing, blank or non-string id — and two
/// buttons sharing one — refuse the document. On the web the loader
/// throws at its load and leaves the app unmounted; here the throw is
/// the tier ladder's rejection (#3373): the candidate is abandoned
/// whole and the next tier answers — the broken document never
/// ADOPTS. The app still mounts (on the bundled copy), so the web's
/// loud blank page has no twin: the rejection's only evidence is the
/// tier ladder's log line (a [debugPrint] console line — device-log
/// evidence only, never an app surface) — the gate's verdict is boot
/// integrity, not operator visibility.
///
/// The flag's VALUE is deliberate JS-truthiness parity (`configTruthy`):
/// a quoted `"false"` is a non-empty string and hides the card on both
/// platforms. The SHAPE, though, is a configuration property, and a
/// silently vanished card is a config typo with no evidence: where the
/// web warns on its console, the app reports on its log surface
/// (debugPrint). One report per malformed flag per document, named by
/// the button id — the id the gate above guarantees, so no report can
/// ever name a position instead.
void validateQuickHelpButtons(Map<String, dynamic> config) {
  final quickHelp = configSectionOf(config, [...chatConfigPath, 'quickHelp']);
  final buttons = quickHelp['buttons'];
  // An absent (or null) buttons block declares no buttons — the web's
  // `buttons == null` early return. Only a PRESENT-but-broken shape
  // refuses the load.
  if (buttons == null) return;
  if (buttons is! List) {
    throw const FormatException(
      'genie-ai-config.json: features.chat.quickHelp.buttons must be an '
      'array of buttons.',
    );
  }
  final seen = <String, int>{};
  for (var index = 0; index < buttons.length; index++) {
    // The web's gate reads `button?.id` on EVERY entry: a non-map entry
    // carries no id and refuses the document here, before the parse's
    // own skip rule could ever see it. configMapOf is the ONE container
    // guard every config read uses — a non-map entry degrades to the
    // empty map, whose 'id' is null.
    final button = configMapOf(buttons[index]);
    final rawId = button['id'];
    if (rawId is! String || rawId.trim().isEmpty) {
      throw FormatException(
        'genie-ai-config.json: Quick Help button #$index has no valid "id" '
        '— every button must carry a non-blank string id (the id is the '
        "button's identity: it is the tag a saved conversation carries "
        'and the key the restore reads).',
      );
    }
    final first = seen[rawId];
    if (first != null) {
      throw FormatException(
        'genie-ai-config.json: Quick Help button #$index duplicates the '
        'id "$rawId" of button #$first — ids must be unique.',
      );
    }
    seen[rawId] = index;
    final hidden = button['hidden'];
    if (hidden == null || hidden is bool) continue;
    debugPrint(
      'genie-ai-config.json: Quick Help button "$rawId" — the "hidden" flag '
      'must be a boolean, got ${hidden.runtimeType} (${jsonEncode(hidden)}); '
      "the value's truthiness decides "
      '(${configTruthy(hidden) ? 'hidden' : 'shown'}).',
    );
  }
}

class GenieAiConfig {
  static const String defaultTitle = 'Genie AI';

  // The default names an asset the bundle ships (pubspec declares
  // assets/images/): a bare "images/..." key can never resolve, so the
  // pre-fix default rendered the errorBuilder glyph on every config-load
  // failure (#1724).
  static const String defaultIconPath = 'assets/images/genie-ai-icon-light.svg';

  static const String bundledConfigAsset = 'assets/config/genie-ai-config.json';

  /// SharedPreferences key of the last ADOPTED served document (#3374).
  /// The same store the theme and font scale use; the value is the raw
  /// JSON body, written only after the document was fully adopted, so a
  /// stored body is a document a previous start proved coherent.
  static const String lastKnownConfigKey = 'runtime_config';

  static String title = defaultTitle; // Default fallback
  static String iconPath = defaultIconPath;
  static bool _loaded = false;

  /// The adopted configuration document — the deployment's served file
  /// fetched once at startup (#1211), the last adopted served document
  /// (#3374) or the bundled asset as the offline fallbacks, in that
  /// order. Every consumer (theme, welcome message, Quick Help,
  /// branding) reads THIS map, so a deployment's change reaches the
  /// installed app at its next ONLINE start — the web client's own
  /// model. Whether a document was adopted at all is [isLoaded]'s
  /// answer (an empty served document is a legal bare deployment,
  /// adopted as {}); when no source answered, this stays empty and
  /// consumers fall back to their own defaults.
  static Map<String, dynamic> config = const {};

  /// The runtime fetch of the deployment's configuration. A static
  /// field ONLY so the unit tests pin it to a deterministic answer
  /// (they run without a deployment; a live fetch here would make the
  /// bundled-fallback scenarios depend on whatever listens on the dev
  /// flavor's endpoint). Production never reassigns it.
  static Future<String?> Function() fetchRuntimeConfig = _fetchRuntimeConfig;

  /// Fetches the deployment's served configuration file — the same
  /// `/config/genie-ai-config.json` the web client loads, served by the
  /// same origin the flavor already names ([KeycloakConfig.backendUrl]).
  /// Any transport failure (unreachable, non-200, empty body, timeout)
  /// answers null: the caller falls back to the bundled copy, the web's
  /// own rule. Self-signed venues follow the flavor's
  /// `allowInsecureConnections`, the same switch the auth stack uses.
  static Future<String?> _fetchRuntimeConfig() async {
    http.Client? client;
    try {
      final keycloak = getConfig();
      client = keycloak.allowInsecureConnections
          ? InsecureHttpClient()
          : http.Client();
      final uri = Uri.parse(
        '${keycloak.backendUrl}/config/genie-ai-config.json',
      );
      final response = await client
          .get(uri)
          .timeout(const Duration(seconds: 10));
      if (response.statusCode == 200 && response.body.isNotEmpty) {
        return response.body;
      }
      // A silent non-200 would make a wrong deployment origin (one that
      // does not route /config/ to the frontend) invisible: #1211 would
      // be inert with no evidence anywhere. Name the status and URL.
      debugPrint(
        '[CONFIG] Runtime config fetch answered ${response.statusCode} '
        'for $uri — using the bundled copy',
      );
      return null;
    } catch (e) {
      // The ONE transport-failure site: every throw this path can
      // produce (an unreachable host, a timeout, the flavorless-release
      // case where getConfig() fails before any request is made) lands
      // here, and the bundled copy answers.
      debugPrint(
        '[CONFIG] Runtime config fetch failed, using the bundled copy: $e',
      );
      return null;
    } finally {
      client?.close();
    }
  }

  /// The served document, decoded. Null when the fetch cannot answer
  /// (any transport failure — the fetcher never throws) OR the body
  /// does not decode into an object: the web's own rule, a malformed
  /// served file falls back to the bundled copy — the same document a
  /// deployer would have edited by hand.
  static Future<Map<String, dynamic>?> _runtimeConfigOrNull() async {
    String? body;
    try {
      body = await fetchRuntimeConfig();
    } catch (e) {
      // The seam's contract is "null on any failure" (the fetcher logs
      // its own failures and never throws); this net keeps a future
      // contract violation on the same bundled-copy path instead of
      // degrading the branding to the bare defaults — and names it, so
      // the violation is visible in the log.
      debugPrint('[CONFIG] fetchRuntimeConfig violated its contract: $e');
      body = null;
    }
    if (body == null) return null;
    try {
      final decoded = _decodeConfigMap(body);
      if (decoded == null) {
        debugPrint(
          '[CONFIG] Served config is not a JSON object, '
          'using the bundled copy',
        );
      }
      return decoded;
    } catch (e) {
      debugPrint(
        '[CONFIG] Served config did not decode, using the bundled copy: $e',
      );
      return null;
    }
  }

  /// The decode-and-typecheck both config bodies go through: the map,
  /// null when the JSON is not an object. Throws when the body is not
  /// JSON at all — the call sites log their own source.
  static Map<String, dynamic>? _decodeConfigMap(String body) {
    final decoded = json.decode(body);
    return decoded is Map<String, dynamic> ? decoded : null;
  }

  /// The last adopted served document, persisted by [load] on every
  /// successful fetch (#3374). An OFFLINE start reads this tier BETWEEN
  /// the served fetch and the bundled asset: without it the app would
  /// silently revert the deployment's branding, welcome message and
  /// Quick Help cards to the bundle whenever the fetch cannot answer,
  /// even though every earlier ONLINE start adopted the deployment's
  /// document. Staleness is bounded by the same trust the web places in
  /// its service-worker cache — the stored copy IS what the deployment
  /// served last. A body that does not decode (a truncated write) or a
  /// store that cannot be opened answers null, the bundled copy's cue.
  static Future<Map<String, dynamic>?> _lastKnownConfigOrNull() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final body = prefs.getString(lastKnownConfigKey);
      if (body == null) return null;
      final decoded = _decodeConfigMap(body);
      if (decoded == null) {
        debugPrint(
          '[CONFIG] Persisted config is not a JSON object, '
          'using the bundled copy',
        );
      }
      return decoded;
    } catch (e) {
      debugPrint(
        '[CONFIG] No usable persisted config, using the bundled copy: $e',
      );
      return null;
    }
  }

  /// Persists an ADOPTED served document under [lastKnownConfigKey] —
  /// called after every derived read succeeded, so the stored body is
  /// always a document a start proved coherent. A store failure is
  /// logged and swallowed: the next offline start falls to the bundled
  /// copy, never to a broken startup.
  static Future<void> _persistLastKnown(Map<String, dynamic> decoded) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(lastKnownConfigKey, json.encode(decoded));
    } catch (e) {
      debugPrint(
        '[CONFIG] Persisting the adopted config failed '
        '(the next offline start uses the bundled copy): $e',
      );
    }
  }

  /// Loads the configuration, by tier: the deployment's served file
  /// first, the last adopted served document (#3374) when the fetch
  /// cannot answer, the bundled asset when neither of the above
  /// answers (including a stored copy the ladder rejects).
  /// Call once at startup, before the first frame.
  ///
  /// The fetch decision consults the persisted tier on the OFFLINE
  /// path (#3371's review fix): an ONLINE device always fetches; an
  /// OFFLINE device with a stored copy skips the fetch (it can only
  /// burn the timeout before the stored tier answers anyway); an
  /// offline device WITHOUT one attempts it regardless — connectivity's
  /// verdict is not infallible (the plugin's documented false "none"
  /// at startup, split-DNS networks where the backend stays reachable)
  /// and with no stored branding the attempt is the only path to the
  /// deployment's document.
  ///
  /// Adoption is per-candidate ATOMIC (#3373): every derived read (the
  /// shape report, the title and icon resolution) runs on a candidate
  /// BEFORE any static is touched, and the commit is the last statement
  /// — a candidate that decodes but fails a derived read is rejected
  /// WHOLE and the next tier answers, so one bad publish cannot demote
  /// the app past a good stored copy. The web's loader rejects a
  /// shape-broken file the same all-or-nothing way.
  static Future<void> load() async {
    if (_loaded) return;
    try {
      // ONE verdict for the whole decision (the watchdog can flip the
      // flag between the fetch gate and the skip log below).
      final online = ConnectivityService().isOnline;
      Map<String, dynamic>? adopted;
      var adoptedFromFetch = false;

      // ONE adoption path for every tier: try a candidate atomically,
      // stop at the first tier that adopts. The null answer of a tier
      // (its source could not be read at all) falls through like a
      // rejection — the next tier answers.
      Future<void> tryTier(
        Future<Map<String, dynamic>?> Function() tier, {
        required bool fromFetch,
      }) async {
        if (adopted != null) return;
        final Map<String, dynamic>? candidate = await tier();
        if (candidate == null) return;
        try {
          adopted = await _adopt(candidate);
          adoptedFromFetch = fromFetch;
        } catch (e) {
          debugPrint(
            '[CONFIG] A config candidate was rejected, '
            'trying the next tier: $e',
          );
        }
      }

      // The tiers are LAZY: each read/decode happens only when the
      // ladder reaches it. A start that adopted the served document
      // never opens the prefs store for the stored copy or the asset
      // bundle for the bundled one — and a widget-test FakeAsync zone
      // cannot answer an unmocked asset read at all, which is why the
      // bundled copy must never be read eagerly. The stored tier reads
      // its store once, on first demand.
      Map<String, dynamic>? storedCache;
      Future<Map<String, dynamic>?> storedTier() async =>
          storedCache ??= await _lastKnownConfigOrNull();

      Future<Map<String, dynamic>?> bundledTier() async =>
          json.decode(await rootBundle.loadString(bundledConfigAsset))
              as Map<String, dynamic>;

      if (online) {
        await tryTier(_runtimeConfigOrNull, fromFetch: true);
        await tryTier(storedTier, fromFetch: false);
      } else {
        // The gate's input: an OFFLINE device with a stored copy skips
        // the fetch (it can only burn the timeout before the stored
        // tier answers anyway); an offline device WITHOUT one attempts
        // it regardless — connectivity's verdict is not infallible (the
        // plugin's documented false "none" at startup, split-DNS
        // networks where the backend stays reachable) and with no
        // stored branding the attempt is the only path to the
        // deployment's document.
        final Map<String, dynamic>? stored = await storedTier();
        if (stored != null) {
          debugPrint(
            '[CONFIG] Offline — skipping the runtime config fetch '
            '(the persisted copy answers when it can, the bundled copy '
            'otherwise)',
          );
          await tryTier(() async => stored, fromFetch: false);
        } else {
          await tryTier(_runtimeConfigOrNull, fromFetch: true);
        }
      }
      await tryTier(bundledTier, fromFetch: false);
      if (adopted == null) return;

      // Persist only a document that came from the fetch (the stored
      // tier is already persisted) and only after the adoption above
      // succeeded — the stored body must stay a proven-coherent
      // document (#3374). Off the startup critical path: the copy
      // matters at the NEXT start, never this one.
      if (adoptedFromFetch) {
        unawaited(_persistLastKnown(adopted!));
      }
    } catch (e) {
      debugPrint("Error loading Genie AI Config: $e");
    }
  }

  /// Adopts ONE candidate document atomically (#3373): the shape report
  /// and every derived read run on the candidate BEFORE any static is
  /// touched, and the commit is the last statement — a malformed value
  /// anywhere (e.g. a string-typed app.icon, whose derived read throws)
  /// leaves the previous or default state intact, never the split
  /// "config adopted, load failed" partition. Returns the adopted
  /// document; throws when the candidate is not adoptable.
  static Future<Map<String, dynamic>> _adopt(
    Map<String, dynamic> decoded,
  ) async {
    // The load gate and shape report run on the candidate before
    // adoption — a hand-edited served config gets the same evidence the
    // bundled copy would (#1360). The id rules THROW deliberately
    // (#3383): the throw is caught by the tier ladder and reads as a
    // rejection — the candidate is abandoned whole and the next tier
    // answers, which is the atomicity below holding, not breaking it.
    validateQuickHelpButtons(decoded);

    // Derive into locals first, commit last.
    var adoptedTitle = title;
    var adoptedIconPath = iconPath;
    if (decoded.containsKey('app')) {
      final appConfig = decoded['app'];

      // Get Title
      if (appConfig['title'] != null) {
        adoptedTitle = appConfig['title'];
      }

      // Get Icon Value
      // JSON structure was: "icon": { "type": "file", "value": "..." }
      if (appConfig['icon'] != null && appConfig['icon']['value'] != null) {
        adoptedIconPath = await _resolveIconAsset(appConfig['icon']['value']);
      }
    }

    // The commit — one adoption truth, reached only when every read
    // above succeeded.
    config = decoded;
    title = adoptedTitle;
    iconPath = adoptedIconPath;
    _loaded = true;
    return decoded;
  }

  /// Resolves a configuration icon value to a bundled asset key, by
  /// SHAPE: a SERVED value (`/config/...`, the web's own shape)
  /// resolves through the basename rule — the basename under the
  /// bundled config-asset directory, the same rule the Quick Help
  /// resolver applies to a card icon; every OTHER shape resolves
  /// through the direct-key reading first (a leading slash stripped, a
  /// bare relative key used as-is; the pre-#1724 reading — a config
  /// may name any bundled asset, e.g. `assets/images/genie_ai_icon.png`)
  /// with the basename rule as its second reading. A value the bundle
  /// cannot serve in either form (not a string, no basename, or a name
  /// the app does not carry — the web config ships icons the mobile
  /// does not bundle) falls back to [defaultIconPath]: never a path
  /// the errorBuilder glyph answers.
  static Future<String> _resolveIconAsset(dynamic value) async {
    if (value is! String) return defaultIconPath;
    final basename = value.split('/').last;
    // The readings, per shape: a SERVED value (the web's /config/...
    // shape) resolves through the basename rule — its stripped key is
    // never a bundle key, so probing it first would burn a
    // guaranteed-miss asset round trip on every startup. Any OTHER
    // shape resolves through the direct-key reading FIRST (a leading
    // slash stripped; a bare relative key used as-is) — the pre-#1724
    // reading, which the basename rule must not orphan or preempt:
    // when both spellings exist in the bundle (a basename twin under
    // assets/config/), the direct key names the file the config
    // author pointed at.
    final stripped = value.startsWith('/') ? value.substring(1) : value;
    final configDirCandidate = basename.isNotEmpty
        ? 'assets/config/$basename'
        : '';
    final candidates = value.startsWith('/config/')
        ? <String>[if (configDirCandidate.isNotEmpty) configDirCandidate]
        : <String>[
            if (stripped.isNotEmpty) stripped,
            if (configDirCandidate.isNotEmpty && configDirCandidate != stripped)
              configDirCandidate,
          ];
    for (final candidate in candidates) {
      try {
        await rootBundle.load(candidate);
        return candidate;
      } catch (_) {
        // Not bundled under this reading — try the next, else default.
      }
    }
    return defaultIconPath;
  }

  /// Clears every static back to its pre-load state — the tests'
  /// singleton reset (the load-once guard and the adopted document must
  /// not leak one test's configuration into the next). The persisted
  /// tier is device state and is deliberately not touched here: tests
  /// reset it through the SharedPreferences mock instead.
  @visibleForTesting
  static void reset() {
    title = defaultTitle;
    iconPath = defaultIconPath;
    config = const {};
    _loaded = false;
    fetchRuntimeConfig = _fetchRuntimeConfig;
  }

  static bool get isLoaded => _loaded;
}

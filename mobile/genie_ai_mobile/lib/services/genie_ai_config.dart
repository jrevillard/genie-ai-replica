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

/// The Quick Help buttons' `hidden`-flag shape report — the mobile twin
/// of the web's `validateQuickHelpButtons` (#1360). The flag's VALUE is
/// deliberate JS-truthiness parity (`configTruthy`): a quoted `"false"`
/// is a non-empty string and hides the card on both platforms. The
/// SHAPE, though, is a configuration property, and a silently vanished
/// card is a config typo with no evidence: where the web warns on its
/// console, the app reports on its log surface (debugPrint). One report
/// per malformed flag per document, named by the button id — the same
/// once-per-session semantics the web keeps, because this runs once per
/// configuration load. No behaviour change: the truthiness decides, and
/// the app still boots.
void validateQuickHelpButtons(Map<String, dynamic> config) {
  final quickHelp = configSectionOf(config, [...chatConfigPath, 'quickHelp']);
  final buttons = quickHelp['buttons'];
  if (buttons is! List) return;
  for (var index = 0; index < buttons.length; index++) {
    final button = buttons[index];
    if (button is! Map<String, dynamic>) continue;
    final hidden = button['hidden'];
    if (hidden == null || hidden is bool) continue;
    // The web names every button by its id (its loader throws on a
    // missing id before this check); the mobile's parse skips a
    // missing-id entry silently, so the report falls back to the
    // position — the web's own naming for a position-known button.
    final rawId = button['id'];
    final named = rawId is String && rawId.trim().isNotEmpty
        ? '"$rawId"'
        : '#$index';
    debugPrint(
      'genie-ai-config.json: Quick Help button $named — the "hidden" flag '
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
      final decoded = json.decode(body);
      return decoded is Map<String, dynamic> ? decoded : null;
    } catch (e) {
      debugPrint(
        '[CONFIG] Served config did not decode, using the bundled copy: $e',
      );
      return null;
    }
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
      final decoded = json.decode(body);
      return decoded is Map<String, dynamic> ? decoded : null;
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
  /// The fetch decision reads the persisted tier FIRST (#3371's review
  /// fix): an ONLINE device always fetches; an OFFLINE device with a
  /// stored copy skips the fetch (it can only burn the timeout before
  /// the stored tier answers anyway); an offline device WITHOUT one
  /// attempts it regardless — connectivity's verdict is not infallible
  /// (the plugin's documented false "none" at startup, split-DNS
  /// networks where the backend stays reachable) and with no stored
  /// branding the attempt is the only path to the deployment's
  /// document.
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
      // flag between the fetch gate and the log line below).
      final online = ConnectivityService().isOnline;
      final Map<String, dynamic>? stored = await _lastKnownConfigOrNull();
      final Map<String, dynamic>? served = (online || stored == null)
          ? await _runtimeConfigOrNull()
          : null;
      if (served == null && stored != null && !online) {
        debugPrint(
          '[CONFIG] Offline — skipping the runtime config fetch '
          '(the persisted copy answers when it can, the bundled copy '
          'otherwise)',
        );
      }

      // The candidates, best first: the served document, the stored
      // copy, then the bundled asset — decoded ONLY when the ladder
      // reaches it (a widget-test FakeAsync zone cannot answer the
      // asset platform call, and a start that adopted a served document
      // has no business paying the read anyway; Dart's `??` was lazy
      // for the same reason).
      Map<String, dynamic>? adopted;
      var adoptedFromFetch = false;
      for (final Map<String, dynamic> candidate in <Map<String, dynamic>>[
        ?served,
        ?stored,
      ]) {
        try {
          adopted = await _adopt(candidate);
          adoptedFromFetch = identical(candidate, served);
          break;
        } catch (e) {
          debugPrint(
            '[CONFIG] A config candidate was rejected, '
            'trying the next tier: $e',
          );
        }
      }
      if (adopted == null) {
        try {
          adopted = await _adopt(
            json.decode(await rootBundle.loadString(bundledConfigAsset))
                as Map<String, dynamic>,
          );
        } catch (e) {
          debugPrint('[CONFIG] The bundled copy is not adoptable either: $e');
        }
      }
      if (adopted == null) return;

      // Persist only a document that came from the fetch (the stored
      // tier is already persisted) and only after the adoption above
      // succeeded — the stored body must stay a proven-coherent
      // document (#3374). Off the startup critical path: the copy
      // matters at the NEXT start, never this one.
      if (adoptedFromFetch) {
        unawaited(_persistLastKnown(adopted));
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
    // The shape report runs on the candidate before adoption — a
    // hand-edited served config gets the same evidence the bundled copy
    // would (#1360). The report is read-only and defensive by
    // construction, so it cannot break the atomicity below.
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

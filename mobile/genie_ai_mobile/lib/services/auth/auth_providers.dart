import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;

import '../../config/keycloak_config.dart';
import '../keycloak/keycloak_service.dart';
import 'app_auth.dart';
import 'auth_logger.dart';
import 'auth_notifier.dart';
import 'auth_state.dart';
import 'connectivity_checker.dart';
import 'insecure_http_client.dart';
import '../http/timeout_client.dart';
import 'token_storage.dart';
import 'token_refresher.dart';

final tokenStorageProvider = Provider<TokenStorage>((ref) {
  return SecureTokenStorage();
});

/// The refresh MECHANISM as a leaf (#2019 half-two): depends only on the
/// auth leaf providers, so both `AuthNotifier` and the API interceptor can
/// depend on it without any path re-entering `authProvider`. Owning the
/// single-flight future in one instance is what keeps Keycloak's rotating
/// refresh token from being spent twice concurrently.
final tokenRefresherProvider = Provider<TokenRefresher>((ref) {
  return TokenRefresher(
    keycloakService: ref.watch(keycloakServiceProvider),
    appAuth: ref.watch(appAuthProvider),
    tokenStorage: ref.watch(tokenStorageProvider),
    connectivityChecker: ref.watch(connectivityCheckerProvider),
    logger: ref.read(authLoggerProvider),
  );
});

final authLoggerProvider = Provider<AuthLogger>((ref) {
  return AuthLogger();
});

final keycloakServiceProvider = Provider<KeycloakService>((ref) {
  final config = getConfig();
  final http.Client client = config.allowInsecureConnections
      ? InsecureHttpClient()
      : http.Client();
  // #380: the auth chain rides its own transport (it must not depend on the
  // API graph), and without a bound its endpoints hang the same way —
  // end_session's GET and a cache-miss discovery are awaited inside logout()'s
  // Future.wait, so an unresponsive Keycloak held logout open forever. One
  // wrapper here bounds every transport call this service makes (headers
  // only — bodies are never cut).
  final timeoutClient = TimeoutClient(inner: client);
  ref.onDispose(timeoutClient.close);
  return KeycloakService(
    keycloakConfig: config,
    httpClient: timeoutClient,
    logger: ref.read(authLoggerProvider),
  );
});

final appAuthProvider = Provider<AppAuth>((ref) {
  return const FlutterAppAuthAdapter();
});

final authProvider = NotifierProvider<AuthNotifier, AuthState>(
  AuthNotifier.new,
);

final connectivityCheckerProvider = Provider<ConnectivityChecker>((ref) {
  return RealConnectivityChecker();
});

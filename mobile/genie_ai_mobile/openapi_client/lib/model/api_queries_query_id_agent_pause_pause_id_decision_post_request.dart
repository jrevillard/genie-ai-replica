//
// AUTO-GENERATED FILE, DO NOT MODIFY!
//
// @dart=2.18

// ignore_for_file: unused_element, unused_import
// ignore_for_file: always_put_required_named_parameters_first
// ignore_for_file: constant_identifier_names
// ignore_for_file: lines_longer_than_80_chars

part of openapi.api;

class ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest {
  /// Returns a new [ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest] instance.
  ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest({
    required this.decision,
  });

  ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision decision;

  @override
  bool operator ==(Object other) => identical(this, other) || other is ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest &&
    other.decision == decision;

  @override
  int get hashCode =>
    // ignore: unnecessary_parenthesis
    (decision.hashCode);

  @override
  String toString() => 'ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest[decision=$decision]';

  Map<String, dynamic> toJson() {
    final json = <String, dynamic>{};
      json[r'decision'] = this.decision;
    return json;
  }

  /// Returns a new [ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest] instance and imports its values from
  /// [value] if it's a [Map], null otherwise.
  // ignore: prefer_constructors_over_static_methods
  static ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest? fromJson(dynamic value) {
    if (value is Map) {
      final json = value.cast<String, dynamic>();

      // Ensure that the map contains the required keys.
      // Note 1: the values aren't checked for validity beyond being non-null.
      // Note 2: this code is stripped in release mode!
      assert(() {
        assert(json.containsKey(r'decision'), 'Required key "ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest[decision]" is missing from JSON.');
        assert(json[r'decision'] != null, 'Required key "ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest[decision]" has a null value in JSON.');
        return true;
      }());

      return ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest(
        decision: ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision.fromJson(json[r'decision'])!,
      );
    }
    return null;
  }

  static List<ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest> listFromJson(dynamic json, {bool growable = false,}) {
    final result = <ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest>[];
    if (json is List && json.isNotEmpty) {
      for (final row in json) {
        final value = ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest.fromJson(row);
        if (value != null) {
          result.add(value);
        }
      }
    }
    return result.toList(growable: growable);
  }

  static Map<String, ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest> mapFromJson(dynamic json) {
    final map = <String, ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest>{};
    if (json is Map && json.isNotEmpty) {
      json = json.cast<String, dynamic>(); // ignore: parameter_assignments
      for (final entry in json.entries) {
        final value = ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest.fromJson(entry.value);
        if (value != null) {
          map[entry.key] = value;
        }
      }
    }
    return map;
  }

  // maps a json object with a list of ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest-objects as value to a dart map
  static Map<String, List<ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest>> mapListFromJson(dynamic json, {bool growable = false,}) {
    final map = <String, List<ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest>>{};
    if (json is Map && json.isNotEmpty) {
      // ignore: parameter_assignments
      json = json.cast<String, dynamic>();
      for (final entry in json.entries) {
        map[entry.key] = ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequest.listFromJson(entry.value, growable: growable,);
      }
    }
    return map;
  }

  /// The list of required keys that must be present in a JSON.
  static const requiredKeys = <String>{
    'decision',
  };
}


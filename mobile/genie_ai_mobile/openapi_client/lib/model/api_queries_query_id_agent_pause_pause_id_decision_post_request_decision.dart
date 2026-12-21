//
// AUTO-GENERATED FILE, DO NOT MODIFY!
//
// @dart=2.18

// ignore_for_file: unused_element, unused_import
// ignore_for_file: always_put_required_named_parameters_first
// ignore_for_file: constant_identifier_names
// ignore_for_file: lines_longer_than_80_chars

part of openapi.api;

class ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision {
  /// Returns a new [ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision] instance.
  ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision({
    required this.callIndex,
    this.approve,
    this.chosenOption,
  });

  /// The pending call the decision addresses.
  int callIndex;

  /// The approval kinds' decision.
  ///
  /// Please note: This property should have been non-nullable! Since the specification file
  /// does not include a default value (using the "default:" property), however, the generated
  /// source code must fall back to having a nullable type.
  /// Consider adding a "default:" property in the specification file to hide this note.
  ///
  bool? approve;

  /// The choice kinds' selected option.
  ///
  /// Please note: This property should have been non-nullable! Since the specification file
  /// does not include a default value (using the "default:" property), however, the generated
  /// source code must fall back to having a nullable type.
  /// Consider adding a "default:" property in the specification file to hide this note.
  ///
  String? chosenOption;

  @override
  bool operator ==(Object other) => identical(this, other) || other is ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision &&
    other.callIndex == callIndex &&
    other.approve == approve &&
    other.chosenOption == chosenOption;

  @override
  int get hashCode =>
    // ignore: unnecessary_parenthesis
    (callIndex.hashCode) +
    (approve == null ? 0 : approve!.hashCode) +
    (chosenOption == null ? 0 : chosenOption!.hashCode);

  @override
  String toString() => 'ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision[callIndex=$callIndex, approve=$approve, chosenOption=$chosenOption]';

  Map<String, dynamic> toJson() {
    final json = <String, dynamic>{};
      json[r'call_index'] = this.callIndex;
    if (this.approve != null) {
      json[r'approve'] = this.approve;
    } else {
      json[r'approve'] = null;
    }
    if (this.chosenOption != null) {
      json[r'chosen_option'] = this.chosenOption;
    } else {
      json[r'chosen_option'] = null;
    }
    return json;
  }

  /// Returns a new [ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision] instance and imports its values from
  /// [value] if it's a [Map], null otherwise.
  // ignore: prefer_constructors_over_static_methods
  static ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision? fromJson(dynamic value) {
    if (value is Map) {
      final json = value.cast<String, dynamic>();

      // Ensure that the map contains the required keys.
      // Note 1: the values aren't checked for validity beyond being non-null.
      // Note 2: this code is stripped in release mode!
      assert(() {
        assert(json.containsKey(r'call_index'), 'Required key "ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision[call_index]" is missing from JSON.');
        assert(json[r'call_index'] != null, 'Required key "ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision[call_index]" has a null value in JSON.');
        return true;
      }());

      return ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision(
        callIndex: mapValueOfType<int>(json, r'call_index')!,
        approve: mapValueOfType<bool>(json, r'approve'),
        chosenOption: mapValueOfType<String>(json, r'chosen_option'),
      );
    }
    return null;
  }

  static List<ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision> listFromJson(dynamic json, {bool growable = false,}) {
    final result = <ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision>[];
    if (json is List && json.isNotEmpty) {
      for (final row in json) {
        final value = ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision.fromJson(row);
        if (value != null) {
          result.add(value);
        }
      }
    }
    return result.toList(growable: growable);
  }

  static Map<String, ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision> mapFromJson(dynamic json) {
    final map = <String, ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision>{};
    if (json is Map && json.isNotEmpty) {
      json = json.cast<String, dynamic>(); // ignore: parameter_assignments
      for (final entry in json.entries) {
        final value = ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision.fromJson(entry.value);
        if (value != null) {
          map[entry.key] = value;
        }
      }
    }
    return map;
  }

  // maps a json object with a list of ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision-objects as value to a dart map
  static Map<String, List<ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision>> mapListFromJson(dynamic json, {bool growable = false,}) {
    final map = <String, List<ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision>>{};
    if (json is Map && json.isNotEmpty) {
      // ignore: parameter_assignments
      json = json.cast<String, dynamic>();
      for (final entry in json.entries) {
        map[entry.key] = ApiQueriesQueryIdAgentPausePauseIdDecisionPostRequestDecision.listFromJson(entry.value, growable: growable,);
      }
    }
    return map;
  }

  /// The list of required keys that must be present in a JSON.
  static const requiredKeys = <String>{
    'call_index',
  };
}


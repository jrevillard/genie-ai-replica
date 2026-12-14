//
// AUTO-GENERATED FILE, DO NOT MODIFY!
//
// @dart=2.18

// ignore_for_file: unused_element, unused_import
// ignore_for_file: always_put_required_named_parameters_first
// ignore_for_file: constant_identifier_names
// ignore_for_file: lines_longer_than_80_chars

part of openapi.api;

class ApiOkfConceptsResolveReposPostRequest {
  /// Returns a new [ApiOkfConceptsResolveReposPostRequest] instance.
  ApiOkfConceptsResolveReposPostRequest({
    this.pairs = const [],
  });

  List<ApiOkfConceptsResolveReposPostRequestPairsInner> pairs;

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is ApiOkfConceptsResolveReposPostRequest &&
          _deepEquality.equals(other.pairs, pairs);

  @override
  int get hashCode =>
      // ignore: unnecessary_parenthesis
      (pairs.hashCode);

  @override
  String toString() => 'ApiOkfConceptsResolveReposPostRequest[pairs=$pairs]';

  Map<String, dynamic> toJson() {
    final json = <String, dynamic>{};
    json[r'pairs'] = this.pairs;
    return json;
  }

  /// Returns a new [ApiOkfConceptsResolveReposPostRequest] instance and imports its values from
  /// [value] if it's a [Map], null otherwise.
  // ignore: prefer_constructors_over_static_methods
  static ApiOkfConceptsResolveReposPostRequest? fromJson(dynamic value) {
    if (value is Map) {
      final json = value.cast<String, dynamic>();

      // Ensure that the map contains the required keys.
      // Note 1: the values aren't checked for validity beyond being non-null.
      // Note 2: this code is stripped in release mode!
      assert(() {
        assert(json.containsKey(r'pairs'),
            'Required key "ApiOkfConceptsResolveReposPostRequest[pairs]" is missing from JSON.');
        assert(json[r'pairs'] != null,
            'Required key "ApiOkfConceptsResolveReposPostRequest[pairs]" has a null value in JSON.');
        return true;
      }());

      return ApiOkfConceptsResolveReposPostRequest(
        pairs: ApiOkfConceptsResolveReposPostRequestPairsInner.listFromJson(
            json[r'pairs']),
      );
    }
    return null;
  }

  static List<ApiOkfConceptsResolveReposPostRequest> listFromJson(
    dynamic json, {
    bool growable = false,
  }) {
    final result = <ApiOkfConceptsResolveReposPostRequest>[];
    if (json is List && json.isNotEmpty) {
      for (final row in json) {
        final value = ApiOkfConceptsResolveReposPostRequest.fromJson(row);
        if (value != null) {
          result.add(value);
        }
      }
    }
    return result.toList(growable: growable);
  }

  static Map<String, ApiOkfConceptsResolveReposPostRequest> mapFromJson(
      dynamic json) {
    final map = <String, ApiOkfConceptsResolveReposPostRequest>{};
    if (json is Map && json.isNotEmpty) {
      json = json.cast<String, dynamic>(); // ignore: parameter_assignments
      for (final entry in json.entries) {
        final value =
            ApiOkfConceptsResolveReposPostRequest.fromJson(entry.value);
        if (value != null) {
          map[entry.key] = value;
        }
      }
    }
    return map;
  }

  // maps a json object with a list of ApiOkfConceptsResolveReposPostRequest-objects as value to a dart map
  static Map<String, List<ApiOkfConceptsResolveReposPostRequest>>
      mapListFromJson(
    dynamic json, {
    bool growable = false,
  }) {
    final map = <String, List<ApiOkfConceptsResolveReposPostRequest>>{};
    if (json is Map && json.isNotEmpty) {
      // ignore: parameter_assignments
      json = json.cast<String, dynamic>();
      for (final entry in json.entries) {
        map[entry.key] = ApiOkfConceptsResolveReposPostRequest.listFromJson(
          entry.value,
          growable: growable,
        );
      }
    }
    return map;
  }

  /// The list of required keys that must be present in a JSON.
  static const requiredKeys = <String>{
    'pairs',
  };
}

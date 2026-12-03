//
// AUTO-GENERATED FILE, DO NOT MODIFY!
//
// @dart=2.18

// ignore_for_file: unused_element, unused_import
// ignore_for_file: always_put_required_named_parameters_first
// ignore_for_file: constant_identifier_names
// ignore_for_file: lines_longer_than_80_chars

part of openapi.api;

class ResolveRepoResponse {
  /// Returns a new [ResolveRepoResponse] instance.
  ResolveRepoResponse({
    required this.repoId,
    this.bundleVersion,
  });

  String repoId;

  /// The repository's version counter — a NUMBER (the publish counter), like the card's own bundle_version.
  int? bundleVersion;

  @override
  bool operator ==(Object other) => identical(this, other) || other is ResolveRepoResponse &&
    other.repoId == repoId &&
    other.bundleVersion == bundleVersion;

  @override
  int get hashCode =>
    // ignore: unnecessary_parenthesis
    (repoId.hashCode) +
    (bundleVersion == null ? 0 : bundleVersion!.hashCode);

  @override
  String toString() => 'ResolveRepoResponse[repoId=$repoId, bundleVersion=$bundleVersion]';

  Map<String, dynamic> toJson() {
    final json = <String, dynamic>{};
      json[r'repo_id'] = this.repoId;
    if (this.bundleVersion != null) {
      json[r'bundle_version'] = this.bundleVersion;
    } else {
      json[r'bundle_version'] = null;
    }
    return json;
  }

  /// Returns a new [ResolveRepoResponse] instance and imports its values from
  /// [value] if it's a [Map], null otherwise.
  // ignore: prefer_constructors_over_static_methods
  static ResolveRepoResponse? fromJson(dynamic value) {
    if (value is Map) {
      final json = value.cast<String, dynamic>();

      // Ensure that the map contains the required keys.
      // Note 1: the values aren't checked for validity beyond being non-null.
      // Note 2: this code is stripped in release mode!
      assert(() {
        assert(json.containsKey(r'repo_id'), 'Required key "ResolveRepoResponse[repo_id]" is missing from JSON.');
        assert(json[r'repo_id'] != null, 'Required key "ResolveRepoResponse[repo_id]" has a null value in JSON.');
        return true;
      }());

      return ResolveRepoResponse(
        repoId: mapValueOfType<String>(json, r'repo_id')!,
        bundleVersion: mapValueOfType<int>(json, r'bundle_version'),
      );
    }
    return null;
  }

  static List<ResolveRepoResponse> listFromJson(dynamic json, {bool growable = false,}) {
    final result = <ResolveRepoResponse>[];
    if (json is List && json.isNotEmpty) {
      for (final row in json) {
        final value = ResolveRepoResponse.fromJson(row);
        if (value != null) {
          result.add(value);
        }
      }
    }
    return result.toList(growable: growable);
  }

  static Map<String, ResolveRepoResponse> mapFromJson(dynamic json) {
    final map = <String, ResolveRepoResponse>{};
    if (json is Map && json.isNotEmpty) {
      json = json.cast<String, dynamic>(); // ignore: parameter_assignments
      for (final entry in json.entries) {
        final value = ResolveRepoResponse.fromJson(entry.value);
        if (value != null) {
          map[entry.key] = value;
        }
      }
    }
    return map;
  }

  // maps a json object with a list of ResolveRepoResponse-objects as value to a dart map
  static Map<String, List<ResolveRepoResponse>> mapListFromJson(dynamic json, {bool growable = false,}) {
    final map = <String, List<ResolveRepoResponse>>{};
    if (json is Map && json.isNotEmpty) {
      // ignore: parameter_assignments
      json = json.cast<String, dynamic>();
      for (final entry in json.entries) {
        map[entry.key] = ResolveRepoResponse.listFromJson(entry.value, growable: growable,);
      }
    }
    return map;
  }

  /// The list of required keys that must be present in a JSON.
  static const requiredKeys = <String>{
    'repo_id',
  };
}


//
// AUTO-GENERATED FILE, DO NOT MODIFY!
//
// @dart=2.18

// ignore_for_file: unused_element, unused_import
// ignore_for_file: always_put_required_named_parameters_first
// ignore_for_file: constant_identifier_names
// ignore_for_file: lines_longer_than_80_chars

part of openapi.api;

class ConceptCardBundleVersionMismatch {
  /// Returns a new [ConceptCardBundleVersionMismatch] instance.
  ConceptCardBundleVersionMismatch({
    this.requested,
    this.served,
  });

  ///
  /// Please note: This property should have been non-nullable! Since the specification file
  /// does not include a default value (using the "default:" property), however, the generated
  /// source code must fall back to having a nullable type.
  /// Consider adding a "default:" property in the specification file to hide this note.
  ///
  String? requested;

  String? served;

  @override
  bool operator ==(Object other) => identical(this, other) || other is ConceptCardBundleVersionMismatch &&
    other.requested == requested &&
    other.served == served;

  @override
  int get hashCode =>
    // ignore: unnecessary_parenthesis
    (requested == null ? 0 : requested!.hashCode) +
    (served == null ? 0 : served!.hashCode);

  @override
  String toString() => 'ConceptCardBundleVersionMismatch[requested=$requested, served=$served]';

  Map<String, dynamic> toJson() {
    final json = <String, dynamic>{};
    if (this.requested != null) {
      json[r'requested'] = this.requested;
    } else {
      json[r'requested'] = null;
    }
    if (this.served != null) {
      json[r'served'] = this.served;
    } else {
      json[r'served'] = null;
    }
    return json;
  }

  /// Returns a new [ConceptCardBundleVersionMismatch] instance and imports its values from
  /// [value] if it's a [Map], null otherwise.
  // ignore: prefer_constructors_over_static_methods
  static ConceptCardBundleVersionMismatch? fromJson(dynamic value) {
    if (value is Map) {
      final json = value.cast<String, dynamic>();

      // Ensure that the map contains the required keys.
      // Note 1: the values aren't checked for validity beyond being non-null.
      // Note 2: this code is stripped in release mode!
      assert(() {
        return true;
      }());

      return ConceptCardBundleVersionMismatch(
        requested: mapValueOfType<String>(json, r'requested'),
        served: mapValueOfType<String>(json, r'served'),
      );
    }
    return null;
  }

  static List<ConceptCardBundleVersionMismatch> listFromJson(dynamic json, {bool growable = false,}) {
    final result = <ConceptCardBundleVersionMismatch>[];
    if (json is List && json.isNotEmpty) {
      for (final row in json) {
        final value = ConceptCardBundleVersionMismatch.fromJson(row);
        if (value != null) {
          result.add(value);
        }
      }
    }
    return result.toList(growable: growable);
  }

  static Map<String, ConceptCardBundleVersionMismatch> mapFromJson(dynamic json) {
    final map = <String, ConceptCardBundleVersionMismatch>{};
    if (json is Map && json.isNotEmpty) {
      json = json.cast<String, dynamic>(); // ignore: parameter_assignments
      for (final entry in json.entries) {
        final value = ConceptCardBundleVersionMismatch.fromJson(entry.value);
        if (value != null) {
          map[entry.key] = value;
        }
      }
    }
    return map;
  }

  // maps a json object with a list of ConceptCardBundleVersionMismatch-objects as value to a dart map
  static Map<String, List<ConceptCardBundleVersionMismatch>> mapListFromJson(dynamic json, {bool growable = false,}) {
    final map = <String, List<ConceptCardBundleVersionMismatch>>{};
    if (json is Map && json.isNotEmpty) {
      // ignore: parameter_assignments
      json = json.cast<String, dynamic>();
      for (final entry in json.entries) {
        map[entry.key] = ConceptCardBundleVersionMismatch.listFromJson(entry.value, growable: growable,);
      }
    }
    return map;
  }

  /// The list of required keys that must be present in a JSON.
  static const requiredKeys = <String>{
  };
}


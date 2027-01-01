//
// AUTO-GENERATED FILE, DO NOT MODIFY!
//
// @dart=2.18

// ignore_for_file: unused_element, unused_import
// ignore_for_file: always_put_required_named_parameters_first
// ignore_for_file: constant_identifier_names
// ignore_for_file: lines_longer_than_80_chars

part of openapi.api;


class CurrentUserApi {
  CurrentUserApi([ApiClient? apiClient]) : apiClient = apiClient ?? defaultApiClient;

  final ApiClient apiClient;

  /// Get user context for AI enrichment
  ///
  /// Returns a sanitized subset of user data for OPEA AI context enrichment. User is resolved from the JWT.
  ///
  /// Note: This method returns the HTTP [Response].
  Future<Response> apiMeContextGetWithHttpInfo() async {
    // ignore: prefer_const_declarations
    final path = r'/api/me/context';

    // ignore: prefer_final_locals
    Object? postBody;

    final queryParams = <QueryParam>[];
    final headerParams = <String, String>{};
    final formParams = <String, String>{};

    const contentTypes = <String>[];


    return apiClient.invokeAPI(
      path,
      'GET',
      queryParams,
      postBody,
      headerParams,
      formParams,
      contentTypes.isEmpty ? null : contentTypes.first,
    );
  }

  /// Get user context for AI enrichment
  ///
  /// Returns a sanitized subset of user data for OPEA AI context enrichment. User is resolved from the JWT.
  Future<void> apiMeContextGet() async {
    final response = await apiMeContextGetWithHttpInfo();
    if (response.statusCode >= HttpStatus.badRequest) {
      throw ApiException(response.statusCode, await _decodeBodyBytes(response));
    }
  }

  /// Delete user account (GDPR right to erasure)
  ///
  /// Deletes the user from Keycloak and erases all PII from ArangoDB (soft-delete with nullification). This action is irreversible.
  ///
  /// Note: This method returns the HTTP [Response].
  Future<Response> apiMeDeletePostWithHttpInfo() async {
    // ignore: prefer_const_declarations
    final path = r'/api/me/delete';

    // ignore: prefer_final_locals
    Object? postBody;

    final queryParams = <QueryParam>[];
    final headerParams = <String, String>{};
    final formParams = <String, String>{};

    const contentTypes = <String>[];


    return apiClient.invokeAPI(
      path,
      'POST',
      queryParams,
      postBody,
      headerParams,
      formParams,
      contentTypes.isEmpty ? null : contentTypes.first,
    );
  }

  /// Delete user account (GDPR right to erasure)
  ///
  /// Deletes the user from Keycloak and erases all PII from ArangoDB (soft-delete with nullification). This action is irreversible.
  Future<ApiMeDeletePost200Response?> apiMeDeletePost() async {
    final response = await apiMeDeletePostWithHttpInfo();
    if (response.statusCode >= HttpStatus.badRequest) {
      throw ApiException(response.statusCode, await _decodeBodyBytes(response));
    }
    // When a remote server returns no body with a status of 204, we shall not decode it.
    // At the time of writing this, `dart:convert` will throw an "Unexpected end of input"
    // FormatException when trying to decode an empty string.
    if (response.body.isNotEmpty && response.statusCode != HttpStatus.noContent) {
      return await apiClient.deserializeAsync(await _decodeBodyBytes(response), 'ApiMeDeletePost200Response',) as ApiMeDeletePost200Response;
    
    }
    return null;
  }

  /// Get current user profile
  ///
  /// Returns the full profile of the authenticated user. User is resolved from the JWT — no ID parameter needed.
  ///
  /// Note: This method returns the HTTP [Response].
  Future<Response> apiMeGetWithHttpInfo() async {
    // ignore: prefer_const_declarations
    final path = r'/api/me';

    // ignore: prefer_final_locals
    Object? postBody;

    final queryParams = <QueryParam>[];
    final headerParams = <String, String>{};
    final formParams = <String, String>{};

    const contentTypes = <String>[];


    return apiClient.invokeAPI(
      path,
      'GET',
      queryParams,
      postBody,
      headerParams,
      formParams,
      contentTypes.isEmpty ? null : contentTypes.first,
    );
  }

  /// Get current user profile
  ///
  /// Returns the full profile of the authenticated user. User is resolved from the JWT — no ID parameter needed.
  Future<void> apiMeGet() async {
    final response = await apiMeGetWithHttpInfo();
    if (response.statusCode >= HttpStatus.badRequest) {
      throw ApiException(response.statusCode, await _decodeBodyBytes(response));
    }
  }

  /// Update current user profile
  ///
  /// Self-service profile update. JIT fields (email, name) forwarded to Keycloak Account API, custom fields saved to ArangoDB.
  ///
  /// Note: This method returns the HTTP [Response].
  ///
  /// Parameters:
  ///
  /// * [String] data:
  ///   JSON string containing user profile data
  ///
  /// * [List<MultipartFile>] files:
  ///   Files to upload (optional)
  Future<Response> apiMePutWithHttpInfo({ String? data, List<MultipartFile>? files, }) async {
    // ignore: prefer_const_declarations
    final path = r'/api/me';

    // ignore: prefer_final_locals
    Object? postBody;

    final queryParams = <QueryParam>[];
    final headerParams = <String, String>{};
    final formParams = <String, String>{};

    const contentTypes = <String>['multipart/form-data', 'application/json'];

    bool hasFields = false;
    final mp = MultipartRequest('PUT', Uri.parse(path));
    if (data != null) {
      hasFields = true;
      mp.fields[r'data'] = parameterToString(data);
    }
    if (files != null) {
      hasFields = true;
      mp.files.addAll(files);
    }
    if (hasFields) {
      postBody = mp;
    }

    return apiClient.invokeAPI(
      path,
      'PUT',
      queryParams,
      postBody,
      headerParams,
      formParams,
      contentTypes.isEmpty ? null : contentTypes.first,
    );
  }

  /// Update current user profile
  ///
  /// Self-service profile update. JIT fields (email, name) forwarded to Keycloak Account API, custom fields saved to ArangoDB.
  ///
  /// Parameters:
  ///
  /// * [String] data:
  ///   JSON string containing user profile data
  ///
  /// * [List<MultipartFile>] files:
  ///   Files to upload (optional)
  Future<void> apiMePut({ String? data, List<MultipartFile>? files, }) async {
    final response = await apiMePutWithHttpInfo( data: data, files: files, );
    if (response.statusCode >= HttpStatus.badRequest) {
      throw ApiException(response.statusCode, await _decodeBodyBytes(response));
    }
  }

  /// Reset user profile data
  ///
  /// Resets the authenticated user's profile data while preserving the account identity fields (email, name, roles, issuer/subject) and creation date. Also purges the user's server-side chat history (conversations, messages, folders, queries and their feedback).
  ///
  /// Note: This method returns the HTTP [Response].
  Future<Response> apiMeResetDataPostWithHttpInfo() async {
    // ignore: prefer_const_declarations
    final path = r'/api/me/reset-data';

    // ignore: prefer_final_locals
    Object? postBody;

    final queryParams = <QueryParam>[];
    final headerParams = <String, String>{};
    final formParams = <String, String>{};

    const contentTypes = <String>[];


    return apiClient.invokeAPI(
      path,
      'POST',
      queryParams,
      postBody,
      headerParams,
      formParams,
      contentTypes.isEmpty ? null : contentTypes.first,
    );
  }

  /// Reset user profile data
  ///
  /// Resets the authenticated user's profile data while preserving the account identity fields (email, name, roles, issuer/subject) and creation date. Also purges the user's server-side chat history (conversations, messages, folders, queries and their feedback).
  Future<ApiMeResetDataPost200Response?> apiMeResetDataPost() async {
    final response = await apiMeResetDataPostWithHttpInfo();
    if (response.statusCode >= HttpStatus.badRequest) {
      throw ApiException(response.statusCode, await _decodeBodyBytes(response));
    }
    // When a remote server returns no body with a status of 204, we shall not decode it.
    // At the time of writing this, `dart:convert` will throw an "Unexpected end of input"
    // FormatException when trying to decode an empty string.
    if (response.body.isNotEmpty && response.statusCode != HttpStatus.noContent) {
      return await apiClient.deserializeAsync(await _decodeBodyBytes(response), 'ApiMeResetDataPost200Response',) as ApiMeResetDataPost200Response;
    
    }
    return null;
  }
}

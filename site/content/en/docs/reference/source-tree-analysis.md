---
title: "Source Tree Analysis"
description: "A walk-through of the GENIE.AI repository structure: every component, its purpose, and its dependencies."
weight: 2
section: "reference"
aliases:
  - /docs/core/source-tree-analysis/
mode: reference
persona: contributor
owner: docs-stewards
last_reviewed: 2026-09-29
---

> **For developers.** A walk-through of the repository layout — use it to find where a component lives and what it depends on. Operators and content managers do not need this page.

## Table of Contents

1. [Overview](#overview)
2. [Top-Level Directory Structure](#top-level-directory-structure)
3. [Part 1: Frontend (Vue 3 Web App)](#part-1-frontend-vue-3-web-app)
4. [Part 2: Backend (Node.js/Express API)](#part-2-backend-nodejsexpress-api)
5. [Part 3: Document Repository](#part-3-document-repository)
6. [Part 4: Mobile (Flutter App)](#part-4-mobile-flutter-app)
7. [Part 5: AI/ML (OPEA Microservices)](#part-5-aiml-opea-microservices)
8. [Part 6: API Gateway (Kong/Nginx)](#part-6-api-gateway-kongnginx)
9. [Part 7: Agentic & Knowledge Services (`agent-service`, `okf-server`)](#part-7-agentic--knowledge-services-agent-service-okf-server)
10. [Integration Points](#integration-points)
11. [Configuration & Deployment](#configuration--deployment)
12. [Testing Structure](#testing-structure)

---

## Overview

GENIE.AI is a sovereign, DPG-compliant RAG (Retrieval-Augmented Generation) system with multilingual support. The monorepo is organized into 7 main parts:

```
genie-ai/
├── components/gov-chat-frontend/     # Part 1: Vue 3 web UI
├── components/gov-chat-backend/      # Part 2: Node.js/Express API
├── components/document-repository/   # Part 3: File upload/processing
├── mobile/genie_ai_mobile/           # Part 4: Flutter mobile app
├── genie-ai-overlay/                 # Part 5: Python/FastAPI OPEA services (dataprep)
├── api-gateway-solution/             # Part 6: Kong/Nginx gateway
├── components/agent-service/         # Part 7: Python/FastAPI agentic RAG runtime
├── components/retrieval-service/     # Part 7: Python/FastAPI search & rerank service
├── components/okf-server/            # Part 7: Node.js/Express Open Knowledge Format server
├── components/shared/lib/            # Shared Node.js helpers (auth, tracing, logging, MELT)
├── deploy/                           # Ansible playbooks
├── configs/                          # Service configurations
├── docs/                             # Documentation
├── tests/                            # Integration tests
└── docker-compose.yaml               # Single-file orchestration
```

---

## Top-Level Directory Structure

```
genie-ai/
├── .claude/                    # Claude Code configuration and rules
├── .serena/                    # Serena MCP cache and memories
├── _bmad/                      # BMAD framework scripts and configs
├── _bmad-output/               # BMAD planning artifacts
├── api-gateway-solution/       # Part 6: API Gateway
├── components/                 # Parts 1-3 & 7: Frontend, Backend, Doc Repo, Agent Service, Retrieval Service, OKF Server, Shared Lib
├── configs/                    # Service configurations (prompts, Keycloak, PostgreSQL)
├── data/                       # Country-specific data and backups
├── deploy/                     # Ansible deployment playbooks
├── docs/                       # Project documentation
├── document-translation/       # Translation service examples
├── genie-ai-overlay/           # Part 5: AI/ML OPEA microservices
├── mobile/                     # Part 4: Flutter mobile app
├── scripts/                    # Utility scripts
├── secrets/                    # SSL certificates (gitignored)
├── tests/                      # Integration and E2E tests
├── docker-compose.yaml         # Single-file orchestration (all parts)
├── env                         # Environment variables template
└── CLAUDE.md                   # AI agent instructions
```

---

## Part 1: Frontend (Vue 3 Web App)
**Purpose:** Single-page application for chat interface, analytics dashboard, and admin console  
**Tech Stack:** Vue 3 (Options API), Vuex, vue-i18n, ApexCharts, Axios, Vue CLI

### Directory Structure

```
components/gov-chat-frontend/
├── public/                     # Static assets served directly
│   ├── config/                 # Runtime branding, theme-variables.css, quickhelp/
│   ├── icons/                  # UI icons (SVG, profile1-8.png, downloads/)
│   └── runtime/                # Runtime config mount point
├── scripts/                    # Build and utility scripts (validate-config-schema.js)
├── src/                        # Main application source
│   ├── __tests__/              # Unit tests (Jest)
│   ├── adapters/               # Transport adapters (hexagon)
│   │   └── http/               # axios-instance.js, api-client.js, base-url.js, index.js
│   ├── assets/                 # Images, SVGs, global-theme.css
│   ├── components/             # Reusable Vue components (see UI Component Inventory for full catalogue)
│   │   ├── admin/              # Admin console panels and QueryInspector/
│   │   ├── charts/             # ApexCharts analytics widgets
│   │   ├── ds/                 # Design System primitives (CI-pinned inventory)
│   │   ├── okf/                # OKF Studio views, wizard, steps, and concept editor
│   │   └── *.vue               # Top-level chat, sidebar, dialogs, analytics, admin, profile, and settings views
│   ├── composables/            # Vue 3 composition functions (sidebarLayout.js, useChartTheme.js)
│   ├── config/                 # Application configuration (languageConfig.js, oidcConfig.js)
│   ├── core/                   # Leaf modules below all layers (eventBus.js)
│   ├── i18n/                   # Internationalization (index.js, instance.js, whitelist.js)
│   │   └── locales/            # 12 locale files (en.js source of truth, ar, bn, de, es, fr, id, pt, ru, sw, th, zh)
│   ├── mixins/                 # Shared Vue mixins (translateMixin.js, evalContextSurfaceMixin.js)
│   ├── ports/                  # Capability contracts (api-client.js)
│   ├── services/               # Domain API services (keycloakAuthService, chatbotService,
│   │                           #   chatHistoryService, fileService, documentFileService,
│   │                           #   analyticsService, adminDashboardService, userService,
│   │                           #   userProfileService, serviceTreeService, labelService,
│   │                           #   notificationService, weatherService, databaseOperationsService,
│   │                           #   studioService, repoOkfService, conceptService, evalContextService,
│   │                           #   ragasService, index.js, etc.)
│   ├── store/                  # Vuex state management
│   │   ├── index.js            # Store entry point and localStorage persistence plugin
│   │   ├── chatHistoryStore.js # Chat history module
│   │   └── modules/            # auth.js, conversation.js, okf.js, status.js
│   ├── styles/                 # Additive visual-effects layer (genie-visual-effects.css)
│   ├── utils/                  # Shared utilities (ThemeManager, configResolver, documentStatus,
│   │                           #   document-opener, localeDetection, okfCitation, etc.)
│   ├── views/                  # Page-level components
│   │   ├── DashboardView.vue   # Main dashboard page
│   │   └── CallbackView.vue    # OIDC callback handler
│   ├── App.vue                 # Root component
│   ├── main.js                 # Application entry point
│   ├── router.js               # Vue Router configuration and OIDC guard
│   ├── config-loader.js        # Runtime window.APP_CONFIG loader
│   ├── config-error-screen.js  # Boot-time config error screen
│   ├── eventBus.js             # Legacy event-bus shim (forwards to core/eventBus.js)
│   ├── fileDialogSafe.js       # File dialog utilities
│   ├── theme-components.css    # Component-specific theme styles
│   └── charts-apex-overrides.css # ApexCharts customization
├── .eslintrc.cjs               # Legacy ESLint configuration
├── eslint.config.js            # ESLint flat configuration
├── babel.config.js             # Babel configuration
├── jest.config.js              # Jest test configuration
├── jsconfig.json               # Editor path aliases
├── package.json                # Dependencies and scripts
├── vue.config.js               # Vue CLI build configuration
├── docker-entrypoint.sh        # Container startup script (generates runtime config.js)
├── Dockerfile                  # Container image
├── nginx.conf                  # In-container static file server config
└── README.md                   # Component documentation
```

### Entry Points

- **`src/main.js`**: Application bootstrap, Vue app initialization, plugin registration
- **`src/App.vue`**: Root component with router-view
- **`src/router.js`**: Route definitions (DashboardView, CallbackView, UnifiedAnalytics, UserProfileComponent, SettingsComponent, AdminDashboard)

### Key Integration Points

- **Backend API:** Requests target `window.APP_CONFIG.apiUrl` (default `/api`) via `components/gov-chat-frontend/src/adapters/http/` (`api-client.js`, `base-url.js`, `axios-instance.js`); gateway `/api/*` routing is configured in `api-gateway-solution/` and the Helm charts
- **Keycloak:** OIDC authentication flow (`src/services/keycloakAuthService.js`)
- **i18n:** Translations synced with backend ArangoDB collections
- **ArangoDB:** Direct vector search for service categories (via backend proxy)

---

## Part 2: Backend (Node.js/Express API)
**Purpose:** BFF (Backend for Frontend) API, authentication proxy, business logic  
**Tech Stack:** Node.js 22, Express, JWT, Winston, ArangoDB driver, Redis client

### Directory Structure

```
components/gov-chat-backend/
├── __tests__/                    # Unit tests (Jest)
├── design/                       # Design documentation
├── scripts/                      # Utility scripts
├── services/                     # Agentic relay helpers (agent-*.js, translation/*)
├── src/                          # The hexagon (rules: src/CLAUDE.md)
│   ├── domain/                   # Pure core: errors, pagination, sse-frame, port-check,
│   │                              #   analytics, catalog, chat, security, translation, user
│   ├── ports/                    # Capability contracts (one file per capability)
│   ├── adapters/                 # Tool adapters: arangodb, cpu-translation, keycloak,
│   │                              #   local-fs, okf, opea, open-meteo, redis, self-probe,
│   │                              #   victorialogs, vllm
│   └── host/                     # Composition root and HTTP edge
│       ├── main.js               # Application entry point (createApp, initializeServices,
│       │                          #   registerRoutes, start; ROUTE_CONFIGS at line 191)
│       ├── config.js             # Environment configuration
│       ├── tracing.js            # OpenTelemetry SDK initialization (first import in main.js)
│       ├── admin/                # admin-dashboard, analytics, database-operations, logs,
│       │                          #   security-scan services
│       ├── catalog/              # service-category-service
│       ├── chat/
│       │   ├── query-service.js
│       │   ├── translation-service.js
│       │   ├── retrieval-config-client.js
│       │   └── history/          # chat-history-service
│       ├── http/
│       │   ├── controllers/      # analyticsController, authController
│       │   ├── middleware/       # keycloak-auth-middleware
│       │   ├── routers/          # 11 Express routers (one per API area)
│       │   └── swagger/          # OpenAPI definition, schemas, OAuth2 base
│       ├── identity/             # keycloak-proxy-service, session-service,
│       │                          #   user-profile-service, user-provisioning-service
│       ├── observability/        # db-tracing
│       └── weather/              # weather-service
├── test-fixtures/                # Test data
├── tests/                         # Integration test fixtures
├── docker-entrypoint.sh          # Container startup script
├── Dockerfile                    # Container image
├── Dockerfile.migrations         # Database migrations image
├── .eslintrc.json                # Legacy ESLint configuration
├── eslint.config.js              # ESLint flat configuration
├── package.json                  # Dependencies and scripts
├── package-lock.json             # Locked dependencies
├── README.md                     # Component documentation
└── DocumentTranslationServiceConfigurationGuide.md # Translation service config
```

### Entry Points

- **`src/host/main.js`**: Application bootstrap — `createApp()`, `initializeServices()`, `registerRoutes()`, `start()`
- **`src/host/config.js`**: Environment configuration
- **`src/host/tracing.js`**: OpenTelemetry SDK initialization (first import in `main.js`)
- **`src/CLAUDE.md`**: The four-layer dependency rules and the architecture gate

### Key Integration Points

- **Keycloak:** OIDC authentication middleware (`components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js`), shared verifier (`components/shared/lib/keycloak-auth-service.js`), Admin API proxy (`components/gov-chat-backend/src/host/identity/keycloak-proxy-service.js`)
- **ArangoDB:** Adapters under `components/gov-chat-backend/src/adapters/arangodb/`, wired by `components/gov-chat-backend/src/host/main.js`
- **Redis:** Translation cache and user-provisioning invalidation pub/sub (`components/gov-chat-backend/src/adapters/redis/cache-client.js`) — not used for sessions or general caching
- **Agent service:** Chat query orchestration (`components/gov-chat-backend/src/host/chat/query-service.js` → `components/gov-chat-backend/services/agent-frame-writer.js` / `components/gov-chat-backend/services/agent-json-result.js` → `components/agent-service/`)
- **Document Repository:** File upload proxy (`components/gov-chat-backend/src/host/admin/security-scan-service.js` → `components/document-repository/`)
- **Translation Service:** Translation backend proxy (`components/gov-chat-backend/src/host/chat/translation-service.js` → `components/gov-chat-backend/src/adapters/cpu-translation/translation.js` / `components/gov-chat-backend/src/adapters/vllm/translation.js`)

---

## Part 3: Document Repository
**Purpose:** File upload, virus scanning, and document processing pipeline  
**Tech Stack:** Node.js/Express, Multer, ClamAV, ArangoDB

### Directory Structure

```
components/document-repository/
├── scripts/                      # Utility scripts (clamav-node.sh)
├── src/                          # Application source
│   ├── __tests__/                # Unit, contract, and integration tests (Jest)
│   ├── config/                   # appConfig.js, rolePolicy.js, swaggerConfig.js
│   ├── controllers/              # HTTP handlers (fileController.js, labelController.js)
│   ├── middlewares/              # errorHandler.js, fileUpload.js, keycloak-auth-middleware.js
│   ├── routes/                   # Express routers (fileRoutes.js, labelRoutes.js)
│   ├── services/                 # fileService.js, labelService.js, metadataService.js, securityService.js
│   ├── utils/                    # crawler.js, fileUtils.js, mimeTypeValidator.js
│   ├── workers/                  # crawlWorker.js, crawlWorkerSupervisor.js, pageProcessor.js
│   ├── app.js                    # Express app
│   ├── server.js                 # Process entry point
│   └── tracing.js                # OTel SDK init
├── uploads/                      # Temporary upload directory (.gitkeep)
├── .eslintrc.json                # Legacy ESLint configuration
├── eslint.config.js              # ESLint flat configuration
├── babel.config.js               # Babel configuration
├── jest.config.js                # Jest test configuration
├── Dockerfile                    # Container image
├── package.json                  # Dependencies and scripts (main: src/server.js)
├── README.md                     # Component documentation
├── README_ingest&retract.md      # Document ingestion/retraction guide
├── README_labels.md              # Document labeling guide
├── README_labels_unused.md       # Unused label documentation
└── README_metadata.md            # Metadata documentation
```

### Entry Points

- **`src/server.js`**: Process entry point — validates required env vars, tunes HTTP server sockets, binds the HTTP listener and starts `crawlWorkerSupervisor`, and handles graceful shutdown
- **`src/app.js`**: Express application setup — loads `src/tracing.js` first, configures Helmet/CORS/compression/Swagger UI, mounts `/api/files` and `/api/labels`, exposes `/health`
- **`src/config/appConfig.js`**: Centralized environment configuration (ArangoDB, Dataprep, ClamAV, Keycloak, upload limits)

### Key Integration Points

- **API Gateway / Frontend:** Serves `/api/files/*` (`src/routes/fileRoutes.js`) and `/api/labels/*` (`src/routes/labelRoutes.js`)
- **Keycloak:** Token verification and role-based authorization (`src/middlewares/keycloak-auth-middleware.js` and `src/config/rolePolicy.js`)
- **ClamAV:** Stream virus scanning on uploaded files (`src/services/securityService.js`)
- **ArangoDB:** Persists document, label, and metadata records (`src/services/fileService.js`, `labelService.js`, `metadataService.js`)
- **OPEA Dataprep:** Triggers document ingestion and retraction (`src/controllers/fileController.js`)

---

## Part 4: Mobile (Flutter App)
**Purpose:** Mobile client for Android/iOS with offline-first architecture  
**Tech Stack:** Flutter 3.10+, Dart, flutter_appauth, flutter_secure_storage

### Directory Structure

```
mobile/genie_ai_mobile/
├── android/                      # Android native code
│   ├── app/                      # Android app configuration
│   └── gradle/                   # Gradle wrapper
├── ios/                          # iOS native code
│   ├── Runner/                   # iOS app configuration
│   └── Runner.xcodeproj/         # Xcode project
├── lib/                          # Dart application source
│   ├── components/               # Flutter widgets
│   │   ├── auth/                 # Authentication screens
│   │   │   └── oidc_login_screen.dart   # OIDC login screen
│   │   ├── chat/                 # Chat interface
│   │   │   ├── chatbot_component.dart   # Chat UI
│   │   │   ├── right_sidebar_component.dart # File details sidebar
│   │   │   ├── chat_response_feedback_dialog.dart # Feedback dialog
│   │   │   ├── right_sidebar_stub.dart   # Stub for web-only features
│   │   │   ├── web_file_utils.dart       # Web file utilities
│   │   │   └── stub_file_utils.dart      # Stub file utilities
│   │   ├── settings/             # Settings screens
│   │   │   ├── settings_component.dart  # Settings page
│   │   │   └── about_screen.dart        # About screen
│   │   ├── sidebar/              # Sidebar components
│   │   │   ├── sidebar_component.dart   # Main sidebar
│   │   │   ├── service_tree_panel.dart  # Service category tree
│   │   │   └── chat_folders_panel.dart  # Chat folders
│   │   ├── user/                 # User profile
│   │   │   └── user_profile_component.dart # User profile page
│   │   └── shared/               # Shared widgets
│   │       ├── nav_bar_component.dart    # Navigation bar
│   │       ├── language_selector.dart    # Language switcher
│   │       └── confirm_dialog.dart       # Confirmation dialog
│   ├── config/                   # Configuration
│   │   └── flavors/              # Flavor-specific configs
│   ├── design_system/            # Design System
│   │   ├── components/           # DS widgets
│   │   │   ├── ds_button.dart    # DS button
│   │   │   ├── ds_input.dart     # DS input field
│   │   │   ├── ds_card.dart      # DS card
│   │   │   ├── ds_modal.dart     # DS modal
│   │   │   ├── ds_spinner.dart   # DS spinner
│   │   │   └── ds_state_display.dart # DS state display (empty/error/loading)
│   │   ├── theme/                # Theme configuration
│   │   │   └── app_theme.dart    # App theme (light/dark)
│   │   └── tokens/               # Design tokens
│   │       ├── app_tokens.dart   # Global tokens
│   │       ├── color_utils.dart  # Color utilities
│   │       ├── spacing.dart      # Spacing tokens
│   │       └── radii.dart        # Border radius tokens
│   ├── i18n/                     # Internationalization
│   │   └── locales/              # Translation files
│   │       ├── en.dart           # English (source of truth)
│   │       ├── fr.dart           # French
│   │       ├── es.dart           # Spanish
│   │       ├── sw.dart           # Swahili
│   │       ├── ar.dart           # Arabic
│   │       ├── pt.dart           # Portuguese
│   │       ├── ru.dart           # Russian
│   │       ├── de.dart           # German
│   │       ├── zh.dart           # Chinese
│   │       ├── th.dart           # Thai
│   │       ├── bn.dart           # Bengali
│   │       └── id.dart           # Indonesian
│   ├── providers/                # State management (Provider pattern)
│   ├── services/                 # Business logic layer
│   │   ├── auth/                 # Authentication services
│   │   │   ├── auth_notifier.dart        # Auth state notifier
│   │   │   ├── auth_state.dart           # Auth state model
│   │   │   ├── auth_providers.dart       # Auth providers
│   │   │   ├── app_auth.dart             # flutter_appauth wrapper
│   │   │   ├── token_storage.dart        # Secure token storage
│   │   │   ├── auth_logger.dart          # Auth logging
│   │   │   ├── auth_interceptor.dart     # HTTP interceptor
│   │   │   ├── connectivity_checker.dart  # Network connectivity
│   │   │   ├── network_error_classifier.dart # Error classification
│   │   │   └── insecure_http_client.dart  # HTTP client (dev mode)
│   │   ├── keycloak/             # Keycloak integration
│   │   │   └── keycloak_service.dart      # Keycloak OIDC client
│   │   ├── genie_ai_config.dart   # GENIE.AI configuration
│   │   ├── user_service.dart      # User profile service
│   │   ├── notification_service.dart # Push notifications
│   │   ├── connectivity_service.dart  # Connectivity monitoring
│   │   ├── i18n_service.dart      # i18n service
│   │   ├── fallback_localizations.dart # Fallback localizations
│   │   └── sse_parser.dart        # Server-Sent Events parser
│   ├── src/                      # Generated/sample code
│   │   ├── localization/         # Localization delegates
│   │   ├── settings/             # Settings models
│   │   └── sample_feature/       # Sample feature
│   ├── utils/                    # Utility functions
│   ├── main.dart                 # Application entry point
│   └── app.dart                  # Root app widget
├── test/                         # Unit tests
│   ├── config/                   # Config tests
│   │   └── keycloak_config_test.dart
│   ├── services/                 # Service tests
│   │   ├── auth/                 # Auth service tests
│   │   ├── keycloak/             # Keycloak service tests
│   │   ├── api_service_test.dart
│   │   └── sse_parser_test.dart
│   └── ...
├── patrol_test/                  # Patrol E2E tests
│   └── helpers/                  # Test helpers
├── assets/                       # Static assets
│   ├── config/                   # Configuration files
│   │   └── quickhelp/            # Quick help content
│   ├── fonts/                    # Custom fonts
│   ├── icons/                    # App icons
│   └── images/                   # Images (2.0x for high DPI)
├── flutter_appauth/              # flutter_appauth fork (local copy)
├── analysis_options.yaml         # Dart linting configuration
├── pubspec.yaml                  # Dependencies and configuration
└── README.md                     # Component documentation
```

### Entry Points

- **`lib/main.dart`**: Application bootstrap, initializes services and providers
- **`lib/app.dart`**: Root app widget with Material/Themed widget tree

### Key Integration Points

- **Backend API:** Via `/api/*` routes through Kong gateway (configured in `lib/services/genie_ai_config.dart`)
- **Keycloak:** OIDC authentication flow using `flutter_appauth` (`lib/services/keycloak/keycloak_service.dart`)
- **i18n:** Translations synced with backend ArangoDB collections
- **Design System:** Custom DS components in `lib/design_system/` (mirrors frontend DS)

---

## Part 5: AI/ML (OPEA Microservices)
**Purpose:** OPEA (Open Platform for Enterprise AI) microservices for RAG pipeline  
**Tech Stack:** Python 3.10+, FastAPI, vLLM, TEI (Text Embeddings), ArangoDB driver

### Directory Structure

```
genie-ai-overlay/
├── .ruff_cache/                  # Ruff linting cache
├── build-patches/                # Docker build patches
├── core/                         # Shared OPEA modules
│   ├── constants.py              # Global constants
│   ├── genieai_api_protocol.py   # API protocol definitions
│   └── README.md                 # Core documentation
├── contracts/                    # Contract tests vs REAL vendored comps (in-image)
│   ├── _harness.py               # In-image comps guard, fake HTTP, telemetry extraction
│   ├── conftest.py               # Real-comps fixture (opposite of tests/ mocking)
│   └── test_contract_*.py        # Wire, ingest, label-filter, telemetry, e2e, NFR-P budgets
├── dataprep/                     # Document ingestion microservice (the surviving OPEA service)
│   ├── genieai_dataprep_arangodb.py # Dataprep ArangoDB backend
│   ├── genieai_dataprep_loader.py   # Document loader
│   ├── genieai_dataprep_microservice.py # Dataprep FastAPI app
│   ├── genieai_dataprep_utils.py    # Dataprep utilities
│   ├── keycloak_service_account.py   # Keycloak service account
│   ├── LABEL_SELECTOR_SYSTEM_PROMPT-EXAMPLES.txt # Label selector prompt examples
│   ├── Dockerfile-dataprep_genie-ai  # Container image
│   └── README.md                 # Dataprep documentation
├── tests/                        # Unit tests (comps MOCKED via conftest)
├── pyproject.toml                # Ruff configuration
└── README.md                     # OPEA overlay documentation
```

The chat service directories (`chatqna/`, `retriever/`, `reranker/`,
`embedding/`, `textgen/`) were DELETED with the legacy query family
(#3127 Phase 2 — the git history keeps them). The answering path lives in
`components/agent-service/` and `components/retrieval-service/`.

### Entry Points

- **`dataprep/genieai_dataprep_microservice.py`**: Document ingestion microservice

### Key Integration Points

- **Document Repository:** calls dataprep's `/v1/dataprep/*` endpoints
- **ArangoDB:** chunk + graph writes (Dataprep), vector search (retrieval-service)
- **vLLM:** LLM labeling/doc context (Dataprep), generation (agent-service)
- **TEI:** Embeddings and reranking (both tiers)
- **Agent service:** `components/agent-service/` — the answering path's governed runs

### RAG Pipeline Flow

```
User Query → Backend (components/gov-chat-backend/src/host/http/routers/query-routes.js) → agent-service (POST /v1/runs) → retrieval-service (Embedding → ArangoDB → Rerank) → vLLM → verdict → Response
```

---

## Part 6: API Gateway (Kong/Nginx)
**Purpose:** API gateway, reverse proxy, SSL termination, security  
**Tech Stack:** Kong Gateway, NGINX, ModSecurity

### Directory Structure

```
api-gateway-solution/
├── nginx/                        # NGINX reverse proxy
│   ├── conf/                     # NGINX configuration
│   │   └── default.conf          # Main NGINX config
│   ├── modsec/                   # ModSecurity configuration
│   ├── modsec-rules/             # ModSecurity rule sets
│   ├── Dockerfile                # Container image
│   └── entrypoint.sh             # Container startup script
├── new-config/                   # Kong configuration (deprecated/new)
│   ├── kong_config.json          # Kong service/route configuration
│   ├── manage-kong-config.sh     # Kong config management script
│   ├── restore-kong-config.sh    # Kong config restoration script
│   ├── kong-rate-limit.sh        # Rate limiting configuration
│   ├── kong_restore.log          # Kong config restoration log
│   ├── Dockerfile                # Kong config container image
│   └── .gitignore
├── certbot/                      # Certbot for Let's Encrypt (SSL)
└── README.md                     # API gateway documentation
```

### Entry Points

- **`nginx/conf/default.conf`**: NGINX reverse proxy configuration
- **`new-config/kong_config.json`**: Kong gateway configuration

### Key Integration Points

- **Frontend:** Serves static files (Vue SPA)
- **Backend:** Proxies `/api/*` routes to backend services
- **Mobile:** Proxies `/api/*` routes to backend services
- **OPEA:** Proxies `/v1/*` routes to OPEA microservices (internal)
- **Keycloak:** Proxies `/auth/*` routes to Keycloak
- **SSL:** Terminates SSL at NGINX, forwards HTTP internally

---

## Part 7: Agentic & Knowledge Services (`agent-service`, `okf-server`)

Active domain services under `components/` alongside the core BFF and document repository: the agentic answering stack (which replaced the legacy OPEA query services) and the governed Open Knowledge Format (OKF) knowledge layer.

### Agent Service (`components/agent-service/`)
**Purpose:** Internal-only governed agentic RAG runtime serving the `POST /v1/runs` SEAM SSE stream (consumed by the BFF)  
**Tech Stack:** Python 3.11+, FastAPI, uvicorn, OpenTelemetry, uv

```
components/agent-service/
├── agent/                        # Core agent kernel and runtimes
├── capabilities/                 # Search capability and leaf service adapters
│   └── adapters/                 # External connectors (arangodb, docrepo, env, http, mcp, okf, retrieval_service, vllm, web_search)
├── measurement/                  # Deployment probes, harnesses, and evaluation pipelines
├── packs/                        # Out-of-kernel capability packs (e.g., packs/pii/)
├── pipelines/                    # Pipeline orchestration modules
├── preparation/                  # Query/context preparation modules
├── tests/                        # Unit, architecture, and integration tests (pytest)
├── app.py                        # FastAPI app and admission slot pool
├── assembly.py                   # Lazy per-process dependency assembly
├── auth.py                       # Ingress Bearer token validation
├── pipeline_registry.py          # Registered pipeline definitions
├── repo_layout.py                # Repository layout helpers
├── skills_catalog.py             # Agent skills catalog
├── tool_catalog.py               # Agent tool catalog
├── tracing.py                    # OpenTelemetry tracing and PII redaction
├── CLAUDE.md                     # Layer map and import-boundary rules
├── Dockerfile                    # Container image
├── pyproject.toml                # Python dependencies and Ruff/pytest configuration
├── requirements*.txt             # Pinned requirement sets
└── uv.lock                       # Locked Python environment
```

**Entry Points & Integration:**
- **`app.py`** (port `8010`): serves `POST /v1/runs` (SEAM SSE stream) and `/ready`, validating forwarded Bearer tokens via `auth.py`
- **Architecture guide:** `components/agent-service/CLAUDE.md` (layer map and import-boundary gate `components/agent-service/tests/test_architecture.py`)
- **Downstream:** calls `components/retrieval-service/` (via `capabilities/adapters/retrieval_service/`, which owns TEI embedding/reranking and corpus reads), vLLM, ArangoDB, `components/document-repository/`, `components/okf-server/`, MCP, and optional SearXNG through injected adapters

### Retrieval Service (`components/retrieval-service/`)
**Purpose:** Internal-only search and reranking microservice (embed → ArangoDB vector/graph search → rerank) paired with `agent-service`  
**Tech Stack:** Python 3.11+, FastAPI, uvicorn, OpenTelemetry

- **Key paths:** `app.py` (port `7010`, `/v1/retrieve`, `/ready`), `assembly.py`, `tracing.py`, `retrieval_service/core/`, `retrieval_service/adapters/`, `tests/`
- **Integration:** called by `components/agent-service/`; queries ArangoDB and TEI embedding/reranker endpoints

### OKF Server (`components/okf-server/`)
**Purpose:** Governed Open Knowledge Format (OKF) serving, curation, import/conversion, PII gating, and evaluation-suite layer  
**Tech Stack:** Node.js, Express, ArangoDB driver, OpenTelemetry (`shared-lib/tracing`), Jest

```
components/okf-server/
├── src/
│   ├── CLAUDE.md                 # Layer rules and architecture guide
│   ├── domain/                   # Pure domain services (access, repository, ingest, frontmatter,
│   │                             #   graph-lifecycle, pii, ragas, topic-link, crawl-conversion, etc.)
│   ├── ports/                    # Capability contracts
│   ├── adapters/                 # Tool adapters (arangodb, crawl, doc-repo, frontmatter, pii, etc.)
│   └── host/                     # Composition root and driving adapters
│       ├── main.js               # Process entry point
│       ├── composition.js        # Dependency wiring across domain services and adapters
│       ├── config.js             # Environment configuration
│       ├── db/                   # ArangoDB connection/collection bootstrap
│       ├── http/                 # HTTP routers, controllers, and middleware
│       ├── jobs/                 # Detached Studio job registry (job-registry.js)
│       └── workers/              # Ingestion drain worker (ingestWorker.js)
├── services/                     # Cross-cutting services (e.g., authz-resolver-service.js)
├── scripts/                      # Utility scripts
├── __tests__/                    # Unit and contract tests (Jest)
├── eslint.config.js              # ESLint flat configuration
├── Dockerfile                    # Container image
└── package.json                  # Dependencies and scripts (main: src/host/main.js)
```

**Entry Points & Integration:**
- **`src/host/main.js`** (port `3002`): initializes `components/shared/lib/tracing.js` and `metrics.js` first, then mounts `/api/okf/*` and internal health/API routers
- **Architecture guide:** `components/okf-server/src/CLAUDE.md`
- **Frontend / Gateway:** serves `/api/okf/*` through Kong; consumed by the OKF Studio UI (`components/gov-chat-frontend/src/components/okf/`) and BFF
- **Downstream:** coordinates with Keycloak (`okf:*` scopes), ArangoDB, `components/document-repository/`, `components/pii-service/`, and Dataprep (`genie-ai-overlay/dataprep/`)

*(Other supporting directories under `components/` include `components/pii-service/`, `components/ragas-service/`, `components/mock-scheduler/`, and `components/shared/lib/`.)*

---

## Integration Points

### Cross-Part Communication Flow

```mermaid
flowchart TB
    subgraph Edge["Host-edge (api-gateway-solution/)"]
        Nginx["NGINX<br/>SSL termination, static files,<br/>reverse proxy, ModSecurity"]
    end

    subgraph Client["Client layer"]
        Browser["Browser<br/>SPA + JSON API"]
        Mobile["Mobile App<br/>genie_ai_mobile/ (native)"]
    end

    subgraph API["API & Gateway layer"]
        Kong["Kong<br/>(CORS, rate limit, OIDC plugin)"]
        BE["Backend API<br/>gov-chat-backend/<br/>Port: 3000"]
        DocRepo["Document Repository<br/>document-repository/<br/>Port: 3001<br/>/api/files/*"]
        OKF["OKF Server<br/>okf-server/<br/>Port: 3002<br/>/api/okf/*"]
        KC["Keycloak (OIDC)<br/>/auth/* routes<br/>PostgreSQL-backed"]
    end

    subgraph Agentic["Agentic layer (components/)"]
        Agent["Agent service<br/>agent-service/<br/>Port: 8010"]
        Ret["Retrieval service<br/>retrieval-service/<br/>Port: 7010"]
    end

    subgraph Data["Data layer"]
        Arango["ArangoDB<br/>users, conversations,<br/>messages, serviceCategories,<br/>vector search"]
        Postgres["PostgreSQL<br/>(Kong + Keycloak DBs)"]
        Redis["Redis<br/>(translation cache + provisioning invalidation)"]
    end

    subgraph AI["AI/ML layer (genie-ai-overlay/ & model serving)"]
        OPEA["Dataprep :5000<br/>vLLM / TEI"]
    end

    Browser -- "/, /api/*" --> Nginx
    Mobile -- "HTTPS 443" --> Nginx
    Nginx -- "/ → static SPA" --> Browser
    Nginx -- "/api/*, /auth/*" --> Kong
    Kong --> BE
    Kong --> DocRepo
    Kong --> OKF
    Kong --> KC
    BE --> Arango
    BE --> Redis
    BE --> Agent
    BE --> OKF
    Agent --> Ret
    Agent --> OPEA
    Agent --> Arango
    Ret --> Arango
    Ret --> OPEA
    OKF --> Arango
    OKF --> DocRepo
    OKF --> OPEA
    DocRepo --> Arango
    DocRepo --> OPEA
    DocRepo --> ClamAV["ClamAV (sidecar)<br/>antivirus scan"]
    KC --> Postgres
    OPEA --> Arango
```

### Authentication Flow

1. **Frontend/Mobile:** Redirects to Keycloak (`/auth/*` via NGINX)
2. **Keycloak:** OIDC authentication, issues JWT token
3. **Frontend/Mobile:** Stores token, sends via `Authorization: Bearer` header
4. **Backend:** Validates token via `components/shared/lib/keycloak-auth-service.js` (OIDC discovery + JWKS, `jose.jwtVerify`)
5. **The agent service:** validates the forwarded Bearer at its ingress (`components/agent-service/auth.py`)
6. **Session Management:** Backend stores session data in ArangoDB collections (`sessions`, `userSessions`, `sessionQueries`) via `components/gov-chat-backend/src/host/identity/session-service.js` — Redis is NOT used for sessions

### Data Flow

1. **User Query:** Frontend → Backend (`/api/queries/*`) → agent-service (`POST /v1/runs`)
2. **Document Upload:** Frontend → Backend (`/api/files/*`) → Document Repository → ClamAV → Dataprep
3. **Chat History:** Frontend → Backend (`/api/chat/*`) → ArangoDB
4. **Analytics:** Frontend → Backend (`/api/analytics/*`) → ArangoDB aggregation
5. **User Profile:** Frontend → Backend (`/api/me/*`) → ArangoDB (singleton)
6. **Service Categories:** Frontend → Backend (`/api/categories/*`) → ArangoDB vector search

---

## Configuration & Deployment

### Docker Compose Structure
**Purpose:** Single-file orchestration for all 7 parts (dual-mode: `docker compose up` and `docker stack deploy`)

#### Service Groups

1. **Layer 1: OPEA AI/ML Infrastructure** (`profile: [opea]` + the
   `gpu-models` model tier)
   - `dataprep-arango-service` - The surviving OPEA ingestion microservice
   - `vllm` - LLM inference service
   - `tei` - Text embeddings (TEI)
   - `tei_reranker` - Reranking (TEI)
   - `vllm-translation-guardrail` - Translation vLLM (GPU)

2. **Layer 2: GENIE.AI Services**
   - `frontend` - Vue 3 web app (`components/gov-chat-frontend/`)
   - `backend` - Node.js/Express API (`components/gov-chat-backend/`)
   - `document-repository` - Document repository (`components/document-repository/`)
   - `agent-service` - Governed agentic RAG runtime (`components/agent-service/`, always on)
   - `retrieval-service` - Search and reranking service (`components/retrieval-service/`, always on)
   - `agent-run-store-migrations` - One-shot ArangoDB run-store migration job (always on)
   - `mock-scheduler` - Mock scheduler companion (`components/mock-scheduler/`, always on)
   - `okf-server` - Open Knowledge Format governed serving layer (`components/okf-server/`, `profiles: [okf]`)
   - `pii-service` - PII scanning/redaction sidecar (`components/pii-service/`, `profiles: [okf, agent]`)
   - `ragas-service` - RAGAS evaluation service (`components/ragas-service/`, `profiles: [okf]`)
   - `searxng` - Optional web-search backend (`profiles: [agent]`)
   - `arango-vector-db` - ArangoDB database
   - `redis-cache` - Translation cache and provisioning invalidation (`components/gov-chat-backend/src/adapters/redis/cache-client.js`)

3. **Layer 3: API Gateway**
   - `kong` - Kong API Gateway
   - `nginx` - NGINX reverse proxy
   - `postgres` - PostgreSQL (Kong/Keycloak)
   - `keycloak` - Keycloak OIDC provider
   - `kong-config` - One-shot Kong configuration service

#### GPU Configuration

- **`env.t4`**: NVIDIA T4 (16GB VRAM) configuration
- **`env.rtx6000`**: RTX 6000 ADA (48GB VRAM) configuration

Usage:
```bash
docker compose --env-file .env --env-file env.t4 --profile opea up -d
```

### Ansible Deployment
**Purpose:** Automated Docker Swarm deployment with per-environment secrets

#### Structure

```
deploy/ansible/
├── files/                        # Static files (SSL certificates, configs)
├── group_vars/                   # Variables per group (environment)
│   ├── test.vault.example        # Encrypted vault template
│   └── test.vault                # Encrypted secrets (gitignored)
├── inventory/                    # Inventory files
│   └── test.ini.example          # Test environment inventory
├── templates/                    # Jinja2 templates
├── deploy.yml                    # Main deployment playbook
└── teardown.yml                  # Teardown playbook
```

#### Key Features

- **Node labels:** `gateway=true`, `gpu=true`, `genieai=true`
- **Secrets management:** Ansible Vault for sensitive data
- **SSL certificates:** Placed in `files/certificates/<env>/`
- **Tagged re-runs:** `--tags build,deploy`, `--tags deploy`

### Configuration Files

#### Environment Variables

- **`env`** (root, committed): Template with all variables
- **`.env`** (root, gitignored): Local overrides (passwords, API keys)

#### Service Configurations

- **`configs/keycloak/`**: Keycloak realm configurations, clients
- **`configs/postgres/`**: PostgreSQL initialization scripts

#### LLM Prompts

Two-tier priority system:
1. **ENV VAR** (highest): Override in `.env`
2. **DEFAULT** (lowest): Built-in in Python code

Prompt Variables:
- `AGENT_RUN_SYSTEM_PROMPT` - The governed run's system prompt
- `LABEL_SELECTOR_SYSTEM_PROMPT` - Document labeling

---

## Testing Structure

### Integration Tests
**Purpose:** End-to-end testing of RAG pipeline

#### Structure

```
tests/
├── rag-benchmarks/               # RAG benchmarking tests
│   └── eval/                     # Active benchmark suite
└── legacy/                       # Archived manual harnesses (nothing runs them)
    ├── rag_config_grid.py        # RAG parameter-grid sweep (2026-03; no successor)
    └── rag_config_grid_async.py  # Async variant of the same sweep
```

The 2026-03 files this listing used to name are gone: the stale
production forks (`testing_genieai_tei_reranker.py`,
`testing_genieai_api_protocol.py`) lived on as the real components under
`genie-ai-overlay/`, and the broken `run_hybrid_tests.sh` harness is
deleted (the sweep pair it drove is archived under `tests/legacy/`).

### E2E Tests
**Purpose:** Multi-phase E2E testing with Playwright

#### Structure

```
docs/e2e-tests/
├── README.md                     # E2E test execution guide
├── 00-clean-start.md             # Phase 0: Manual setup
├── 01-keycloak-idp.md            # Phase 1: Keycloak IDP
├── 02-user-creation.md           # Phase 2: User creation
├── 03-frontend-login.md          # Phase 3: Frontend login
├── ...                           # Phases 4-L
└── README.md                     # Execution order and prerequisites
```

### Unit Tests

#### Backend Tests

- `authController.test.js` - Authentication controller tests
- `keycloak-auth-middleware.test.js` - Keycloak middleware tests
- `keycloak-auth-service.test.js` - Keycloak service tests
- `keycloak-proxy-service.test.js` - Keycloak proxy tests
- `opea-continuity.test.js` - OPEA service continuity tests
- `session-service.test.js` - Session management tests
- `user-provisioning-service.test.js` - User provisioning tests

#### Mobile Tests

- `mobile/genie_ai_mobile/test/config/keycloak_config_test.dart` - Keycloak config tests
- `mobile/genie_ai_mobile/test/services/sse_parser_test.dart` - SSE parser tests
- `mobile/genie_ai_mobile/test/services/keycloak/keycloak_service_test.dart` - Keycloak service tests
- `mobile/genie_ai_mobile/test/services/auth/*_test.dart` - Auth service tests (token storage, auth notifier, etc.)

#### Frontend Tests

- `store/auth.test.js` - Vuex auth module tests

---

## Appendix: File Naming Conventions

### JavaScript/Vue 3

- **Components:** PascalCase (`NavBarComponent.vue`, `AnalyticsComponent.vue`)
- **Services:** camelCase (`keycloakAuthService.js`, `chatbotService.js`)
- **Routes:** kebab-case with `-routes.js` suffix (`auth-routes.js`, `query-routes.js`)
- **Controllers:** camelCase with `Controller.js` suffix (`adminController.js`)

### Python (OPEA)

- **Modules:** snake_case (`genieai_dataprep_arangodb.py`, `genieai_dataprep_microservice.py`)
- **Classes:** PascalCase
- **Functions:** snake_case (`get_retriever`, `validate_token`)

### Flutter/Dart

- **Files:** snake_case (`oidc_login_screen.dart`, `user_profile_component.dart`)
- **Classes:** PascalCase (`OidcLoginScreen`, `UserProfileComponent`)
- **Functions/Variables:** camelCase (`fetchUserData`, `isLoggedIn`)

---

## Appendix: Port Mapping

### Exposed Ports (host-accessible)

| Service | Port | Variable |
|---------|------|----------|
| Nginx (HTTP) | 80 | `NGINX_HTTP_PORT` |
| Nginx (HTTPS) | 443 | `NGINX_HTTPS_PORT` |
| ArangoDB | 8529 | `ARANGO_PORT` |

### Internal Ports (container-only)

| Service | Port |
|---------|------|
| Frontend | 8090 |
| Backend | 3000 |
| Document Repository | 3001 |
| Dataprep | 5000 |
| Redis | 6379 |
| ClamAV | 3310 |
| Keycloak | 8080 |
| Kong | 8000 |
| PostgreSQL | 5432 |
| vLLM | 8000 |
| TEI Embedding | 80 |
| TEI Reranker | 80 |
| Agent service | 8010 |
| Retrieval service | 7010 |
| OKF server | 3002 |
| Translation | 9031 |

---

**End of Source Tree Analysis**

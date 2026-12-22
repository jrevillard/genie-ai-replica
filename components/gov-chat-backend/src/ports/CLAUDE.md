# src/ports/ — the contracts

One file per capability the domain names, written from the CONSUMER's point of
view. The JSDoc typedef is the prose contract; the module exports exactly ONE
runtime value, `PORT_MEMBERS` (`Object.freeze([...])`), the member list every
connector must implement.

Consumers import it and pass it to the shape check:

```js
const { PORT_MEMBERS } = require('../../ports/<port>');
assertPort(connector, '<port>', PORT_MEMBERS);
```

An inline array literal, or a list kept in the consumer, is the drift the
architecture gate rejects: the port file is the single home of its members.

- **Import nothing concrete** (gate C2). No adapter, no library, no host.
- A port never mirrors the tool's API: `query`, `aggregate`, `rawRequest`,
  `get/post` are leak signals. Name the need (`probe`, `findUserSessions`,
  `fetchJson`).
- It grows one method per real need: no speculative surface.

## Existing ports

| Port                      | Capability                                                                                                             | Connector(s)                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `llm-chat`                | ask the assistant, get the answer                                                                                      | `adapters/opea`                             |
| `chat-history`            | a query becomes a conversation, plus the service's own persistence needs                                               | `adapters/arangodb/chat-history`            |
| `session-store`           | persist/read/remove sessions, their links and statistics                                                               | `adapters/arangodb/session-store`           |
| `file-store`              | store user uploads                                                                                                     | `adapters/local-fs`                         |
| `log-reader`              | read the log store                                                                                                     | `adapters/victorialogs`                     |
| `retrieval-config`        | ask OKF what may be retrieved                                                                                          | `adapters/okf`                              |
| `weather-provider`        | forecast for a point                                                                                                   | `adapters/open-meteo`                       |
| `http-client`             | probe the deployment's own URLs                                                                                        | `adapters/self-probe`                       |
| `conversation-store`      | read conversations, messages, query links, folders (detail, list, path of a conversation)                              | `adapters/arangodb/conversation-store`      |
| `catalog-store`           | translation rows of categories and services                                                                            | `adapters/arangodb/catalog-store`           |
| `collection-usage`        | document count and byte size per collection                                                                            | `adapters/arangodb/collection-usage`        |
| `scope-catalog`           | resolve EN category/service labels to ids                                                                              | `adapters/arangodb/scope-catalog`           |
| `cache-client`            | read/write the translation cache                                                                                       | `adapters/redis/cache-client`               |
| `user-directory`          | read and search the user directory (admin surface, one user's identity)                                                | `adapters/arangodb/user-directory`          |
| `active-users`            | count distinct active users over a period                                                                              | `adapters/arangodb/active-users`            |
| `translation`             | translate text through a backend                                                                                       | `adapters/vllm`, `adapters/cpu-translation` |
| `token-verifier`          | decide who a bearer token says the caller is (verify, trusted issuers, account status)                                 | `adapters/keycloak`                         |
| `analytics-store`         | analytics reads (aggregates, activity series, category satisfaction) and the monthly snapshot upsert                   | `adapters/arangodb/analytics-store`         |
| `user-profile-store`      | the profile reset that preserves a field set                                                                           | `adapters/arangodb/user-profile-store`      |
| `user-deletion-store`     | the deleted-state transitions of a user document (tombstone lookup, soft-delete reads, duplicate removal, soft delete) | `adapters/arangodb/user-deletion-store`     |
| `user-provisioning-store` | the JIT provisioning write path on a user document (legacy adoption, create-or-update from claims)                     | `adapters/arangodb/user-provisioning-store` |
| `query-store`             | the queries document CRUD and the admin query reads (search page, Inspector page)                                      | `adapters/arangodb/query-store`             |
| `query-discovery`         | saved, similar, popular and recommended query reads                                                                    | `adapters/arangodb/query-discovery`         |
| `query-edges`             | sticky routed-graph read, category edge upsert/removal around a query                                                  | `adapters/arangodb/query-edges`             |
| `database-maintenance`    | probe the database; stream a collection's documents for backup                                                         | `adapters/arangodb/database-maintenance`    |

## Adding a port

State the need, list who implements it, export its `PORT_MEMBERS`, and never
require an implementation here. The host injects the connector; the consumer
imports the port's member list, checks the connector's shape at construction,
and throws a `TypeError` naming the missing method.

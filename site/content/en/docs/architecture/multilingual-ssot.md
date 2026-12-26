---
title: "Multilingual Architecture: the English Single Source of Truth"
description: "Why every stage of the RAG pipeline operates in English, where translation actually happens (corpus preprocessing, query normalization, response rendering), and why the BM25 analyzer must stay English."
weight: 4
section: "architecture"
mode: explanation
audience: developer, deployer
persona: developer
last_reviewed: 2026-12-24
owner: "docs-stewards"
aliases:
  - /docs/architecture/translation-pipeline/
---

> **For contributors and deployers.** This page documents the verified
> multilingual design of the RAG pipeline, audited on the El Salvador
> deployment in September 2026
> ([issue #1027](https://gitlab.com/international-telecommunications-union/genie-ai/-/issues/1027)).
> Read it before proposing any change to the retrieval language
> configuration — the "obvious" fixes (switching the BM25 analyzer, adding a
> translator node) break retrieval in ways that are hard to diagnose.

## The invariant

Every stage of the pipeline operates in English:

| Stage | Language | Enforced by |
|-------|----------|-------------|
| Corpus (documents on disk) | English source text | Operator preprocessing + ingest language gate + crawler language filter |
| Chunks + embeddings (`*_SOURCE`) | English | The gate above; EN embedding model |
| Lexical index (`<GRAPH>_BM25_VIEW`) | English analyzer | `RETRIEVER_HYBRID_BM25_ANALYZER=text_en` |
| Query fed to the pipeline | English | ChatQnA translation of history + last message (non-English requests) |
| LLM generation + system prompt | English | EN answer produced in the EN embedding space |
| Response shown to the user | User's language | Translation at the rendering edge (chatqna or backend BFF) |

No translator node exists inside the RAG graph. The megaservice graph built
by `_build_rag_graph` in
[`genie-ai-overlay/chatqna/genieai_chatqna.py`](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/genie-ai-overlay/chatqna/genieai_chatqna.py)
is strictly `embedding → retriever → [rerank] → llm`.

```mermaid
flowchart TB
    subgraph corpus["Corpus side (ingest time)"]
        SRC["Non-English source PDF"] --> OFF["Offline preprocessing:<br/>document-translation tool"]
        OFF --> GATE["document-repository<br/>language gate (default: en)"]
        CRAWL["Crawled pages:<br/>non-required language<br/>silently skipped"] --> GATE
        GATE --> CHUNKS["English chunks →<br/>ArangoDB *_SOURCE + embeddings"]
    end
    subgraph query["Query side (chat time)"]
        Q["User query<br/>(any language)"] --> RESOLVE["ChatQnA language resolution<br/>(request → auto-detect → en)"]
        RESOLVE --> NORM["History + last message<br/>translated to English<br/>(non-English requests)"]
        NORM --> GRAPH["RAG graph:<br/>embedding → retriever → optional rerank → llm"]
    end
    subgraph response["Response side (rendering)"]
        ANSWER["English answer"] --> BACK["Translation at the edge:<br/>chatqna (non-stream) or<br/>backend BFF (stream or post-stream)"]
        BACK --> USER["Answer in the<br/>user's language"]
    end
    CHUNKS -.-> GRAPH
    GRAPH --> ANSWER
```

## Corpus side: English by construction

English corpus text is enforced for the standard text-bearing document types
(PDF, Word, Markdown, HTML, plain text). Three mechanisms provide it:

1. **Offline preprocessing.** The
   [`document-translation/`](https://gitlab.com/international-telecommunications-union/genie-ai/-/tree/main/document-translation)
   directory ships an operator-run utility (`genieai_pdf_translator.py`)
   that converts source PDFs to Markdown (Docling + OCR) and translates the
   Markdown to English, using the deployment's translation service
   (`vllm-translation-guardrail`) or a local Ollama model. **This tool is
   not part of the automated ingest path** — nothing in `docker-compose.yaml`,
   dataprep, or document-repository calls it. That answers the open question
   the audit left open: there is no ingest-time document translation
   microservice, and translating source documents is a deliberate,
   human-triggered step.
2. **The ingest language gate.** On upload,
   [`document-repository`](https://gitlab.com/international-telecommunications-union/genie-ai/-/tree/main/components/document-repository)
   extracts text from the file, detects the language (`langdetect.detectOne`)
   and **rejects the upload** when the detected language does not match
   `DOCUMENT_INGESTION_LANGUAGE` (default `en`) — including when nothing can
   be detected at all (very short or featureless text). The gate runs for the
   ingestable text types listed above. Two carve-outs: file types the
   upload allowlist does not accept (`.pptx`, AsciiDoc, …) are refused
   outright and never reach dataprep; and types that are accepted but not
   language-checked (e.g. `.xlsx`) land whatever language they contain. OKF
   bundle uploads bypass the check as well. The `files.language` field in
   ArangoDB stores the *detected content language* — an all-`en` listing is
   the expected result of the gate working, not evidence of an in-pipeline
   translator.
3. **The crawler's language filter.** Crawled pages whose detected language
   differs from the required language are **silently skipped** by the page
   processor (no rejection, no error — the page just never becomes a
   document).

Dataprep then chunks the English documents and optionally prepends
LLM-generated English document-context prefixes (Contextual Retrieval —
see [Contextual retrieval]({{< relref "/docs/rag-pipeline/contextual-retrieval" >}})),
so chunk text in `<GRAPH>_SOURCE` is English throughout.

## Query side: normalize to English, then retrieve

ChatQnA resolves the request language once per request:

1. **Explicit request language** — the frontend sends `context.language`
   from the UI locale.
2. **Auto-detection** — when absent, ChatQnA detects the language of the
   last user message (`langdetect`) and keeps it only if the shared language
   registry covers it.
3. **Fallback** — anything unresolved or unsupported defaults to `EN`.

The resolved language is never used for retrieval. When it is **not**
English, `_get_translated_history_string` translates the chat history
(budget-capped) and the last user message to **English** — the target is
hardcoded (`HISTORY_TRANSLATION_TARGET = "en"`), whatever language the
caller asked for — in **one translation call per request** for the whole
flattened history. Two boundary cases to know:

- Translation runs when the *effective* language is not English — which is
  not only when a non-English request arrives. If the request carries no
  language (API-direct callers; the web and mobile frontends always send
  one) or its language was refused, ChatQnA auto-detects the message
  language and normalizes the history from whatever it detected — even a
  code the translation registry does not cover for *answers* still drives
  the history translation. An English-UI user typing Spanish therefore does
  send Spanish text to the English embedding space: the UI locale, not the
  message content, decides the path.
- If the translation **fails**, the source text is used by design: an
  untranslated history is considered a better answer than a wrong one.

See also
[Generation → Multilingual chat history]({{< relref "/docs/rag-pipeline/generation" >}}#multilingual-chat-history).

## Retrieval side: why `text_en` is correct

The BM25 lexical leg (hybrid retrieval, on by default in docker-compose)
analyzes chunk text with
`RETRIEVER_HYBRID_BM25_ANALYZER` (default `text_en`), set on the ArangoSearch
view `<GRAPH>_BM25_VIEW` over `<GRAPH>_SOURCE.text`. The English analyzer is
correct **because the corpus is English by construction** — the gate and the
preprocessing above are what make it correct. Functional probes run during
the September 2026 audit on the El Salvador deployment (recorded in
[issue #1027](https://gitlab.com/international-telecommunications-union/genie-ai/-/issues/1027);
point-in-time observations, not a reproducible repo artifact) showed the
split: a Spanish query against the `text_en` view returned 5 corpus hits;
the same query against a `text_es` view returned 0. If the corpus or the
retrieval configuration changes, re-derive this against the live view
before trusting it.

Two operational facts make analyzer changes risky:

- **Changing the env var does not update an existing view — but it does
  change the query side.** dataprep creates the view at ingest only when it
  does not exist (it is the view's single creator; the retriever's
  `_check_bm25_view` only verifies availability), so an already-created view
  keeps the analyzer it was created with; the same env var, however, is also
  the analyzer the query is tokenized with at search time. Flipping it on an
  existing deployment therefore mismatches query analyzer against indexed
  field — the BM25 leg fails at runtime and retrieval silently degrades to
  dense-only. Analyzer and view must move together: delete the view, change
  the env var, and re-ingest the graph. Both services read the variable
  once at container start, so on Compose the dataprep and retriever
  containers must be recreated with the new value BEFORE the re-ingest —
  a re-ingest on a container still holding the old value recreates the
  view with the old analyzer, silently (Kubernetes rolls the pods on the
  chart value, so there the redeploy covers it). dataprep then recreates
  the view with the new analyzer at that ingest.
- **A non-English analyzer against the English corpus breaks the BM25 leg.**
  Stemming/stop-word rules for the wrong language do not match English
  morphology, and the lexical channel degrades to noise. This is the
  regression the audit flagged as likely: future contributors
  re-proposing "switch BM25 to `text_es`" for a Spanish deployment without
  noticing the corpus itself is English.

If a deployment genuinely serves a non-English corpus (i.e. the ingest gate
was deliberately reconfigured via `DOCUMENT_INGESTION_LANGUAGE`), the
analyzer may be changed **together with** the corpus language — both sides
must move, the services must be recreated with the new value, and the view
must be re-ingested back into existence. Absent that explicit, verified
decision: leave `text_en` alone.

## Translation model and services

On a GPU-backed deployment (the production shape: a `gpu-models` profile or
a remote GPU API), all translation calls share one vLLM endpoint and one
model:

- **`vllm-translation-guardrail`** (compose, `gpu-models` profile) — a vLLM
  server on the GPU node at port 9031 serving `VLLM_TRANSLATION_MODEL_ID`
  (default `google/gemma-3-4b-it`; alternatives in
  [Generation → Translation]({{< relref "/docs/rag-pipeline/generation" >}}#translation)).
- **ChatQnA** posts to it directly (compose wires
  `TRANSLATION_SERVICE_HOST_IP=vllm-translation-guardrail`):
  - chat-template models get `/v1/chat/completions`; a TranslateGemma model
    gets the completions API (`/v1/completions`) with a pre-formatted
    structured prompt — one read of the resolved model id decides both
    payload and response parse.
  - The upstream OPEA `translation` microservice (`opea/translation:1.3`)
    exists in the compose file but the default chatqna wiring bypasses it:
    its payload reformatting breaks TranslateGemma's structured chat
    template. ChatQnA falls back to the OPEA proxy only when
    `VLLM_TRANSLATION_ENDPOINT` is unset **and** `TRANSLATION_SERVICE_*`
    points at the microservice.
- **The backend BFF** (`components/gov-chat-backend/src/adapters/vllm/translation.js`) targets the same vLLM
  in-cluster, and `VLLM_TRANSLATION_ENDPOINT` on a remote-GPU deployment.
- **The supported-language registry** (`language-registry.json`) is a
  **single file**:
  `components/gov-chat-backend/src/domain/translation/language-maps/language-registry.json`.
  The chatqna tree reaches it through a git symlink
  (`genie-ai-overlay/chatqna/language-registry.json`) and the chatqna image
  copies that same file, so the two runtimes cannot list different
  languages. The backend's per-model language maps are derived from it. In
  each component, a language the registry does not list is refused — but the
  refusal shape differs: the **backend rejects the request with HTTP 400
  before any answer is generated**; **ChatQnA keeps the English answer**
  (`translation_status: "refused"`).

Remote-GPU deployments set `VLLM_TRANSLATION_ENDPOINT` on both chatqna and
the backend; both then reach the same model through one address.

Without a NAMED GPU API (`GPU_NODE_HOST` or an explicit translation
endpoint), the **backend BFF** follows the `auto` default: it probes the
in-cluster translation worker, and when that answers inside the readiness
window the resolved backend is the GPU one pointed at that worker — vLLM
involved. The in-process `Xenova/nllb-200-distilled-600M` is the outcome when
`TRANSLATION_BACKEND=cpu` (which is what the chart derives when no translation
endpoint is configured, and then no probe runs at all) or when the probe finds
no answer: a different model family. When a GPU API **is** configured
(`GPU_NODE_HOST` or a `VLLM_TRANSLATION_ENDPOINT` of its own), the backend
always uses it — `TRANSLATION_BACKEND` is not consulted, so `cpu` does not
downgrade a GPU deployment. ChatQnA has no CPU fallback: its translation
endpoint is whatever the `TRANSLATION_SERVICE_*` /
`VLLM_TRANSLATION_ENDPOINT` wiring points at. See
[Streaming translation → Configuration]({{< relref "/docs/rag-pipeline/streaming-translation" >}}#configuration)
for the backend selection matrix.

## Response side: translate at the edge

The LLM answers in English; translation back to the user's language happens
in one of two places, outside the RAG graph:

- **Non-streaming (agentic — the default answering path).** The backend
  translates the WHOLE answer after the run, through the agentic translation
  leg. The target language comes from the request, and a language the
  registry does not cover is refused UP FRONT: the request is answered
  `400 UNSUPPORTED_LANGUAGE` before any answer exists — the refusal is
  lane-independent: it happens before the lane is chosen. The answer's
  metadata carries `answer_translation_status` (the leg's V05 outcome)
  whenever the leg ran, and `translation_status` — `ok` when a translation
  was delivered, `failed` when one broke — only when a translation was
  actually attempted. The leg is GPU-only: with no GPU translation API
  configured it is skipped (`gpu_not_configured`, which reports
  `passthrough_english`), the metadata then carries no `translation_status`
  at all, and the answer stays in English.
- **Non-streaming (legacy chatqna lane).** `_finalize_llm_response`
  translates the final
  English answer to the resolved language, in fixed-size chunks (~2000
  chars); the translation model's window caps the *output* budget, and an
  over-long chunk fails the request with HTTP 422 rather than degrading.
  Its `translation_status` metadata distinguishes `ok` (translated),
  `refused` (the requested language was refused — English kept) and
  `failed` (translation error — English kept); the key is **absent** when
  nothing was translated, so a caller can always tell an English answer
  that was *not* translated from a translated one. Wire contract:
  [API contracts]({{< relref "/docs/reference/api-contracts" >}}).
- **Streaming (backend BFF).** With `STREAMING_TRANSLATION_ENABLED=1`, the
  backend buffers the English stream and translates complete units
  (sentence/paragraph boundaries) while the answer is being generated, with
  markdown structure preserved by an AST-based translator. The flag ships ON.
  On the agentic path the per-unit relay needs a GPU-backed translator:
  without one the units stay English and the finished answer is translated at
  the end by the GPU-only agentic leg — which skips with `gpu_not_configured`
  when no GPU translation API is configured — a `GPU_NODE_HOST` or an explicit translation endpoint (the in-cluster worker alone is compose’s pass-through default, not a configuration), leaving the answer in English.
  With the flag at `0` the per-unit relay is off and the finished answer is
  translated at the end of the stream: on the legacy path by the
  request-resolved translator (the CPU model only when the deployment
  resolves it to `cpu`), on the agentic path by that same GPU-only leg. When that
  translation ran, the answer travels in a single `translation` frame — the
  English-then-flip behaviour; when the leg was skipped, no frame is emitted
  and the delivered answer is the English text. Full behaviour, failure handling and
  troubleshooting:
  [Streaming translation]({{< relref "/docs/rag-pipeline/streaming-translation" >}}).

The frontend translates **no chat answer client-side**. The only chat-
adjacent content it sends for translation itself is the right-sidebar FAQ,
via the backend's `POST /api/translate/markdown` endpoint; the "Quick Help"
overlay and all other UI chrome (menus, settings, admin pages) are static
vue-i18n content — a separate translation layer, unrelated to the RAG
pipeline. For chat answers in a non-English UI, the backend translation
paths above are the only mechanism.

## Cross-lingual embeddings are not a design dependency

The embedding model (`EMBEDDING_MODEL_ID`, default `BAAI/bge-large-en-v1.5`)
is English-trained. It happens to carry some cross-lingual signal — audit
probes (point-in-time) measured top-1 cosine gaps below 0.005 between
raw-Spanish and English queries — but the pipeline does not rely on
it: non-English retrieval quality comes from the explicit query translation,
not from incidental embedding multilingualism.

## Related

- [Architecture Overview](/docs/architecture/architecture/) — the C4
  container view and the full RAG pipeline flow.
- [OPEA Microservices](/docs/architecture/opea-microservices/) — the
  overlay services and their contract surface.
- [Streaming translation]({{< relref "/docs/rag-pipeline/streaming-translation" >}}) —
  the response-side streaming translator in depth.
- [Generation → Translation]({{< relref "/docs/rag-pipeline/generation" >}}#translation) —
  translation models, cost notes, and the non-streaming path.
- [Generation → Multilingual chat history]({{< relref "/docs/rag-pipeline/generation" >}}#multilingual-chat-history) —
  the history-to-English normalization on the query side.
- [Retrieval]({{< relref "/docs/rag-pipeline/retrieval" >}}) — the hybrid
  dense + BM25 configuration surface, including `RETRIEVER_HYBRID_BM25_ANALYZER`.
- [Ingestion and chunking]({{< relref "/docs/rag-pipeline/ingestion" >}}) —
  what dataprep stores in `<GRAPH>_SOURCE`.

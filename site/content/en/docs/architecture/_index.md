---
title: "Architecture"
description: "System-wide architecture: C4 container view, authentication flows, the service-to-service auth matrix, and the ingestion tier's contract surface."
weight: 60
section: "architecture"
---

## Documents in this section

1. [Architecture Overview](/docs/architecture/architecture/) — C4 context/container
   view, RAG pipeline flow, gateway/auth flows, observability, and API structure.
2. [The OPEA ingestion tier](/docs/architecture/opea-microservices/) — Architecture of the
   surviving OPEA surface: the dataprep ingestion service and the model tier,
   and where the answering path lives now (the agentic architecture).
3. [Trust Boundaries & Security Architecture](/docs/architecture/trust-boundaries/) —
   Authentication, JWT validation, JWKS caching, gateway header chain, and the
   security threat model.
4. [Multilingual Architecture: the English Single Source of Truth](/docs/architecture/multilingual-ssot/) —
   Why every pipeline stage operates in English, where translation happens
   (corpus preprocessing, query normalization, response rendering), and why
   the BM25 analyzer must stay English.

## Related

- For metrics, logs, traces, dashboards, and alerting, see the dedicated
  [Observability]({{< relref "/docs/observe" >}}) section.
- For the RAG pipeline, see [RAG Pipeline]({{< relref "/docs/rag-pipeline" >}}).
- For HTTP request/response shapes, see
  [API Contracts](/docs/reference/api-contracts/).

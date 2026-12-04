## The defect

The grounding judge never certifies anything on the shipped model: every
substantive run ends in `judge.outcome = "error"`, so the verdict frame
carries `grounding_status: "unverified"` and `is_grounded: false` — the
answer is delivered, but nothing is ever certified as grounded.

`parse_judge_verdict` (`components/agent-service/agent/verification.py`)
accepts ONLY a bare JSON object of exactly one key:

    {"verdict": "grounded"}   |   {"verdict": "ungrounded"}

Anything else — prose, fenced JSON, extra keys — is `None`, which the
judge records as `JUDGE_OUTCOME_ERROR` ("a judge error, and an error is
`unverified` — never parse-guessed into `grounded`"). The strictness is
deliberate and correct.

The PROMPT is what fails. `judge_messages` asks for "ONLY a JSON object …
No other keys, no prose", and the shipped model
(`ibm-granite/granite-4.1-8b`) answers a substantive answer with its
reasoning FIRST and the JSON LAST:

    Every factual assertion in the assistant's answer is supported by the provided passages:

    1. **Embedding step**: Supported by passage [1] …
    …

    All assertions are consistent with and derived from the cited passages.

    {"verdict": "grounded"}

`json.loads` on that body raises → `None` → judge error. The model's
ANSWER is right; only its SHAPE is wrong, and the strict parser (rightly)
refuses to guess.

## Live evidence (acceptance venue, 2026-12-04, chart 0.2.199, prd 3f47d8d8)

Three consecutive agentic turns, all identical:

    "judge":{"ran":true,"outcome":"error","verdict":null}
    "grounding_status":"unverified","is_grounded":false

A short, trivial answer happens to yield bare JSON (the model has nothing
to reason about); a real answer never does. So the verdict is dead exactly
when it matters.

## The fix (verified against the live endpoint)

The vLLM endpoint serves guided JSON (`response_format`), the mechanism
this repo already REQUIRES for the dataprep label-selector model
(`VLLM_LLM_MODEL_ID` "Must support OpenAI-compatible
`response_format={"type":"json_object"}`"). One request field, on the
judge call only:

    payload["response_format"] = {"type": "json_object"}

replayed against the venue's model, with the agent's own
`judge_messages` prompt:

    with response_format -> PARSED: ungrounded | RAW: '{"verdict": "ungrounded"}'
    plain                -> PARSED: None     | RAW: '{"verdict": "ungrounded"}\n\nExplanation:\n- The cited passages do not mention…'

The judge then produces a verdict instead of an error, and the strict
parser still refuses anything that is not exactly the one-key object —
the "never parse-guessed into grounded" property is preserved.

## Where

- `components/agent-service/agent/verification.py` — `judge()` calls
  `self.model_client.complete(messages, (), max_output_tokens=bound)`.
- `components/agent-service/capabilities/adapters/vllm.py` — `complete()`
  builds the payload (`chat_payload`); `max_output_tokens` already rides
  the request, so the JSON-mode flag can ride the same way (an explicit
  per-call option, NOT a global default: the run's own tool-calling
  turns must keep their current shape).

## Acceptance

1. A judge turn against a model that narrates before answering yields
   `outcome: "completed"` with a verdict, not `outcome: "error"`.
2. A judge turn whose answer is genuinely unsupported yields
   `{"verdict": "ungrounded"}` — the strictness is unchanged.
3. The run's other model calls are unaffected (the flag is per-call).
4. A model that does NOT support guided JSON must degrade the way the
   other legs degrade (a typed transient failure), never a silent
   `grounded`.

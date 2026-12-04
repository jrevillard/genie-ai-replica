#!/usr/bin/env bash
# Rotate the acceptance campaign to another harness.
#
#   rotate_pass.sh <variant>      # base | pydantic-ai | deep-agents
#
# Swaps the agent-server Deployment's image tag + AGENT_RUNTIME_ID directly
# and waits for the rollout. This is the DEPLOYMENT-LEVEL rotation: while the
# campaign's HelmRelease is suspended (its source chart renders extraArgs
# twice once the values carry the knob — the defect chart 0.2.200 fixes),
# a values patch through the HR fails the post-render and writes nothing,
# while the deployment mutation holds — the failing controller never writes
# deployments. When the HR reconciles on the fixed chart, the overlay owns
# the image tags again and this rotation goes back through the HR.
#
# The CORPUS is deliberately NOT re-seeded between passes: the labels are
# minted by the dataprep, not by the agent, so the corpus is a controlled
# constant — the differences between the harnesses are attributable to the
# harness.
set -euo pipefail

VARIANT="${1:?usage: rotate_pass.sh <base|pydantic-ai|deep-agents>}"
DEPLOY="${DEPLOY_NAME:-genieai-genieai-umbrella-agentservice}"
REGISTRY="${AGENT_IMAGE_REGISTRY:-registry.opensource.unicc.org/un/itu/genie-ai}"
REPO="${AGENT_IMAGE_REPOSITORY:-genie-ai-agent-server}"
SHA="${AGENT_IMAGE_SHA:-3f47d8d8}"

case "$VARIANT" in
  base)        TAG="feat-agentic-foundations-prd-${SHA}";          RUNTIME="" ;;
  pydantic-ai) TAG="feat-agentic-foundations-prd-pydantic-ai-${SHA}"; RUNTIME="pydantic-ai" ;;
  deep-agents) TAG="feat-agentic-foundations-prd-deep-agents-${SHA}"; RUNTIME="deep-agents" ;;
  *) echo "unknown variant: $VARIANT" >&2; exit 2 ;;
esac
IMAGE="$REGISTRY/$REPO:$TAG"

echo "== rotating to $VARIANT (tag=$TAG runtime=${RUNTIME:-<unset>})"
kubectl -n genieai set image "deploy/$DEPLOY" "agentservice=$IMAGE"
if [ -n "$RUNTIME" ]; then
  kubectl -n genieai set env "deploy/$DEPLOY" "AGENT_RUNTIME_ID=$RUNTIME"
else
  kubectl -n genieai set env "deploy/$DEPLOY" "AGENT_RUNTIME_ID-"
fi
kubectl -n genieai rollout status "deploy/$DEPLOY" --timeout=300s
POD=$(kubectl -n genieai get pod -l app.kubernetes.io/component=agent-service -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -n "$POD" ]; then
  kubectl -n genieai exec "$POD" -- printenv AGENT_RUNTIME_ID || true
fi
echo "== rotated to $VARIANT"

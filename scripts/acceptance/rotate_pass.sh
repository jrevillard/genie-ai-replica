#!/usr/bin/env bash
# Rotate the acceptance campaign to another harness.
#
#   rotate_pass.sh <variant>      # base | pydantic-ai | deep-agents
#
#   env: AGENT_IMAGE_SHA (REQUIRED — the branch-tip short sha the campaign
#   images were built from; a stale default would silently rotate to an old
#   build), AGENT_IMAGE_REGISTRY / AGENT_IMAGE_REPOSITORY / VENUE_NAMESPACE /
#   DEPLOY_NAME (defaults carry this venue's identity).
#
# Rotation is DEPLOYMENT-LEVEL (`set image` + `set env`): it holds because a
# HelmRelease whose reconcile is failing never writes deployments. The guard
# below refuses when the HR is NOT suspended — a reconciling HR owns the
# image tags, and a deployment-level rotation would be reverted on its next
# reconcile while this script exited 0. When the HR resumes on a fixed
# chart, retire this script's mechanism and rotate through the HR.
set -euo pipefail

VARIANT="${1:?usage: rotate_pass.sh <base|pydantic-ai|deep-agents>}"
NS="${VENUE_NAMESPACE:-genieai}"
DEPLOY="${DEPLOY_NAME:-genieai-genieai-umbrella-agentservice}"
HR_NS="${HR_NAMESPACE:-flux-system}"
HR_NAME="${HR_NAME:-genieai}"
REGISTRY="${AGENT_IMAGE_REGISTRY:-registry.opensource.unicc.org/un/itu/genie-ai}"
REPO="${AGENT_IMAGE_REPOSITORY:-genie-ai-agent-server}"
SHA="${AGENT_IMAGE_SHA:?set AGENT_IMAGE_SHA to the branch-tip short sha the campaign images were built from}"

HR_SUSPENDED=$(kubectl -n "$HR_NS" get helmrelease "$HR_NAME" -o jsonpath='{.spec.suspend}' 2>/dev/null || echo Missing)
if [ "$HR_SUSPENDED" != "true" ]; then
  echo "refusing: helmrelease $HR_NS/$HR_NAME is not suspended (spec.suspend=$HR_SUSPENDED) —" >&2
  echo "the HR owns the image tags and would revert this rotation on its next reconcile." >&2
  echo "Suspend it for the campaign, or rotate through the HR instead." >&2
  exit 2
fi

# Every variant names the runtime its image serves: the row is REQUIRED
# (the service resolves the runtime at startup and refuses the deployment
# that names none), so the base variant names the base image's runtime
# instead of leaving the row unset.
case "$VARIANT" in
  base)        TAG="feat-agentic-foundations-prd-${SHA}";          RUNTIME="custom-minimal-loop" ;;
  pydantic-ai) TAG="feat-agentic-foundations-prd-pydantic-ai-${SHA}"; RUNTIME="pydantic-ai" ;;
  deep-agents) TAG="feat-agentic-foundations-prd-deep-agents-${SHA}"; RUNTIME="deep-agents" ;;
  *) echo "unknown variant: $VARIANT" >&2; exit 2 ;;
esac
IMAGE="$REGISTRY/$REPO:$TAG"

echo "== rotating to $VARIANT (tag=$TAG runtime=$RUNTIME)"
kubectl -n "$NS" set image "deploy/$DEPLOY" "agentservice=$IMAGE"
kubectl -n "$NS" set env "deploy/$DEPLOY" "AGENT_RUNTIME_ID=$RUNTIME"
kubectl -n "$NS" rollout status "deploy/$DEPLOY" --timeout=300s
POD=$(kubectl -n "$NS" get pod -l app.kubernetes.io/component=agent-service -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -n "$POD" ]; then
  kubectl -n "$NS" exec "$POD" -- printenv AGENT_RUNTIME_ID || true
fi
echo "== rotated to $VARIANT"

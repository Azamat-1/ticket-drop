#!/usr/bin/env bash
# Run only against this script's single-use local kind cluster.
set -euo pipefail
cd "$(dirname "$0")/.."
for tool in docker terraform kind kubectl ansible-playbook jq curl openssl shasum; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 2; }
done
docker info >/dev/null
umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/ticketdrop.XXXXXXXX")
export KUBECONFIG="$work/cluster.kubeconfig" TD_RUN_DIR="$work"
TF_VAR_cluster_name="ticketdrop-$(openssl rand -hex 4)"
export TF_VAR_cluster_name
export TF_IN_AUTOMATION=1 ANSIBLE_NOCOLOR=1
tf() { terraform -chdir="$work" "$@"; }
cleanup() {
  result=$?
  trap - EXIT
  if [ -f "$work/terraform.tfstate" ]; then
    if ! tf destroy -auto-approve -input=false -no-color; then
      echo "Terraform destroy failed. State kept in $work for inspection." >&2
      exit 1
    fi
  fi
  rm -rf -- "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
date -u '+UTC %FT%TZ'
kind version
kubectl version --client
terraform version | sed -n '1,2p'
ansible-playbook --version | sed -n '1p'

# The two local builds use the same sources and differ in embedded metadata.
for v in v1.0.0 v1.1.0; do
  docker build --target api --build-arg "VERSION=$v" -t "ticketdrop-k8s:$v" .
done
pg=postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67
adapter=registry.k8s.io/metrics-server/metrics-server:v0.9.1@sha256:9b0ba1926e1d3089673f45461c3c1416109dea33b3ba3434048defd380df329b
for img in "$pg" "$adapter"; do
  docker image inspect "$img" >/dev/null 2>&1 || docker pull "$img"
done
docker tag "$pg" ticketdrop-postgres:17-alpine
docker tag "$adapter" ticketdrop-metrics:v0.9.1

cp infra/main.tf "$work/"
tf init -no-color -input=false
tf validate -no-color
tf apply -auto-approve -no-color -input=false
tf plan -no-color -detailed-exitcode -input=false
kubectl get nodes

platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' ticketdrop-k8s:v1.0.0)
docker image save --platform "$platform" -o "$work/images.tar" ticketdrop-k8s:v1.0.0 ticketdrop-k8s:v1.1.0 ticketdrop-postgres:17-alpine ticketdrop-metrics:v0.9.1
kind load image-archive "$work/images.tar" --name "$TF_VAR_cluster_name"

curl -fsSL --retry 2 --max-time 45 -o "$work/components.yml" https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.9.1/components.yaml
echo "3c7f57cdbee0f57fb0259a150e8f6d6cb4f29d72d1aa5dce8803151dd6d4c2a1  $work/components.yml" | shasum -a 256 -c -
# kind kubelets use self-signed certificates in this disposable cluster.
awk '{sub("registry.k8s.io/metrics-server/metrics-server:v0.9.1", "ticketdrop-metrics:v0.9.1"); print} /- --cert-dir=/{print "        - --kubelet-insecure-tls"}' "$work/components.yml" >"$work/metrics.yml"
password=$(openssl rand -hex 24)
{
  printf 'POSTGRES_PASSWORD=%s\n' "$password"
  printf 'DATABASE_URL=postgres://ticketdrop:%s@postgres:5432/ticketdrop?sslmode=disable\n' "$password"
} >"$work/db.env"
unset password
ansible-playbook -i localhost, infra/site.yml | tee "$work/first"
ansible-playbook -i localhost, infra/site.yml | tee "$work/second"
grep -Eq 'changed=0[[:space:]]' "$work/second"

lab() { kubectl -n ticketdrop "$@"; }
# A local control plane may briefly lose CPU. Only retry read operations.
observe() {
  local attempt
  for attempt in 1 2 3; do
    if lab --request-timeout=8s "$@"; then return 0; fi
    sleep 2
  done
  return 1
}
check_release() {
  local proxy i report
  proxy=/api/v1/namespaces/ticketdrop/services/http:api:http/proxy
  lab rollout status deployment/api --timeout=90s
  for i in {1..15}; do
    report=$(kubectl get --raw "$proxy/health" 2>/dev/null || true)
    if jq -e --arg v "$1" '(.status=="ok") and (.version==$v)' <<<"$report" >/dev/null && [ -n "$report" ]; then
      echo "GET /health $report"
      kubectl get --raw "$proxy/ready" | jq -e '.status == "ok"' >/dev/null
      kubectl get --raw "$proxy/api/events/neon/seats" | jq -e 'select(.event_id=="neon" and (.seats|length)==96) | "GET /api/events/neon/seats = 96 seats"' -r
      return 0
    fi
    sleep 1
  done
  echo "Unexpected API version. Expected $1, received $report" >&2
  return 1
}
check_release v1.0.0
lab set image deployment/api api=ticketdrop-k8s:v1.1.0
check_release v1.1.0
lab rollout undo deployment/api
check_release v1.0.0
lab rollout history deployment/api
# rollout undo restores the pod template. Also check for any declarative drift.
lab diff -f infra/k8s/api.yml
lab wait --for=condition=ScalingActive hpa/api --timeout=110s
observe get hpa api
lab create -f infra/k8s/load.yml
scaled=0
for attempt in {1..25}; do
  sleep 5
  date -u +%FT%TZ
  observe get hpa api --no-headers
  ready=$(observe get deploy api -o jsonpath='{.status.readyReplicas}')
  if [ "${ready:-0}" -gt 1 ] && [ "$scaled" -eq 0 ]; then
    observe top pods
    scaled=1
  fi
  if [ "$(observe get job readers -o jsonpath='{.status.succeeded}')" = "2" ]; then break; fi
done
lab wait --for=condition=Complete job/readers --timeout=20s
observe logs -l job-name=readers --prefix=true --tail=-1
test "$scaled" -eq 1
lab wait --for=jsonpath='{.spec.replicas}'=1 deployment/api --timeout=150s
lab wait --for=jsonpath='{.status.readyReplicas}'=1 deployment/api --timeout=40s
observe get hpa api
observe get events --field-selector reason=SuccessfulRescale
echo "PASS: metrics-server reported CPU, HPA added a ready pod and returned to one replica."

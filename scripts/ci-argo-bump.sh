#!/usr/bin/env bash
# CI only (build.yaml job update-argo, pushes to master): points 2143-Labs/argo at the images
# this run built and pushes that commit to argo main; Argo CD then rolls the home web pod and
# the Temporal worker. argo lives on Forgejo; its GitHub copy is a mirror that Argo CD does not
# read and that overwrites anything pushed to it.
# The deploy key (write, title john2143-com-ci-argo) is OpenBao
# john2143-com/default/john2143-com-ci-argo, field ssh_private_key_b64 (base64 -w0: one masked
# line), read with role john2143-com-ci-argo (argo scripts/bao-forgejo-ci.sh). The host key is
# pinned in scripts/forgejo-known_hosts.
# Usage: scripts/ci-argo-bump.sh <image tag>
#        scripts/ci-argo-bump.sh --dry-run <image tag> <argo checkout>   (rewrite and print the diff)
set -euo pipefail
umask 077
dry=
if [ "${1:-}" = --dry-run ]; then
  dry=1
  shift
fi
tag=${1:?image tag}
[[ $tag =~ ^[0-9]+$ ]] || { echo "image tag must be a run number, got '$tag'" >&2; exit 1; }
if [ -n "$dry" ]; then
  argo=$2
else
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  scripts/ci-openbao-read.sh john2143-com-ci-argo john2143-com/default/john2143-com-ci-argo "$dir/bao.json"
  jq -r .ssh_private_key_b64 "$dir/bao.json" | base64 -d > "$dir/id"
  export GIT_SSH_COMMAND="ssh -i \"$dir/id\" -o IdentitiesOnly=yes -o UserKnownHostsFile=\"$PWD/scripts/forgejo-known_hosts\" -o HostKeyAlias=git.2143.me -o StrictHostKeyChecking=yes"
  argo=$dir/argo
  git clone -q ssh://git@git.2143.me/2143-Labs/argo.git "$argo"
fi
cd "$argo"

# Each pattern must match exactly one line; anything else means the manifest changed shape.
bump() { # <file> <regex before the tag> <regex after the tag>
  local line="^(.*$2)[0-9]+($3)$"
  [ "$(grep -cE "$line" "$1")" = 1 ] || { echo "expected exactly one line matching $line in $1" >&2; exit 1; }
  sed -i -E "s|$line|\1$tag\2|" "$1"
}
bump workloads/imageserver/deployment.yaml 'ghcr\.io/john2143/john2143\.com:' ''
bump workloads/john2143-worker/workerdeployment.yaml 'ghcr\.io/john2143/john2143\.com-worker:' ''
bump workloads/john2143-worker/workerdeployment.yaml 'unsafeCustomBuildID: "' '".*'

if [ -n "$dry" ]; then git diff; exit 0; fi
if git diff --quiet; then echo "argo already at $tag"; exit 0; fi
git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"
git commit -qam "bump john2143.com images to $tag" -m "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/commit/${GITHUB_SHA}"
for _ in 1 2 3; do
  git push -q origin HEAD:main && { echo "argo: john2143.com -> $tag ($(git rev-parse --short HEAD))"; exit 0; }
  git pull -q --rebase origin main
done
echo "push to argo failed after 3 attempts" >&2
exit 1

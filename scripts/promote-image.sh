#!/usr/bin/env bash
# Only promote the immutable ARM64 digest verified by the build job.
set -euo pipefail

: "${GITHUB_REPOSITORY:?}" "${GITHUB_REF_NAME:?}" "${GITHUB_SHA:?}" "${DEFAULT_BRANCH:?}"
: "${IMAGE_DIGEST:?}" "${BRANCH_TAG:?}"
image="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
# Bash 3.2 does not apply errexit to a standalone [[ ... ]] condition.
[[ "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
[[ "$BRANCH_TAG" == "$image:branch-"* && "$BRANCH_TAG" != *$'\n'* ]] || exit 1
tags=("$BRANCH_TAG")
if [[ "$GITHUB_REF_NAME" == "$DEFAULT_BRANCH" ]]; then
  tags+=("$image:latest" "$image:arm64")
fi
args=()
for tag in "${tags[@]}"; do
  args+=(--tag "$tag")
done

head_sha="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/$GITHUB_REF_NAME" --jq .object.sha)"
if [[ "$head_sha" != "$GITHUB_SHA" ]]; then
  echo "Skipping superseded commit $GITHUB_SHA (current branch head $head_sha)"
  exit 0
fi
docker buildx imagetools create --prefer-index=false "${args[@]}" "$image@$IMAGE_DIGEST"
for tag in "${tags[@]}"; do
  actual="$(docker buildx imagetools inspect "$tag" | awk '$1=="Digest:" && !seen++ {print $2}')"
  if [[ "$actual" != "$IMAGE_DIGEST" ]]; then
    echo "Unexpected digest for $tag ($actual)" >&2
    exit 1
  fi
  echo "$tag -> $actual"
done

#!/usr/bin/env bash
# Preserve existing ARM64 tags. Only the default branch also publishes the
# verified multi-platform index, by digest, under a separate stable tag.
set -euo pipefail

: "${GITHUB_REPOSITORY:?}" "${GITHUB_REF_NAME:?}" "${GITHUB_SHA:?}" "${DEFAULT_BRANCH:?}"
: "${IMAGE_DIGEST:?}" "${BRANCH_TAG:?}"
image="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
# Bash 3.2 does not apply errexit to a standalone [[ ... ]] condition.
[[ "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
[[ "$BRANCH_TAG" == "$image:branch-"* && "$BRANCH_TAG" != *$'\n'* ]] || exit 1
tags=("$BRANCH_TAG")
if [[ "$GITHUB_REF_NAME" == "$DEFAULT_BRANCH" ]]; then
  [[ "${STABLE_DIGEST:-}" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
  tags+=("$image:latest" "$image:arm64")
fi

promote_verified_digest() {
  local digest="$1" tag actual
  shift
  local args=()
  for tag in "$@"; do
    args+=(--tag "$tag")
  done
  docker buildx imagetools create --prefer-index=false "${args[@]}" "$image@$digest"
  for tag in "$@"; do
    actual="$(docker buildx imagetools inspect "$tag" | awk '$1=="Digest:" && !seen++ {print $2}')"
    if [[ "$actual" != "$digest" ]]; then
      echo "Unexpected digest for $tag ($actual)" >&2
      exit 1
    fi
    echo "$tag -> $actual"
  done
}

head_sha="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/$GITHUB_REF_NAME" --jq .object.sha)"
if [[ "$head_sha" != "$GITHUB_SHA" ]]; then
  echo "Skipping superseded commit $GITHUB_SHA (current branch head $head_sha)"
  exit 0
fi
promote_verified_digest "$IMAGE_DIGEST" "${tags[@]}"
if [[ "$GITHUB_REF_NAME" == "$DEFAULT_BRANCH" ]]; then
  promote_verified_digest "$STABLE_DIGEST" "$image:stable"
fi

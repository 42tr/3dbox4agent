#!/usr/bin/env bash
# Run only after both native container tests and all release checks pass.
# Use the tested AMD64 artifact directly. No second build or emulation.
set -euo pipefail
: "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}" "${GITHUB_OUTPUT:?}" "${IMAGE_DIGEST:?}"
[[ "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
image="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
candidate="$image:sha-$GITHUB_SHA"
cd "${1:?expected the standalone artifact directory}"
archive=3dbox4agent-standalone-linux-amd64.tar.gz
sha256sum -c "$archive.sha256"
docker load -i "$archive"
[[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' 3dbox4agent:latest)" == linux/amd64 ]] || exit 1
docker tag 3dbox4agent:latest "$candidate-amd64"
docker push "$candidate-amd64"

# BuildKit may wrap a single platform in an OCI index with attestations.
# Compare its runnable child digest, not the digest of that wrapper.
platform_digest() {
  jq -er --arg arch "$1" --arg digest "$2" '
    if .manifests then
      [.manifests[] | select(.platform.os == "linux" and .platform.architecture == $arch) | .digest]
      | if length == 1 then .[0] else error("missing or ambiguous platform") end
    elif .config.digest then $digest else error("invalid manifest") end
    | select(test("^sha256:[0-9a-f]{64}$"))
  ' "$3"
}

docker buildx imagetools inspect --raw "$image@$IMAGE_DIGEST" > arm.json
docker buildx imagetools inspect --raw "$candidate-amd64" > amd.json
amd_digest="sha256:$(sha256sum amd.json | awk '{print $1}')"
arm_child="$(platform_digest arm64 "$IMAGE_DIGEST" arm.json)"
amd_child="$(platform_digest amd64 "$amd_digest" amd.json)"
docker buildx imagetools create --tag "$candidate-multi" "$image@$IMAGE_DIGEST" "$image@$amd_digest"
docker buildx imagetools inspect --raw "$candidate-multi" > index.json
[[ "$(platform_digest arm64 '' index.json)" == "$arm_child" ]] || exit 1
[[ "$(platform_digest amd64 '' index.json)" == "$amd_child" ]] || exit 1
echo "digest=sha256:$(sha256sum index.json | awk '{print $1}')" >> "$GITHUB_OUTPUT"

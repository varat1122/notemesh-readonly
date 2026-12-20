#!/usr/bin/env bash
set -Eeuo pipefail
# The only mutations outside ephemeral Docker build layers are runner-owned
# scratch files, a uniquely named synthetic volume, and its test containers.
# No cache action, artifact upload, registry push, host Docker socket mount,
# external runtime network, real credentials, or live data.
parent=f5e611745c84c9634781d52858f01d204132b4c5
tree=e76b947d34d26d2e0c318bdf026f47fb6f1802fa
branch=refs/heads/test/ios-e2-receipt-persistence-20261220
[[ ${GITHUB_REPOSITORY:-} == varat1122/notemesh-readonly && ${GITHUB_REF:-} == "$branch" && ${GITHUB_RUN_ATTEMPT:-} == 1 && ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ ]]
[[ $(git -C product rev-parse HEAD) == "$parent" && $(git -C product rev-parse HEAD^{tree}) == "$tree" && -z $(git -C product status --porcelain) ]]
[[ $(git -C product ls-files | wc -l) -eq 340 ]]
[[ $(sha256sum product/pnpm-lock.yaml | cut -d' ' -f1) == 1e6d87cc35b38935e6b054c1c1ae9ba3fb91362489eed324be9c0c5acebaddf9 ]]
# Git archive excludes the .git directory, checkout token, and operator code.
root=$(mktemp -d "$RUNNER_TEMP/ios-e2-576.XXXXXX")
adapter=$(realpath qualification-checkout/qualification/e2-receipt-persistence)
runid="$GITHUB_RUN_ID"
vol="ios576-data-$runid"
container="ios576-app-$runid"
seed="ios576-seed-$runid"
image="ios576/runtime:$runid"
seedimage="ios576/build:$runid"
created_volume=0
created_container=0
seed_attempted=0
build_attempted=0
cleanup() {
  rc=$?
  trap - EXIT
  set +e
  clean=1
  if [[ $created_container == 1 ]] && docker container inspect "$container" >/dev/null 2>&1; then
    [[ $(docker inspect --format '{{index .Config.Labels "ios.run"}}' "$container") == "$runid" ]] && docker rm -f "$container" >/dev/null || clean=0
  fi
  if [[ $seed_attempted == 1 ]] && docker container inspect "$seed" >/dev/null 2>&1; then
    [[ $(docker inspect --format '{{index .Config.Labels "ios.run"}}' "$seed") == "$runid" ]] && docker rm -f "$seed" >/dev/null || clean=0
  fi
  if [[ $created_volume == 1 ]]; then
    [[ $(docker volume inspect --format '{{index .Labels "ios.run"}}' "$vol") == "$runid" ]] && docker volume rm "$vol" >/dev/null || clean=0
  fi
  if [[ $build_attempted == 1 ]]; then docker image rm "$image" "$seedimage" >/dev/null 2>&1 || true; fi
  rm -rf -- "$root"
  if [[ $created_volume == 1 ]] && docker volume inspect "$vol" >/dev/null 2>&1; then clean=0; fi
  if [[ $created_container == 1 ]] && docker container inspect "$container" >/dev/null 2>&1; then clean=0; fi
  if [[ $seed_attempted == 1 ]] && docker container inspect "$seed" >/dev/null 2>&1; then clean=0; fi
  unset ENCRYPTION_KEY
  printf 'MAIN576 cleanup=%s original_exit=%s\n' "$clean" "$rc"
  [[ $clean == 1 ]] || exit 1
  exit "$rc"
}
trap cleanup EXIT
# Never delete/reuse a pre-existing named resource. Seed cleanup is restricted
# to a name proved absent before the only seed invocation.
[[ $(docker context show) == default ]]
[[ -z ${DOCKER_HOST:-} || ${DOCKER_HOST:-} == unix:///var/run/docker.sock ]]
[[ $(docker context inspect default --format '{{.Endpoints.docker.Host}}') == unix:///var/run/docker.sock ]]
if docker volume inspect "$vol" >/dev/null 2>&1; then echo "MAIN576 HOLD: pre-existing resource or leftover seed"; exit 1; fi
if docker container inspect "$container" >/dev/null 2>&1; then echo "MAIN576 HOLD: pre-existing resource or leftover seed"; exit 1; fi
if docker container inspect "$seed" >/dev/null 2>&1; then echo "MAIN576 HOLD: pre-existing resource or leftover seed"; exit 1; fi
if docker image inspect "$image" >/dev/null 2>&1; then echo "MAIN576 HOLD: pre-existing resource or leftover seed"; exit 1; fi
if docker image inspect "$seedimage" >/dev/null 2>&1; then echo "MAIN576 HOLD: pre-existing resource or leftover seed"; exit 1; fi
mkdir "$root/source"
git -C product archive --format=tar "$parent" | tar -xf - -C "$root/source"
printf 'MAIN576 subject commit=%s tree=%s run=%s\n' "$parent" "$tree" "$runid"
# The final image from CI #759 was not retained. Rebuild once from the unchanged
# Dockerfile. Its embedded tests/typecheck/build are mandatory; the second
# target uses the same local build layers, not an Actions cache or a suite replay.
build_attempted=1
docker build --target build -t "$seedimage" "$root/source"
docker build -t "$image" "$root/source"
imageid=$(docker image inspect --format '{{.Id}}' "$image")
seedid=$(docker image inspect --format '{{.Id}}' "$seedimage")
printf 'MAIN576 newly-built image=%s build-stage=%s\n' "$imageid" "$seedid"
# Check identical compiled entrypoint in both stages without any data mount.
seedbundle=$(docker run --rm --network none --entrypoint sha256sum "$seedimage" /app/.output/server/index.mjs | cut -d' ' -f1)
runbundle=$(docker run --rm --network none --entrypoint sha256sum "$image" /app/.output/server/index.mjs | cut -d' ' -f1)
[[ $seedbundle =~ ^[0-9a-f]{64}$ && $runbundle == "$seedbundle" ]]
printf 'MAIN576 compiled-entrypoint SHA256=%s\n' "$runbundle"
docker volume create --label ios.main=576 --label "ios.run=$runid" "$vol" >/dev/null
created_volume=1
[[ $(docker volume inspect --format '{{index .Labels "ios.run"}}' "$vol") == "$runid" ]]
export ENCRYPTION_KEY
ENCRYPTION_KEY=$(openssl rand -hex 32)
# Runtime writer stays off for every boot. Only the separate stopped-server
# engine fixture below receives the synthetic-only single writer flags.
created_container=1
docker run -d --name "$container" --label "ios.run=$runid" --network none --security-opt no-new-privileges \
  --mount "type=volume,source=$vol,target=/data" \
  -e ENCRYPTION_KEY -e QUAL_RUN_ID="$runid" -e BASE_URL=http://127.0.0.1:3000 \
  -e NITRO_HOST=127.0.0.1 -e SAFE_EDIT_ENABLED=0 -e SAFE_EDIT_SINGLE_WRITER=0 \
  -e CLOUD_INTAKE=0 -e MARKET_PRICES_ENABLED=0 -e MARKET_PRICES_DRIVE_SINGLE_WRITER=0 \
  -e RESET_ADMIN_FLOW=0 "$image" >/dev/null
check_container() {
  docker inspect "$container" | python3 -c 'import json,sys; a=json.load(sys.stdin)[0]; v,c,i=sys.argv[1:]; m=a["Mounts"]; h=a["HostConfig"]; assert a["Id"]==c and a["Image"]==i; assert h["NetworkMode"]=="none" and not h["Privileged"] and not h.get("PortBindings"); assert len(m)==1 and m[0]["Type"]=="volume" and m[0]["Name"]==v and m[0]["Destination"]=="/data" and m[0]["RW"]; assert a["State"]["Running"]; print("MAIN576 exact container/image/volume, no published ports, network none")' "$vol" "$cid" "$imageid"
}
cid=$(docker inspect --format '{{.Id}}' "$container")
check_container
probe() { docker exec --user 1000:1000 -i "$container" node --input-type=module - "$1" < "$adapter/probe.mjs"; }
stop_app() {
  docker stop -t 20 "$container" >/dev/null
  docker inspect "$container" | python3 -c 'import json,sys; s=json.load(sys.stdin)[0]["State"]; assert not s["Running"] and not s["OOMKilled"] and s["ExitCode"] in (0,143); print("MAIN576 SIGTERM stop exit="+str(s["ExitCode"]))'
}
probe setup
stop_app
# Authentic direct-engine test fixture, not the production HTTP Apply route.
# The application is stopped, the only writer is this unmodified engine,
# and no Sync state is spoofed. The receipt is generated by the real engine.
# No raw receipt/database insertion, approval bypass, or second apply.
seed_attempted=1
docker run --rm --name "$seed" --label "ios.run=$runid" --network none --user 1000:1000 --cap-drop ALL \
  --security-opt no-new-privileges \
  --mount "type=volume,source=$vol,target=/data" \
  --mount "type=bind,source=$adapter/seed.test.ts,target=/app/tests/ios576-receipt.test.ts,readonly" \
  --tmpfs /app/node_modules/.vite-temp:rw,uid=1000,gid=1000,mode=0700 \
  --tmpfs /app/node_modules/.vite:rw,uid=1000,gid=1000,mode=0700 \
  -e ENCRYPTION_KEY -e QUAL_RUN_ID="$runid" -e BASE_URL=http://127.0.0.1:3000 \
  -e DATA_DIR=/data -e HOME=/tmp -e NODE_ENV=production \
  -e SAFE_EDIT_ENABLED=1 -e SAFE_EDIT_SINGLE_WRITER=1 -e CLOUD_INTAKE=0 \
  -e MARKET_PRICES_ENABLED=0 -e MARKET_PRICES_DRIVE_SINGLE_WRITER=0 -e RESET_ADMIN_FLOW=0 \
  --entrypoint node "$seedimage" /app/node_modules/vitest/vitest.mjs run tests/ios576-receipt.test.ts --reporter=dot
if docker container inspect "$seed" >/dev/null 2>&1; then echo "MAIN576 HOLD: pre-existing resource or leftover seed"; exit 1; fi
docker start "$container" >/dev/null
check_container
probe before-restart
stop_app
docker start "$container" >/dev/null
check_container
probe after-restart
stop_app
[[ $(git -C product rev-parse HEAD^{tree}) == "$tree" && -z $(git -C product status --porcelain) ]]
printf 'MAIN576 PASS_SCOPED: genuine synthetic engine receipt, HTTP status and same-volume restart; no production Sync or recovery attestation\n'

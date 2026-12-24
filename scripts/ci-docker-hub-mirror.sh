#!/usr/bin/env bash
# Has this runner's Docker ask Google's mirror of Docker Hub before Docker Hub.
#
# The container jobs build Dockerfile.sandbox, whose base image is on Docker
# Hub. On 2026-12-24 two CI runs of one pull request lost a job each to
# `auth.docker.io/token: 403 Forbidden` (a bot check answered to the runner),
# before any test had started: 51485464334 and 51490545018.
#
# Image names stay `docker.io/...`, so Docker asks Docker Hub itself for what
# the mirror does not have or cannot serve. The base image is pinned by
# digest: a mirror cannot hand out another one.
#
# Restarts Docker, so it runs before any container exists.
set -euo pipefail

mirror="https://mirror.gcr.io"
config="/etc/docker/daemon.json"

current="{}"
if [ -s "$config" ]; then current="$(sudo cat "$config")"; fi
# The runner's own settings are kept.
merged="$(node -e '
  const [current, mirror] = process.argv.slice(1);
  const config = JSON.parse(current);
  const others = (config["registry-mirrors"] ?? []).filter((one) => one !== mirror);
  config["registry-mirrors"] = [mirror, ...others];
  console.log(JSON.stringify(config, null, 2));
' "$current" "$mirror")"
printf '%s\n' "$merged" | sudo tee "$config" > /dev/null
sudo systemctl restart docker

for _ in $(seq 1 30); do
  mirrors="$(docker info --format '{{json .RegistryConfig.Mirrors}}' 2> /dev/null || true)"
  case "$mirrors" in
    *"$mirror"*)
      echo "Docker asks $mirrors before Docker Hub."
      exit 0
      ;;
  esac
  sleep 1
done
echo "::error::Docker did not come back with the mirror set (got '${mirrors:-}')."
exit 1

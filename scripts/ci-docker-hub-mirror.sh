#!/usr/bin/env bash
# Gets the images the container jobs need without depending on Docker Hub.
#
# They need two, both on Docker Hub and both pinned by digest: the base image
# of Dockerfile.sandbox, and the proxy image the Cloudflare tools pull each
# time they start containers. On 2026-12-24 three CI runs of one pull request
# lost a job each to Docker Hub answering the runner with a bot check (403),
# before any test had started: 51485464334, 51490545018 and 51493577915. The
# third had the mirror set, and Docker went on to Docker Hub when the mirror
# missed once; hence the retries, and the proxy image named at the mirror.
#
# Docker Hub stays the fallback. A digest names the content, so a mirror
# cannot hand out another image.
#
# Restarts Docker, so it runs before any container exists.
set -euo pipefail

mirror="mirror.gcr.io"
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
' "$current" "https://$mirror")"
printf '%s\n' "$merged" | sudo tee "$config" > /dev/null
sudo systemctl restart docker

mirrors=""
for _ in $(seq 1 30); do
  mirrors="$(docker info --format '{{json .RegistryConfig.Mirrors}}' 2> /dev/null || true)"
  case "$mirrors" in *"https://$mirror"*) break ;; esac
  sleep 1
done
case "$mirrors" in
  *"https://$mirror"*) echo "Docker asks $mirrors before Docker Hub." ;;
  *)
    echo "::error::Docker did not come back with the mirror set (got '$mirrors')."
    exit 1
    ;;
esac

# Pulls an image, five times at most over about a minute and a half.
pull() {
  local wait
  for wait in 5 10 25 50 0; do
    if docker pull --quiet "$1"; then return 0; fi
    echo "::warning::Could not pull $1."
    if [ "$wait" -gt 0 ]; then sleep "$wait"; fi
  done
  return 1
}

# Once here, the build takes it from this machine.
base="$(sed -nE 's/^FROM ([^ ]+@sha256:[0-9a-f]{64}).*/\1/p' Dockerfile.sandbox)"
[ -n "$base" ] || { echo "::error::Dockerfile.sandbox names no base image by digest."; exit 1; }
pull "$base" || { echo "::error::Could not get the Sandbox base image."; exit 1; }

# The tools ask a registry for this one every time, even when it is here, so
# they are given the mirror's name for it (MINIFLARE_CONTAINER_EGRESS_IMAGE is
# their own setting). The name comes from the installed tool, so an upgrade
# cannot leave an older image behind.
proxy="$(grep -ohE 'cloudflare/proxy-everything:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}' node_modules/@cloudflare/vite-plugin/dist/index.mjs | sort -u || true)"
if [ "$(printf '%s\n' "$proxy" | grep -c .)" != 1 ]; then
  echo "::error::Expected one proxy image in @cloudflare/vite-plugin, found: ${proxy:-none}"
  exit 1
fi
if pull "$mirror/$proxy"; then
  echo "MINIFLARE_CONTAINER_EGRESS_IMAGE=$mirror/$proxy" >> "$GITHUB_ENV"
else
  echo "::warning::The mirror does not have $proxy; the tools ask Docker Hub for it."
fi

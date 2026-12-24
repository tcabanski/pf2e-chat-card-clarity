#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
export LC_ALL=C

fail() { printf 'chat-card-clarity: %s\n' "$*" >&2; exit 1; }
valid_port() { [[ $1 =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 <= 65535 )); }
valid_origins() {
  local rest=$1 kind=$2 origin scheme host port
  local label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
  while :; do
    origin=${rest%%,*}
    [[ $origin =~ ^(https?)://([^:/]+)(:([0-9]+))?$ ]] || return 1
    scheme=${BASH_REMATCH[1]} host=${BASH_REMATCH[2]} port=${BASH_REMATCH[4]:-}
    [[ $host =~ ^$label(\.$label)*$ && ${#host} -le 253 ]] || return 1
    [[ -z $port ]] || valid_port "$port" || return 1
    if [[ $scheme == http && $kind == browser ]]; then
      [[ $host == localhost || $host == 127.0.0.1 ]] || return 1
    fi
    [[ $rest == *,* ]] || return 0
    rest=${rest#*,}
  done
}

[[ $# -ge 1 && $# -le 2 ]] || fail 'Usage: ./start.sh FOUNDRY_ORIGINS [PROVIDER_ORIGINS]'
origins=$1 providers=${2:-}
valid_origins "$origins" browser || fail 'Invalid Foundry origins (comma-separated HTTPS origins; HTTP only for localhost or 127.0.0.1).'
[[ -z $providers ]] || valid_origins "$providers" provider || fail 'Invalid provider origins (comma-separated HTTPS or trusted HTTP origins).'
port=${CLARITY_PORT:-8080}
valid_port "$port" || fail 'CLARITY_PORT must be a port from 1 to 65535.'

cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")"
[[ -f compose.yaml ]] || fail 'Missing sibling compose.yaml.'
for tool in docker openssl curl; do command -v "$tool" >/dev/null || fail "Missing $tool."; done

project=${COMPOSE_PROJECT_NAME:-chat-card-clarity}
components=$(docker version --format '{{range .Server.Components}}{{println .Name}}{{end}}') &&
  [[ $'\n'$components$'\n' == *$'\nEngine\n'* ]] || fail 'A reachable Docker Engine is required (not a Podman shim).'
docker compose version >/dev/null || fail 'Docker Compose v2 (docker compose) is required.'

# Point-in-time check; serialize stack changes against this Engine.
containers=$(docker ps --quiet --no-trunc) || fail 'Could not list running Docker containers.'
classify='{{- $service := index .Config.Labels "com.docker.compose.service" -}}
{{- if and (eq $service "clarity") (eq (index .Config.Labels "com.docker.compose.container-number") "1") (eq (index .Config.Labels "com.docker.compose.oneoff") "False" "false") -}}
upgrade {{index .Config.Labels "com.docker.compose.project"}} {{.Name}}
{{- else if or (eq $service "clarity") (and .Config.Entrypoint (eq (index .Config.Entrypoint 0) "/app/clarity")) -}}
clarity
{{- else -}}other{{- end -}}'
existing=0
while IFS= read -r id; do
  [[ -n $id ]] || continue
  instance=$(docker container inspect --format "$classify" -- "$id") || fail 'Could not inspect running Docker containers.'
  case $instance in
    other) ;;
    "upgrade $project /$project-clarity-1"|"upgrade $project /${project}_clarity_1")
      (( existing == 0 )) || fail 'More than one running Clarity container; inspect before upgrading.'
      existing=1 ;;
    clarity|upgrade\ *) fail "Another Clarity container is running ($id); inspect before starting." ;;
    *) fail 'Unexpected Docker container inspection result.' ;;
  esac
done <<< "$containers"

env_file=.chat-card-clarity.env
if [[ ! -e $env_file && ! -L $env_file ]]; then
  admin=$(openssl rand -hex 32)
  token=$(openssl rand -hex 32)
  # Never replace an existing file, even if another startup created it first.
  ( set -o noclobber; printf '%s\n' \
    "CLARITY_ADMIN_TOKEN=$admin" "CLARITY_TOKEN=$token" \
    "CLARITY_ORIGINS=$origins" "CLARITY_PROVIDER_ORIGINS=$providers" > "$env_file" ) \
    || fail "Could not safely create $env_file."
  unset admin token
fi
[[ -f $env_file && ! -L $env_file && -O $env_file ]] || fail "$env_file must be a regular file owned by you (not a symlink)."
mode=$(stat -c '%a' "$env_file" 2>/dev/null || stat -f '%Lp' "$env_file")
[[ $mode == 600 || $mode == 400 ]] || fail "$env_file must have mode 600 or 400; inspect it before correcting permissions."
if ! { IFS= read -r admin && IFS= read -r token && IFS= read -r saved_origins && IFS= read -r saved_providers && ! IFS= read -r extra && [[ -z $extra ]]; } < "$env_file"; then
  fail "Unexpected format in $env_file; inspect privately, do not delete credentials."
fi
[[ $admin =~ ^CLARITY_ADMIN_TOKEN=[0-9a-f]{64}$ && $token =~ ^CLARITY_TOKEN=[0-9a-f]{64}$ && ${admin#*=} != "${token#*=}" ]] || fail "Invalid tokens in $env_file; inspect privately."
unset admin token
[[ $saved_origins == "CLARITY_ORIGINS=$origins" && $saved_providers == "CLARITY_PROVIDER_ORIGINS=$providers" ]] || fail "Origin lists differ. Privately edit only CLARITY_ORIGINS and CLARITY_PROVIDER_ORIGINS in $env_file, preserving both token lines and mode 600, then rerun with the new lists."

# Compose otherwise gives inherited shell variables precedence over --env-file.
unset CLARITY_ADMIN_TOKEN CLARITY_TOKEN CLARITY_ORIGINS CLARITY_PROVIDER_ORIGINS
export CLARITY_PORT=$port
compose=(docker compose --project-name "$project" --env-file "$env_file" -f compose.yaml)
"${compose[@]}" up -d --build

url="http://127.0.0.1:$port"
for ((i=0; i<30; i++)); do
  if [[ $("${compose[@]}" ps --status running --services clarity) == clarity ]] &&
     curl --noproxy '*' -fsS --max-time 2 -o /dev/null "$url/health" 2>/dev/null; then
    printf 'Cache healthy at %s/health\n' "$url"
    printf '%s\n' 'Next: tailscale serve status; tailscale funnel status' \
      'Only if HTTPS port 9443 is unused and no existing route would change:' \
      "  sudo tailscale serve --bg --https=9443 $url" \
      'Never reset or overwrite existing Serve routes or enable Funnel. See TAILNET.md.'
    exit 0
  fi
  sleep 1
done
fail "Health check failed at $url/health. Inspect Compose logs privately."

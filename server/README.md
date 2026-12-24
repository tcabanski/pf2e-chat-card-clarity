# Chat Card Clarity shared service — v0.7.0 public test prerelease guide

The v0.7.0 Foundry module can still use a v0.6.0 server. Upgrade both for incremental cache sync, totals, and local provider readiness checks. Older clients can continue using the existing API on the new server.

Optional single-tenant backend for the Foundry module. Cached summaries can be used without configuring an AI provider. One Go process hosts the HTTP(S) API, bbolt settings/cache/job records, and embedded NATS JetStream with file storage and an in-process client (no broker listener). No separate database, broker or Caddy container is required.

## Quick start

Use the complete source checkout (not the module ZIP) on Linux with Docker Engine, Docker Compose v2, OpenSSL, curl and Tailscale. Follow the [Tailscale Serve setup](TAILNET.md), checking existing services first. From the source checkout root, run `./server/start.sh https://foundry.example.com` (replace with your exact Foundry origin). For AI generation, add the trusted provider origin as the second argument, e.g. `https://api.example.invalid`. The script builds and starts the service, generates private credentials on first run, and binds HTTP to loopback. The Dockerfile uses the pinned `golang:1.27.5-bookworm` builder and a minimal non-root runtime with public CA certificates and embedded prompts.

For a GM browser on the Docker host itself, the loopback URL `http://127.0.0.1:8080` may suffice, subject to browser policy. Remote GM browsers connect directly to the service, not through the Foundry server; their `localhost` is their own machine. Use the tailnet HTTPS URL for remote access. See the [module guide](../README.md#shared-configuration) for the actual settings and cache/job controls.

Before creating credentials, `start.sh` verifies Docker Engine (not Podman) and Compose, then checks running containers on that Engine across all projects. It refuses another container with Compose service `clarity` or entrypoint `/app/clarity`, except for one canonical `clarity` container of the chosen project during upgrade. The check does not stop or remove conflicts. Run stack changes one at a time: direct Compose or Portainer deployments bypass this point-in-time guard.

`docker compose ps` shows Docker health in the status column. In Portainer, use the same Docker endpoint and inspect the `clarity` container's health and health history. The image probes unauthenticated `GET /health` over container loopback; it checks HTTP availability, not the provider. An unhealthy status alone does not trigger `restart: unless-stopped`.

## Configuration

`start.sh` creates `server/.chat-card-clarity.env` on first run and reuses it thereafter. Keep it private, owned by you and mode 600 (400 is also accepted if no edits are needed). Do not source it or display its contents in a terminal. The script clears inherited token and allowlist variables before calling Compose with `--env-file`. On manual Compose invocations, shell environment variables take precedence over the file; unset those variables first, as shown below. To change origins, edit only the two origin lists privately, then rerun `./server/start.sh` from the checkout root with matching arguments.

| Variable | Meaning |
| --- | --- |
| `CLARITY_ADMIN_TOKEN` | Required, at least 32 characters; full access |
| `CLARITY_TOKEN` | Optional distinct use-only bearer token, at least 32 characters; can initiate charges, no provider administration or shared cache import |
| `CLARITY_ORIGINS` | Comma-separated exact allowed Foundry browser origins (HTTPS or HTTP loopback) |
| `CLARITY_PROVIDER_ORIGINS` | Comma-separated exact trusted provider origins; leave empty for cache-only operation |
| `CLARITY_PORT` | Host loopback port, default 8080; container port remains 8080 |
| `COMPOSE_PROJECT_NAME` | Default `chat-card-clarity`; keep the same project name on upgrades to reuse its volume |

Origins consist of scheme, hostname and port (if non-default), not paths, queries or trailing slashes. For a full provider URL `https://api.example.invalid/v1/chat/completions`, allow `https://api.example.invalid`. With **Shared server (central)** saved in **Spell Cache**, set the **Chat completions URL** in **Configure AI Provider** and select **Save provider**. The Go server makes the request. A trusted HTTP provider can be allowed explicitly; its traffic is unencrypted. The supplied Compose network does not automatically join other stacks, and a provider at `localhost` would mean inside the service container. Use a trusted route reachable from the container. Do not disable certificate verification for HTTPS providers.

For custom deployments outside the recommended Serve path, the executable supports `CLARITY_DATA` (default `/data`), `CLARITY_LISTEN` (default `:8080`), and both `CLARITY_TLS_CERT` and `CLARITY_TLS_KEY` for direct TLS. The supplied Compose file fixes the data/listen settings and does not forward TLS paths; custom direct TLS would require explicit private certificate mounts and configuration. Keep plaintext listeners away from remote clients.

## Access and limitations

`GET /health` is public and checks service availability, not provider connectivity. All `/v1` routes require bearer authorization. Admin-only operations are `PUT /v1/settings`, `POST /v1/test`, and `POST /v1/import`. `GET /v1/settings` reports the token role and whether a provider key is saved, never the key itself. Omitting a key retains it only for the same provider URL; changing URL clears the old key unless a replacement is supplied. Provider URLs must match the provider origin allowlist and redirects are rejected.

Use-only tokens can read settings, look up and export shared summaries, submit jobs and list/control jobs (pause, resume, cancel, retry). Imports merge missing v4 entries only. No shared clear endpoint exists. Settings, cache and jobs are shared across the entire server, not isolated by world or user. The use-only token generated by default can initiate billable work. Give tokens only to trusted GMs, not players. CORS restricts browser origins, not non-browser clients holding a token.

Shared submissions are limited to 5,000 items and 32 MiB per request. Jobs continue after Foundry closes. On service restart, in-flight work with unknown outcomes becomes uncertain and is not automatically retried. For ambiguous browser results, check **Current activity** and **Job history and activity** in Spell Cache rather than retrying the spell card. Retrying an unconfirmed compendium submission checks or resubmits the same job ID, not its existing paid requests. Review job status before retrying; never assume unknown outcomes or missing usage mean no charge. Pause/cancel cannot retract sent requests. Defaults: timeout 60 seconds, concurrency 2, retry-once enabled, RPM/token/cost/time caps off (0). Caps are per job, not hard spending limits: one request may exceed them. Cost caps require positive input and output prices; estimates use reported usage, not actual billing. See the [module guide](../README.md#generate-summaries-and-manage-jobs).

## Cache sync API

Both endpoints are read-only and accept either bearer token. Neither contacts the provider nor returns secrets.

- `GET /v1/status` returns `{admin,ready,total,providerReason}`. `admin` reflects the supplied token; `total` counts current shared cache entries, not jobs. `ready` uses saved configuration and known blockers such as missing cost prices, a provider circuit, or a rate-limit cooldown. It does not validate the provider key or guarantee that a future request will succeed. `providerReason` is empty when ready; otherwise it is `config`, `prices`, `rate`, or `circuit`. Job responses include `costKnown` to indicate whether both prices were configured for all recorded requests. Estimates also require complete reported usage; older jobs may not have pricing history.
- `GET /v1/changes?cursor=...` returns `{cursor,more,reset,entries,total}`. Pass the returned cursor back unchanged and URL-encoded. `entries` are `{hash,summary}` upserts, including same-hash replacements; duplicate imports still leave existing entries alone. There is no delete operation or tombstone. Pages examine at most 128 rows with a 4 MiB entry budget. `total` reflects that page's server view and can change while paging. An empty page may still advance the cursor, with or without `more:true`.
- Omit the cursor for an initial snapshot, including all pre-existing cache rows. Invalid, expired, or previous-process cursors trigger a new snapshot. `reset:true` starts or restarts staging: apply every page in order, including any catch-up changes made during the snapshot, and only replace the committed mirror when `more:false`. Otherwise resume from the last successfully applied cursor. At most 4,096 cache sequence positions are retained; job submissions can leave gaps without creating cache entries.
- The designated active GM schedules sync roughly every 30 seconds when shared mode is enabled, plus reconnect and relevant cache or job actions. An explicit `404` from the capability check permits legacy mode: the browser reads the server first and only falls back to its in-session mirror on a network failure. `401` or `403` mean access denied and must not use the mirror. Other failures are neither a confirmed cache miss nor a signal to start paid local work.

## Data, backups and upgrades

The image runs as UID/GID 65532 with a read-only root filesystem, dropped capabilities and no new privileges. Only `/data` is mounted writable. Compose scopes the service, network and local-driver `data` volume to the selected project (default volume name `chat-card-clarity_data`). The volume lives on the Docker Engine host, not in the checkout or on the Portainer server. On the same endpoint, find it under **Volumes** in Portainer or check its `Mountpoint` with `docker volume inspect chat-card-clarity_data`. The volume survives container recreation; changing project names selects a different volume and does not migrate data. The local volume persists through host reboots, and if Docker is enabled at boot, `restart: unless-stopped` resumes a previously running service unless it was explicitly stopped.

**Treat the entire volume, host disk and backups as sensitive.** The bbolt database (`clarity.db`) contains settings including provider credentials, cached summaries and job records; `jetstream/` contains persistent queue storage. Do not assume encryption at rest or that deleting a job securely erases its source text. Restrict host/Docker access and protect disk and backup storage. Docker administrators can inspect container environment credentials. The separate private env file contains the service bearer tokens, not the provider key.

For maintenance, from the source checkout's `server/` directory use the same project and host port as at startup. For the default project/port:

```sh
unset CLARITY_ADMIN_TOKEN CLARITY_TOKEN CLARITY_ORIGINS CLARITY_PROVIDER_ORIGINS
export COMPOSE_PROJECT_NAME=chat-card-clarity CLARITY_PORT=8080
docker compose --env-file .chat-card-clarity.env ps
docker compose --env-file .chat-card-clarity.env stop clarity
```

Allow jobs to finish before stopping if possible. With the service stopped, back up the **entire named volume**, including both database and JetStream files, using your trusted Docker volume backup procedure. Back up the private env file separately. To recover, stop the service, restore both storage files/directories from the same backup into the intended project volume with ownership UID/GID 65532 and private permissions, and restore the matching env file. Start with the matching service version; compatibility of older binaries with newer disk formats is not guaranteed. Do not run two instances on the same data volume.

To update after backing up, rerun `./server/start.sh` from the new checkout root with the same origins, project name, port and private env file. Keep the existing volume. `docker compose down` normally preserves named volumes; **never use `down -v` or delete the volume unless you intend to lose all shared summaries, jobs and provider settings/credentials.** The v4 JSON cache export is useful for summary migration, not full disaster recovery: it excludes settings, credentials, jobs and queue state.

The v0.7.0 sync journal is additive; existing cache rows, settings, and job receipts keep their formats. For rollback, stop the new service, preserve a separate current backup, and restore the matching pre-upgrade volume snapshot and private env file before starting the older build. This restores data to the snapshot point. On re-upgrade the new service rebuilds its sync metadata and invalidates old cursors.

## Troubleshooting

- **Service startup or health failure:** Check the chosen project, free loopback port, private env file and volume permissions. After unsetting inherited variables and selecting the correct project/port as above, `docker compose --env-file .chat-card-clarity.env logs --tail=50 clarity` may help. Keep logs private; never publish resolved Compose configuration, container environment or authorization headers.
- **Browser connection failure:** Check the service HTTPS URL, tailnet access, certificate trust, local network permission and exact Foundry CORS origin. Shared mode requires a secure Foundry browser context (HTTPS or loopback HTTP) for Web Crypto SHA-256. Verify existing Serve routes before making any changes. See [TAILNET.md](TAILNET.md).
- **401/403:** Check the saved token for the exact service URL and its role. Changing URL requires entering the appropriate token again. Rotate credentials privately and update affected browsers.
- **Provider test fails:** **Test saved provider** in **Configure AI Provider** tests the saved shared provider. Check the saved full URL, provider origin allowlist, container reachability, CA trust, key, model and reasoning effort support. The test sends synthetic text and may cost money. There is no automatic paid local fallback on shared service errors.
- **Missing summaries or uncertain jobs:** Check the saved **Cache location** in **Spell Cache**, **Manage summaries in this GM session**, chat permissions, correct project/volume and job status before retrying. A lost connection does not establish that a provider call failed.

Prerelease checks run locally with synthetic fixtures and loopback services. No production Foundry, provider, deployment, or tailnet access was used; live compatibility is not verified.

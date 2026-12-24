# Shared cache on your tailnet — v0.7.0 public test prerelease

The v0.7.0 Foundry module still works with the v0.6.0 Go server. Upgrade the server separately to enable incremental sync and shared cache totals; older servers use server-first reads. If your shared service is already running, go to [Connect Foundry](#4-connect-foundry).

The recommended setup is a trusted Linux host with Docker Engine, Docker Compose v2, OpenSSL, curl and Tailscale already installed. For a new server setup, use a complete source checkout (including `server/`), not just the Foundry module ZIP. Tailscale Serve terminates HTTPS automatically; no Caddy or public port forwarding is required.

## 1. Check existing services

On the Linux host, first check your existing Serve and Funnel configuration:

```sh
tailscale serve status
tailscale funnel status
```

Check that local TCP port 8080 and tailnet HTTPS port 9443 are unused. Do not stop, reset, replace or reconfigure existing services or enable Funnel. If a port is occupied, choose a different free port or ask the host/tailnet administrator. MagicDNS and HTTPS certificates must be enabled for Serve; certificate issuance publishes the machine's tailnet hostname in public certificate transparency logs. Use a non-sensitive hostname.

## 2. Start the cache service

From the **root of the source checkout**, substitute the actual Foundry page origin(s):

```sh
./server/start.sh https://foundry.example.com
```

For AI generation, optionally include the trusted provider origin(s) as the second argument:

```sh
./server/start.sh https://foundry.example.com,https://other-foundry.example.com https://provider.example.com
```

The first list is the CORS allowlist of exact browser origins as shown by the Foundry page's scheme, host and port (omit default ports). It is not the service URL. Use comma-separated origins without spaces, paths or trailing slashes. The script accepts HTTPS and HTTP on `localhost` or `127.0.0.1` for browser origins. Trusted provider origins may also use HTTP. The second list allows server-side chat completions URLs on those origins; the full URL, including API path, is configured later. The provider must be reachable from the container. Omit the second argument for cache-only use.

The script builds and starts the `chat-card-clarity` Compose project, verifies its `clarity` service is running and checks `/health` on loopback. It makes no Tailscale changes. The default port binding is `127.0.0.1:8080`. If necessary, use `CLARITY_PORT=8081 ./server/start.sh ...` with your actual arguments and repeat the same port on subsequent runs. For isolated integration tests, `COMPOSE_PROJECT_NAME` can select a different project and volume; use a separate free port and separate source directory if you also need independent credentials/configuration. Do not point an isolated test at the installed service's project.

On first run the script creates `server/.chat-card-clarity.env` with distinct random admin and use-only tokens and owner-only permissions. Rerunning preserves the tokens. Open the file only in a trusted private editor to transfer `CLARITY_TOKEN` (ordinary GM use) or `CLARITY_ADMIN_TOKEN` (administration and import) privately into Foundry. Never display the file in terminal output, commit it or include it in logs/screenshots. To change allowlists, edit only `CLARITY_ORIGINS` and `CLARITY_PROVIDER_ORIGINS` privately, retain mode 600 and both token lines, then rerun with matching arguments. Do not delete the file to change origins.

## 3. Enable tailnet HTTPS for this service only

After reviewing the existing status from step 1, **only if HTTPS port 9443 is free and no existing route or Funnel configuration would change**, run this example on the Linux host (adjust both ports if necessary):

```sh
sudo tailscale serve --bg --https=9443 http://127.0.0.1:8080
tailscale serve status
```

Use the HTTPS base URL shown for the new route, including its port, without a trailing slash. Confirm it is tailnet-only. Do not enable Funnel or reset existing Serve configuration. GM browsers must be able to reach the host over the tailnet and be permitted by tailnet access rules. The service's own bearer authorization is still required.

## 4. Connect Foundry

In **Configure Settings → PF2e Chat Card Clarity** on the participating GM browser:

1. Select **Open Spell Cache** and set **Cache location** to **Shared server (central)**.
2. Enter the Serve HTTPS URL in **Shared server base URL** and the appropriate token in **Shared server token (this browser only)**. Use **Test shared connection**, then **Save cache settings**.
3. If the browser prompts for local/private network access, allow it for the trusted **Foundry page origin** (not just the cache service hostname). If denied, check the Foundry site's browser permissions and retry. CORS and valid HTTPS alone do not override browser local network restrictions.
4. For cache-only use, keep **Request AI results for new spells** off. To configure generation, save an admin token in **Spell Cache**. **Configure AI Provider** and **Configure Processing Limits** open separate windows, load shared settings on open, and save separately. Enter the full allowlisted **Chat completions URL**, **Provider model**, and optional provider key, then select **Save provider**. Use **Save limits** in **Configure Processing Limits**. Server settings affect every connected campaign. **Test saved provider** uses the saved settings and synthetic text and may cost money. Save a use-only token for ordinary use when done.
5. Configuration is available before opt-in. Enable **Manage summaries in this GM session** to manage the cache and jobs in **Spell Cache**, including importing or copying compatible v4 entries (admin required), scanning and deliberately submitting jobs. See the [module guide](../README.md) for limitations and [service documentation](README.md#data-backups-and-upgrades) for sensitive volume backup and recovery.

This is a test prerelease, not a claim of verified live deployment.

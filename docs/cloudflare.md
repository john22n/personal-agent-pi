# Cloudflare storage integration

Use synthetic inputs only. The Node application owns the API, Pi execution and optional compiled UI. The Worker is a storage gateway, not a frontend host. Local checks do not establish hosted latency, available account quota, or permission to deploy.

## Prepare the storage Worker

Run `npm ci --ignore-scripts`, `npm run check` and `npx wrangler deploy --dry-run` from the repository root. The last command bundles the Worker and lists the `STORE` binding without uploading it. The initial SQLite migration declares `OwnerStorage`. A live deployment enables the production `workers.dev` URL and disables previews. Never deploy the placeholder or a new Worker with this setting. For initial provisioning, set `workers_dev` to `false` until the storage secret and Worker-level Access policy are in place.

The tracked Worker name is a local placeholder. For an approved manual release, supply the private Worker name with Wrangler's `--name` option outside the repository. Check the override first with `npx wrangler deploy --dry-run --name "$WORKER_NAME"`. Keep [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) disconnected: pushes to its production branch can trigger deployments. The Wrangler build command rejects `WORKERS_CI` to stop automatic releases through this configuration. Build credentials are separate from runtime secrets.

Before enabling the endpoint, confirm a Worker-level Access **Service Auth** policy covers all traffic and accepts only the runner's [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/). Obtain separate approval for activation. Probe `GET /v1/storage` without following redirects: expect Access to deny requests without that token even with the storage bearer, the Worker to return 401 with Access alone, and 404 with both credentials. The Worker checks authentication before rejecting GET, so these probes never call the Durable Object. Do not configure single-header Access authentication: `Authorization` carries the separate storage bearer. Rotate the Access pair on the runner when replacing the service token and verify the revoked token fails.

## One application image

Stage a trusted frontend build as `public/index.html` and flat `public/assets/*.js` and `public/assets/*.css` files before `docker build -t pi-local .`. Keep `public/.gitignore` in the staging directory. The image works without a build: `/` returns 404 after authentication. A build must contain only public assets, no symlinks, credentials or private configuration. Source maps and environment files are excluded from the build context. The runner serves `/`, `/assets/…` and `/requests` on one port behind the same authentication check. Never put a bearer token into the frontend.

For a private test the runner needs `STORAGE_URL` (HTTPS origin only), `STORAGE_TOKEN`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` and a separate `API_TOKEN` injected at runtime. The Worker needs only `STORAGE_TOKEN` as a runtime secret. Never put these values in build variables. The runner needs no volume. Do not run the development storage command on the VPS, publish a port to the Internet, or use the hosted store as a fallback for local tests.

## Stage a private runner

The [Compose template](../deploy/compose.yaml) uses one preloaded image, no persistent volume and no automatic restart. A new runner takes storage ownership on startup. Stop the old runner before starting a replacement, including during rollback. Never point a rehearsal at a live store.

1. Before an approved rollout, check Docker access, current container limits, available memory and whether the host port in Compose is free. Build outside the VPS. Set `PI_IMAGE` to the reviewed local image tag and supply the five runtime values above through a private environment outside the checkout. Validate with `docker compose -f deploy/compose.yaml config --quiet`. Keep `--quiet` because rendered configuration contains secrets.
2. After deployment approval, start only the runner with `docker compose -f deploy/compose.yaml up -d runner`. Use the isolated store required by the hosted verification below. In private bearer mode, check that a request without the bearer receives 401 and an authorized synthetic submission can be retrieved. To stop, run `docker compose -f deploy/compose.yaml down` with the same environment. Retain the previous image for rollback.
3. Run [sh deploy/upstream.sh](../deploy/upstream.sh) in the same environment after startup and whenever the binding changes. It prints the `pi_runner` upstream from Docker's active loopback binding. Stage successful output in the Nginx `http` context, outside any `server` block. Never overwrite a working include on failure.
4. Keep bearer tests on loopback. The [Nginx locations](../deploy/runner.locations.conf) are for browser mode only. They translate `/api/requests` and `/api/requests/<id>` to the runner's `/requests` routes, preserve Host, Origin and the signed Access assertion, and remove Authorization and cookies.

## Owner browser access

Cloudflare Access handles [passkey enrollment and login](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/passkeys/). The runner verifies identity, not the login method. After separate approval, protect the entire dedicated hostname with one self-hosted Access application, allow only the exact owner email, disable all other login methods and exclude bypass or service policies. Protect the enrollment mailbox: Access can send a verification code when enrolling a new passkey. Register a backup authenticator. Keep storage on its own Service Auth application and audience.

For browser mode, keep the storage settings above and **unset** `API_TOKEN`. Supply these four private runtime values together instead:

- `BROWSER_ISSUER`: the team issuer, such as `https://team.cloudflareaccess.com`, without a trailing slash.
- `BROWSER_AUDIENCE`: the browser application's AUD tag.
- `BROWSER_OWNER_EMAIL`: the exact email in the owner's signed identity.
- `BROWSER_ORIGIN`: the canonical HTTPS origin without a path or trailing slash, such as `https://app.example.invalid`.

Compose passes through the selected settings. The runner checks the mode before claiming storage, including when Compose configuration validation succeeds. Never run both modes against the same store at once. Use only a loopback Nginx listener behind a separately approved Tunnel, preserve the public Host and keep the runner port private. A copied valid assertion could be replayed directly until expiry if the origin were exposed. Do not log assertions or cookies.

### Switch the private test runner and roll back

Prepare off-host from a clean checkout. Run `npm ci --ignore-scripts`, `npm run build:verify` and `docker build -t pi-agent-test:$(git rev-parse --short HEAD) .`. Export the tagged image with `docker save` and gzip as `runner.tar.gz`. Record its Docker image ID in `image.id`. Copy `compose.yaml`, [browser.conf](../deploy/browser.conf), `runner.locations.conf` and `upstream.sh` from `deploy/` directly beside the archive. Generate `SHA256SUMS` for these six files from the bundle root. Keep credentials outside the bundle.

Rehearse the switch and rollback with the images' default startup commands. Use disposable storage and local HTTPS fixtures for the service credentials and signing keys. Keep test networking and certificate trust overrides out of the release. This checks startup, routing and recovery; only a private smoke check can establish hosted storage access, passkey login and revocation.

After separate approval for each hosted change:

1. Work from the flat bundle root for every command below. Verify the manifest against the trusted build, run `sha256sum -c SHA256SUMS` and `sh -n ./upstream.sh`, and compare the loaded image ID with `image.id` before stopping anything. Record the current test container ID, image, restart policy, loopback binding and site health. Retain that container for rollback. Read the runner's published host port from `services.runner.ports` in `./compose.yaml` and the Nginx listener address from `listen` in `./browser.conf`. Confirm both bind to IPv4 loopback. The Nginx port must be free on all interfaces. Only the old runner may occupy the published host port. Check for Nginx include or upstream name conflicts.
2. Export a distinct `COMPOSE_PROJECT_NAME` and the private browser environment in the shell running Docker and the generator. Set `PI_IMAGE` to the verified image tag, use isolated test storage settings and supply all four browser values. Keep `API_TOKEN` unset. Run `docker compose -f ./compose.yaml config --quiet`. Stop the old test container and confirm it is stopped before running `docker compose -f ./compose.yaml up -d --no-build --pull never runner`. Confirm the loopback mapping and check for 401 on `/` with the canonical Host and no assertion, and 403 with a different Host.
3. Run `sh ./upstream.sh` in that same environment. Check its exit status and binding before installing the output as `pi-agent/upstream.conf` beside `pi-agent/runner.locations.conf`, relative to the main Nginx configuration directory. Include `browser.conf` once in `http`, outside existing sites. Test with `nginx -t` before reload. Recheck existing sites and both denial cases through the Nginx listener.
4. Only after Access protects the full hostname, route the approved Tunnel over HTTP to the Nginx listener address with the original Host. Never route directly to the runner's published port. Keep the old runner stopped throughout the browser check.

For rollback, disable the new Tunnel route first, keeping Access protection in place. Remove only the new browser include, validate and reload Nginx, and verify the listener is gone. Stop the browser project and confirm the runner has stopped and the old container's recorded host port is free. Start the retained container by its recorded ID, verify its original image and loopback binding, then check denial without credentials and read a known synthetic submission with the original bearer. Recheck the existing sites. If any isolation or stop check fails, halt rather than starting a second runner. Do not restore a database snapshot or delete storage.

### Verify browser access

In browser mode the runner checks the request headers first. A wrong `Host`, a foreign `Origin` or a mutation without `Origin` returns 403. A `GET /` with the configured host and no assertion returns 401. Cloudflare may redirect a browser to sign in before the request reaches the runner.

`npm run check` uses synthetic signed tokens and a local key set. It tests each HTTP request, including keep-alive and reconnect. There are no stream or socket endpoints; require session expiry and revocation handling before adding any. Local tests cannot verify Cloudflare login or revocation.

For a separately approved private smoke check, validate Nginx and confirm the existing site is unchanged. Check anonymous, wrong-account and direct-origin denial before entering synthetic data. Sign in on two devices, submit a synthetic request on one and read the same ID on the other. Test expiry on a reused connection and reconnect, accounting for Access session renewal. Visit `/cdn-cgi/access/logout` at the edge, allow for [revocation propagation](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/) across Access applications, then verify protected reads and writes require fresh authentication. Do not record tokens or personal data.

### Local sizing baseline

The read-only runner ran with 0.75 CPU, 256 MiB and no swap. A local Nginx proxy submitted 20 unique synthetic requests sequentially, then five groups of four against the same fresh local workerd store. All 40 completed with exactly 40 effects. The local test shared the host network for loopback storage; a separate bridge test verified the Compose port mapping with disposable Node storage.

| Concurrent requests | Submission p50 / p95 | Runner CPU time per 20 | Cumulative peak memory |
| --- | --- | --- | --- |
| 1 | 41 / 46 ms | 317 ms | 44.7 MiB |
| 4 | 87 / 152 ms | 244 ms | 46.6 MiB |

The same run measured storage deltas immediately before and after each group of 20. A loopback counting proxy recorded successful storage HTTP responses. Startup added 15 calls outside the table, for 301 through the last submission. The final verification read and shutdown are excluded.

| Concurrent requests | Storage calls | Calls per completion | SQLite row changes | Allocated SQLite size | Growth |
| --- | ---: | ---: | ---: | --- | ---: |
| 1 | 143 | 7.15 | 542 | 136 → 180 KiB | 44 KiB |
| 4 | 143 | 7.15 | 543 | 180 → 232 KiB | 52 KiB |

Row changes are differences in `SELECT total_changes()` on the same local Durable Object connection (28 → 570 → 1,113). This counts changed rows, not reads, SQL statements or index writes. A separate read-only SQLite connection measured `PRAGMA page_count` × `PRAGMA page_size` (34 → 45 → 58 pages of 4 KiB), excluding journal files. Neither measure establishes Cloudflare billing or free-tier headroom.

CPU and memory are from the runner's cgroup, excluding the proxy and storage. The second phase used a warm runner. This short run excludes real model calls, UI assets, WAN latency, sustained growth and competing VPS workloads. Recheck headroom under representative load before changing capacity.

## Rotate or revoke access

After approval, use a fresh high-entropy secret unique to this service and environment. Keep it in a private secret manager. Do not use Cloudflare account credentials as storage tokens. Keep shell tracing off and pass secrets through protected input, never command arguments, image layers, logs or repository files.

1. Pause the test runner. For emergency revocation disable gateway access immediately, even if that interrupts a request.
2. Replace the Worker secret, invalidate any old serving versions and verify the old token and a missing token are rejected. Do not restore a revoked credential during rollback.
3. Update the runner's runtime secret, replace the runner to claim ownership, and verify the original synthetic request ID before retrying uncertain work. Remove any superseded secret copies. Rotate the application API token separately if exposed.

## Bounded measurements

`npm run test:worker` runs Pi's storage conformance suite and the transport, runner and Worker checks in local workerd. `npm run check` also checks the Node backend. Neither command needs a Cloudflare account.

Each local workerd run used a fresh store and 20 sequential synthetic submissions, including startup and shutdown. Reserving IDs reduced storage HTTP attempts by 34%. Submission p95 varied across runs. These loopback timings exclude the VPS-to-Cloudflare network and do not measure hosted quotas or concurrent load.

| ID allocation | HTTP attempts | Storage p50 / p95 | Submission p50 / p95 |
| --- | ---: | ---: | ---: |
| Individual | 240 | 3.17 / 4.91 ms | 46.81 / 59.37 ms |
| Blocks of 32 | 158 | 3.09 / 5.67 ms | 31.33 / 39.89 ms |
| Blocks of 32, repeat during tests | 158 | 3.32 / 7.46 ms | 34.67 / 61.94 ms |

Deploy the gateway supporting `renew` and `reserveIds` before starting the updated runner. A gateway that lacks these methods cannot support this runner. Recheck [transport limits](storage.md#contract-and-limits) before expanding beyond synthetic requests.

Run `node test/workload.ts --local` for 20 sequential synthetic messages against a fresh in-memory workerd instance. This ignores hosted storage settings, checks for 20 stored effects and discards the store on exit. The output separates startup, submission and shutdown HTTP attempts. Storage latency includes all phases; submission latency excludes startup and shutdown. HTTP attempts are not SQLite row counts.

The local benchmark counts SQL cursor reads and writes, including index writes, and samples allocated database bytes after each phase. Per-message averages use only the submission phase. Allocation grows in pages, so a short run cannot predict long-term retention. Only Miniflare loads the instrumented entry point; the deployed Worker has no metrics route.

The illustrative write budget reserves 20% of 100,000 daily writes, subtracts one startup and shutdown, then divides the remainder by measured writes per message and rounds down. For example, 122 startup writes, 1,302 writes for 20 messages and zero shutdown writes give 1,227 synthetic messages/day. This assumes no extra retries or other usage beyond the reserve. It does not measure Cloudflare billing, other quotas or real chat capacity.

`node test/workload.ts --disposable-store` requires explicit `STORAGE_URL` and `STORAGE_TOKEN`, plus the runner's Access pair for non-loopback storage. **It takes ownership and writes data.** Use a fresh, isolated synthetic store with no other runner. Do not target a live store. The command runs a loopback Node API with a temporary API credential and 20 sequential synthetic submissions. It counts storage HTTP attempts from startup through shutdown, times responses through body receipt, and reports nearest-rank p50 and p95 for storage and complete submissions. It does not log tokens or request contents. Do not repeat a failed run until the outcome and resource usage are known.

### Reuse an isolated test Worker

Only `worker/testing.ts` supports a second object in the test namespace. It reuses the same `OwnerStorage` class, `STORE` binding, Access policy and `POST /v1/storage` endpoint. The existing runner keeps `owner`. A distinct `BENCHMARK_STORAGE_TOKEN` authenticates only `benchmark`. Reserve the `benchmark.` bearer prefix for this purpose. Missing or blank benchmark secrets disable that route; identical secrets disable both routes. The default `worker/index.ts` remains owner-only. Never deploy the instrumented `worker/benchmark.ts`.

Before a test release, run `node deploy/check-test-credentials.ts` locally with the current test owner's secret in `TEST_STORAGE_TOKEN`. Include `BENCHMARK_STORAGE_TOKEN` when available to check for reuse. Stop on failure. This checks local values without contacting Cloudflare; confirm they correspond to the intended test deployment. Dry-run `npx wrangler deploy worker/testing.ts --dry-run` and confirm the existing binding. Verify the private target and Access policy before deployment. Obtain separate approvals for deployment and provisioning a fresh independent benchmark secret.

Run `node test/workload.ts --test-worker` only with approval, the testing `STORAGE_URL`, its Access pair and the raw `BENCHMARK_STORAGE_TOKEN`. Stage `test/workload.ts` and `test/benchmark-auth.ts` from the same revision as the runner image because the workload calls the runner's internal startup interface. The command prefixes the bearer itself. Both remote modes reject environments containing both `STORAGE_TOKEN` and `BENCHMARK_STORAGE_TOKEN`, even if one is empty. Never use `--disposable-store` with the shared Worker's owner token: that credential alone can still claim the recovery object.

The fixed `benchmark` object persists between runs. Confirm it is unused before the first run; never assume a retry starts fresh. Keep owner traffic idle during measurement because namespace totals include both objects. Do not reset either object without approval.

### Verify a cold owner without restarting the runner

`npm run test:worker` evicts the local owner through Miniflare while the same runner stays alive. For a separately approved hosted check, dry-run `npx wrangler deploy worker/recovery.ts --dry-run` and follow the test release checks above. This temporary entry wraps `worker/testing.ts` and adds an HTTPS owner-only `GET /v1/recovery`. It reports a random per-instance marker, the effect count and the lowest synthetic submission ID. It cannot trigger a restart. Keep the test owner idle with exactly one completed synthetic submission and one matching effect. Never target production or the benchmark object.

After separate deployment and retry approval, stream `test/recovery.ts` into the existing test runner with `docker exec -i <runner> node --input-type=module-typescript - <expected-test-origin> <original-request-id> <submission-number> < test/recovery.ts`. The checker reads the original result, waits 150 seconds, requires a changed marker and reads the result again before retrying the same key once. It checks the final result and effect again. An unchanged marker is inconclusive. Stop on failure; do not rerun automatically. Restore `worker/testing.ts` with approval and verify the diagnostic route is gone.

## Hosted synthetic results

One VPS run completed 20 sequential submissions in 6.46 seconds, including 1.09 seconds of startup. The benchmark database contained 20 synthetic effects. The client counted 15 storage attempts at startup, 143 during submissions and none at shutdown. The testing namespace reported 158 requests and zero errors for the corresponding minute.

| Measurement | Observed |
| --- | ---: |
| Storage response p50 / p95, all attempts | 39.65 / 52.00 ms |
| Synthetic submission p50 / p95 | 252.63 / 318.58 ms |
| Durable Object CPU / duration | 161.87 ms / 0.262 GB-s |
| SQLite rows read / written | 2,887 / 1,426 |

At 1,426 writes per batch, 56 whole batches (1,120 synthetic submissions) use 79,856 writes. This leaves about 20% of the daily write allowance if nothing else uses it. This write-only estimate assumes repeated batches of the same cost and excludes real inference and tool use.

The account dashboard after testing showed 222 of 100,000 daily Worker requests, 206 Durable Object requests, 0.361 GB-s, about 3,520 rows read and 1,500 written. All were within the free allowances. Total SQL storage rose from 139.26 kB to 462.85 kB, a 323.59 kB increase across the entire test period. That includes other checks and cannot establish growth per submission. The testing Worker's 24-hour overview showed 269 invocations, zero errors and a CPU time of 513 µs. That summary does not isolate the benchmark or identify a percentile.

The separate Worker Metrics view showed no samples for the selected 24 hours. The scoped Worker analytics queries also returned no samples for the benchmark minute. Record Worker CPU percentiles as unavailable, not zero. The Durable Object CPU total above measures a different component.

The original synthetic submission survived container replacement and a separate change of the in-memory Durable Object instance. The runner retrieved the same completed ID before each retry. The instance check found one matching effect before and after retry. After restoring the normal testing entry, the diagnostic route returned 404 with owner authentication.

A separate client outside the VPS simulated loss of connectivity to the hosted benchmark store by blocking both attempts to send an admission commit. The runner returned 503. After a replacement runner claimed ownership, the store rejected the delayed commit and the old owner's renewal with 409. All 20 prior submission records were unchanged and the failed request was absent. This exercised a client-side outage. The local outage test also checks the effect table directly.

After a full VPS reboot, the Linux boot ID changed and both existing sites returned HTTP 200. The verification script started the same read-only runner container with no mounts and a loopback-only port. It retrieved the original completed submission before retrying (191 ms). The same-key retry (309 ms) and final read (165 ms) both returned the original request ID, submission ID and completed status. This demonstrates recovery with an explicit container start. The runner does not start automatically on boot.

## Private verification requires separate approval

Obtain approval for resource creation, credential provisioning, private deployment and VPS changes before each action. Use an isolated SQLite namespace and a private HTTPS gateway. Confirm the account is eligible and has headroom before sending requests. Never upgrade billing, run conformance against a shared store or test on personal data.

1. Verify missing and wrong credentials cannot reach storage. Verify the runner cannot select another store. Keep only one active runner per object. Protect any application listener independently of the storage gateway.
2. Submit a synthetic request, replace the application container without a data volume and read and retry the same key. Repeat across an approved VPS restart and Durable Object restart. Verify one completed submission, stable ID and no duplicate effect. Verify a superseded runner cannot commit and that outages never produce false success.
3. On a separate disposable store, run the bounded workload from the VPS. Record the UTC window, request counts, p50/p95, Worker and object CPU, object duration, SQLite rows read/written including indexes, and storage bytes before/after. Reconcile client counts with platform analytics, isolating other traffic. Mark unavailable metrics unknown. Neither elapsed time nor local file size measures billed CPU or storage.
4. Compare measured usage against remaining **account-wide** allowances and the planned daily workload, including retries, cold starts and data growth. Stop on contract failures, insufficient headroom or unresolved quota uncertainty. Do not start dependent work until the hosted gate passes.

Cloudflare's [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [storage limits](https://developers.cloudflare.com/durable-objects/platform/limits/) are the source of truth. Recheck before deployment. Free-plan reference: 100,000 Worker requests/day, 10 ms Worker CPU per HTTP invocation, 100,000 object requests/day, 13,000 GB-s/day, 5 million rows read/day, 100,000 rows written/day and 5 GB total SQLite storage. Daily limits reset at 00:00 UTC; stored data persists. Use the conservative 1 GB per-object free limit from the limits FAQ. Hitting a daily row limit can prevent an object from starting. No paid fallback is permitted.

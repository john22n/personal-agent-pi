# Cloudflare storage integration

Use synthetic inputs only. The Node application owns the API, Pi execution and optional compiled UI. The Worker is a storage gateway, not a frontend host. Local checks do not establish hosted latency, available account quota, or permission to deploy.

## Prepare the storage Worker

Run `npm ci --ignore-scripts`, `npm run check` and `npx wrangler deploy --dry-run` from the repository root. The last command bundles the Worker and lists the `STORE` binding without uploading it. The initial SQLite migration declares `OwnerStorage`. A live deployment enables the production `workers.dev` URL and disables previews. Never deploy the placeholder or a new Worker with this setting. For initial provisioning, set `workers_dev` to `false` until the storage secret and Worker-level Access policy are in place.

The tracked Worker name is a local placeholder. For an approved manual release, supply the private Worker name with Wrangler's `--name` option outside the repository. Check the override first with `npx wrangler deploy --dry-run --name "$WORKER_NAME"`. Keep [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) disconnected: pushes to its production branch can trigger deployments. The Wrangler build command rejects `WORKERS_CI` to stop automatic releases through this configuration. Build credentials are separate from runtime secrets.

Before enabling the endpoint, confirm a Worker-level Access **Service Auth** policy covers all traffic and accepts only the runner's [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/). Obtain separate approval for activation. Probe `GET /v1/storage` without following redirects: expect Access to deny requests without that token even with the storage bearer, the Worker to return 401 with Access alone, and 404 with both credentials. The Worker checks authentication before rejecting GET, so these probes never call the Durable Object. Do not configure single-header Access authentication: `Authorization` carries the separate storage bearer. Rotate the Access pair on the runner when replacing the service token and verify the revoked token fails.

## One application image

Stage a trusted frontend build as `public/index.html` and flat `public/assets/*.js` and `public/assets/*.css` files before `docker build -t pi-local .`. Keep `public/.gitignore` in the staging directory. The image works without a build: `/` returns 404 after authentication. A build must contain only public assets, no symlinks, credentials or private configuration. Source maps and environment files are excluded from the build context. The runner serves `/`, `/assets/…` and `/requests` on one port behind the same API authentication check. Never put a bearer token into the frontend. Browser identity and the UI itself are separate work.

For a private test the runner needs `STORAGE_URL` (HTTPS origin only), `STORAGE_TOKEN`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` and a separate `API_TOKEN` injected at runtime. The Worker needs only `STORAGE_TOKEN` as a runtime secret. Never put these values in build variables. The runner needs no volume. Do not run the development storage command on the VPS, publish a port to the Internet, or use the hosted store as a fallback for local tests.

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

`node test/workload.ts --disposable-store` requires explicit `STORAGE_URL` and `STORAGE_TOKEN`, plus the runner's Access pair for non-loopback storage. **It takes ownership and writes data.** Use a fresh, isolated synthetic store with no other runner. Do not target a live store. The command runs a loopback Node API with a temporary API credential and 20 sequential synthetic submissions. It counts storage HTTP attempts from startup through shutdown, times responses through body receipt, and reports nearest-rank p50 and p95 for storage and complete submissions. It does not log tokens or request contents. Do not repeat a failed run until the outcome and resource usage are known.

## Private verification requires separate approval

Obtain approval for resource creation, credential provisioning, private deployment and VPS changes before each action. Use an isolated SQLite namespace and a private HTTPS gateway. Confirm the account is eligible and has headroom before sending requests. Never upgrade billing, run conformance against a shared store or test on personal data.

1. Verify missing and wrong credentials cannot reach storage. Verify the runner cannot select another store. Keep only one active runner. Protect any application listener independently of the storage gateway.
2. Submit a synthetic request, replace the application container without a data volume and read and retry the same key. Repeat across an approved VPS restart and Durable Object restart. Verify one completed submission, stable ID and no duplicate effect. Verify a superseded runner cannot commit and that outages never produce false success.
3. On a separate disposable store, run the bounded workload from the VPS. Record the UTC window, request counts, p50/p95, Worker and object CPU, object duration, SQLite rows read/written including indexes, and storage bytes before/after. Reconcile client counts with platform analytics, isolating other traffic. Mark unavailable metrics unknown. Neither elapsed time nor local file size measures billed CPU or storage.
4. Compare measured usage against remaining **account-wide** allowances and the planned daily workload, including retries, cold starts and data growth. Stop on contract failures, insufficient headroom or unresolved quota uncertainty. Do not start dependent work until the hosted gate passes.

Cloudflare's [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [storage limits](https://developers.cloudflare.com/durable-objects/platform/limits/) are the source of truth. Recheck before deployment. Free-plan reference: 100,000 Worker requests/day, 10 ms Worker CPU per HTTP invocation, 100,000 object requests/day, 13,000 GB-s/day, 5 million rows read/day, 100,000 rows written/day and 5 GB total SQLite storage. Daily limits reset at 00:00 UTC; stored data persists. Use the conservative 1 GB per-object free limit from the limits FAQ. Hitting a daily row limit can prevent an object from starting. No paid fallback is permitted.

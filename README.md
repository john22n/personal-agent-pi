# personal-agent-pi

This experiment tests whether Pi Durable can recover a synthetic request after the application runner disappears. The runner talks to a separate storage service. Only that service owns the database. Keep the application isolated and use synthetic inputs only.

See [Extending the assistant](docs/extensions.md) for the proposed path from this experiment to Chat, owner tasks and MCP tools. The current runner still uses a synthetic model and installs no tools.

The runner verifies [Cloudflare Access browser identities](docs/cloudflare.md#owner-browser-access) locally with signed test assertions. Cloudflare handles passkey sign-in. Real-device verification requires a separately approved private check.

Run `npm run build` to stage Today, Workspace and More in `public/` before building the image. Use the browser-mode runner with the matching same-origin proxy configuration. `/api/workspace` reads and updates a Pi session document (512 KiB total, 16 KiB per command) without a model call. Dates follow the device calendar. Switch views, refocus the window or choose Refresh to see changes from another device. On a conflict, compare the saved version with your draft before choosing one. Editing, completing or archiving a project preserves its tasks and their IDs for future references. Reference links open only on request. There are no reminders yet.

Each save carries a UUID `commandId`. Retry an uncertain save with the same ID and payload. The Pi session keeps the last 16 successful workspace receipts atomically with the edits. A matching retry returns the original result, even after a restart. Reusing a retained ID with different input fails. After eviction, the record revision still prevents duplicate writes; refresh to reconcile a conflict.

`WorkspaceLayout` reserves a 32px row above the columns for an optional NBA/NFL score strip, using the heading gap when empty. Mobile uses one column and hides secondary content by default; Today opts into stacking its progress above tasks. Chat, activity feeds and scores are not implemented.

For the standalone verification page instead, run `npm run build:verify`. This replaces `public/index.html`. The page calls `/api/requests` and sends sign-out to Cloudflare Access. It has no standalone login or embedded credentials. Create a synthetic request on one device, enter its code on the other and compare the submission numbers. The code identifies the request and grants no access by itself.

## Run the checks

Use the exact Node version in `.node-version` (26.15.1) and npm. The checks need no provider credentials.

```sh
npm ci --ignore-scripts
npm run build
npm run check
npm run benchmark
docker build -t pi-local .
sh test/docker.sh
```

The Docker check needs OpenSSL and access to a local Docker daemon. It generates temporary credentials and starts two containers sharing only a loopback network, without published ports. It submits one request, forcibly replaces both containers, reads the original submission and retries it with the same key. Only the storage volume survives replacement. The check removes its containers and volume on exit.

See [the storage contract](docs/storage.md) for manual API commands, fault cases and limits, and [the Cloudflare integration](docs/cloudflare.md) for the single-image layout, credentials and private verification gates.

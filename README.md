# personal-agent-pi

This experiment tests whether Pi Durable can recover a synthetic request after the application runner disappears. The runner talks to a separate storage service. Only that service owns the database. Keep the application isolated and use synthetic inputs only.

See [Extending the assistant](docs/extensions.md) for the proposed path from this experiment to Chat, owner tasks and MCP tools. The current runner still uses a synthetic model and installs no tools.

The runner verifies [Cloudflare Access browser identities](docs/cloudflare.md#owner-browser-access) locally with signed test assertions. Cloudflare handles passkey sign-in. Real-device verification requires a separately approved private check.

Run `npm run build:verify` after installing dependencies to stage the verification page in `public/` before building the image. This replaces `public/index.html`. Use the browser-mode runner behind the documented same-origin proxy: the page calls `/api/requests` and sends sign-out to Cloudflare Access. It has no standalone login or embedded credentials. Create a synthetic request on one device, enter its code on the other and compare the submission numbers. The code identifies the request and grants no access by itself.

## Run the checks

Use the exact Node version in `.node-version` (26.15.1) and npm. The checks need no provider credentials.

```sh
npm ci --ignore-scripts
npm run check
npm run benchmark
docker build -t pi-local .
sh test/docker.sh
```

The Docker check needs OpenSSL and access to a local Docker daemon. It generates temporary credentials and starts two containers sharing only a loopback network, without published ports. It submits one request, forcibly replaces both containers, reads the original submission and retries it with the same key. Only the storage volume survives replacement. The check removes its containers and volume on exit.

See [the storage contract](docs/storage.md) for manual API commands, fault cases and limits, and [the Cloudflare integration](docs/cloudflare.md) for the single-image layout, credentials and private verification gates.

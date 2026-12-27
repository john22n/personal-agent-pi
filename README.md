# personal-agent-pi

This local experiment tests whether Pi Durable can recover a synthetic request after the application runner disappears. The runner talks over HTTP to a separate storage process. Only that process owns the database. This is not a deployed Cloudflare Durable Object or a private, user-authenticated assistant. Keep it on an isolated network and use synthetic inputs only.

## Run the checks

Use the exact Node version in `.node-version` (26.15.1) and npm. The checks need no provider credentials.

```sh
npm ci --ignore-scripts
npm run check
npm run benchmark
docker build -t pi-local .
sh test/docker.sh
```

The Docker check needs OpenSSL and access to a local Docker daemon. It generates temporary credentials, starts both containers on an internal network with no published ports, submits one request, then forcibly replaces both containers. Only the storage volume survives replacement. The check reads the original submission and retries it with the same key, then removes its containers, network and volume.

See [the storage contract](docs/storage.md) for manual API commands, the protocol, fault cases, limits and local measurements.

# Automatic runner and scores releases

Pull requests run the same checks as `main` without publishing anything. GitHub Actions runs the Node and Worker suites, Go vet and race tests, and release tests. It builds both Docker images, replaces the disposable runner and store to verify recovery, and checks the private scores socket before and after killing and restarting the Go process offline. Only a successful push to `main` qualifies for production. One seven-day artifact contains both tested images and their IDs, never production configuration.

Developers use the Node version in `.node-version`, Go 1.27.5 and Python 3.11+. Run `npm ci` to install Husky, or `npm ci --ignore-scripts` followed by `npm run prepare` when install scripts are disabled. The hook formats staged files, checks release logic, runs the application suites and checks Go. CI additionally requires Docker. Protect `main` and restrict changes to the workflow: anyone who can land code there can change the runner that receives production credentials.

## Protect main before enabling releases

Under GitHub Settings → Rules → Rulesets, import `deploy/main-ruleset.json` and save it as **Active** with no bypass actors. Alternatively, an administrator can run `gh api --method POST repos/{owner}/{repo}/rulesets --input deploy/main-ruleset.json` from the checkout once. The rules block deletion and force pushes, require a pull request with no second reviewer, and require the up-to-date `verify` check from GitHub Actions. Introduce the workflow via pull request. Only enable deployment after a protected merge and successful main build.

The VPS checks the effective branch rules before loading an image and again before switching. Missing rules or an API failure block deployment. The effective rules endpoint does not establish who can bypass them or whether an older commit followed them. Keep the bypass list empty and limit write access to trusted maintainers: a writer can propose changes to the workflow itself. Update the Dockerfile digest alongside each Node version after verifying the official multi-platform image index.

## One-time host setup

This is an upgrade for the existing pinned browser installation, not a generic Docker host installer. Keep the host's reviewed private cutover library and boot configuration outside Git. Never install a root helper from a downloaded build artifact.

1. Verify the current runner, boot guard, Tunnel and loopback proxy are healthy. Install the reviewed `deploy/runner.locations.conf` in the existing loopback server, test Nginx, then reload it. Keep a backup. Confirm the schedules and scores routes reach the runner before enabling polling.
2. Create `/etc/pi-release` owned by root, mode 0700. Install the reviewed `deploy/release.py` and the already installed private cutover library as `release.py` and `host.py`, respectively, owned by root, mode 0600. The library provides the original isolation checks, credential allowlist, health probes and atomic boot pin writes. Do not invoke its one-time switch command.
3. In that directory put `owner/repo` in `repository` and a single-repository fine-grained GitHub token in `token` (Actions read and Contents read only; both files root-owned 0600). Enter the token through a hidden prompt. No SSH key, personal credentials or Docker socket goes to Actions.
4. Install the two `deploy/pi-release.*` systemd units in `/etc/systemd/system`, mode 0644. Run `systemd-analyze verify` on both and `systemctl daemon-reload`. Starting the service or enabling the timer can immediately replace the live runner. Only after production authorization run `systemctl enable --now pi-release.timer`.

## Upgrade a runner-only installation

Keep the timer disabled and wait for any release to finish. Back up both installed helpers. Install the paired private `host.py` adapter and the reviewed `deploy/release.py` with the same ownership and permissions. Keep the systemd units. The old helper rejects paired artifacts, and the new one rejects runner-only artifacts.

The host adapter owns each role's user, resource limits, credentials and socket permissions. `pair_settings` validates the current configuration before the release records an attempt. `create_pair` creates and inspects both stopped containers and returns the runner and scores IDs only after isolation checks pass. `score_guard` requires the exact read-only socket volume, preserves runner-only rollback, and recovers only the pinned scores ID after the runner passes its boot checks. A missing or failed scores process must not block Chat recovery.

Store the single-line Statpad key using hidden input in `/etc/pi-release/statpad` (root-owned, mode 0600). Only the Go container receives it, via standard input to Docker. Never include it in Actions, the runner or a command line.

Start one authorized release before enabling the timer. Each release shares a private 1 MiB memory-backed volume between its scores process and its runner. The runner can connect but cannot write files there. The boot guard checks the runner pin and its one read-only mount before starting the corresponding scores container. Docker retries a crashed Go process up to five times; its limits are 64 MiB and 0.25 CPU. The runner keeps its 256 MiB and 0.75 CPU limits. Both use read-only root filesystems. Scores publish no port and use US Eastern time for the NBA/NFL schedule day.

The release checks `/ready` over the socket from the new runner without spending provider credits. This verifies connectivity, not the key. After cutover, sign in and check `/api/scores` for both leagues' states and timestamps, then check Chat and Today. A provider outage should leave Chat usable. On rollback the old scores process stays available with its original runner. For manual recovery of an older pair, use the previous guard's `SCORE_ID` to identify and start its stopped scores container as well. Runner-only guards have no such ID.

## Operating the timer

Every two minutes the VPS checks the current main SHA and the matching successful push run. It verifies the artifact digest, image ID and revision, then rechecks main before cutover. There is a short interruption: the previous runner must stop before the replacement claims the owner store. After origin, authentication, Tunnel and site probes pass, the host updates the boot guard and container pin. CI success means the artifact is available; confirm the live SHA in `/var/lib/pi-release/deployed` and inspect `journalctl -u pi-release.service` on the VPS.

To pause, disable the timer with `systemctl disable --now pi-release.timer` and let any running release finish. A failed health check restores the previous runner and blocks retries. A Docker start/stop timeout or interrupted switch requires manual inspection. Keep the timer disabled; inspect the pinned ID, `previous.id`, `previous.guard`, `attempt` and both container states before restoring the known-good guard and pin. Never start two runners against the same owner store. Verify recovery and fix or revert the bad commit before clearing `attempt`.

Monitor disk space and token expiry. Stopped containers retain credentials. After a successful switch the helper removes only stopped containers in its root-owned `containers.json` inventory, preserving the active runner, its predecessor and the rollback guard's predecessor. It removes their retired images only when no container uses them and they have no repository tags or digests. A failed switch retains the candidate for inspection. Legacy containers remain outside automatic cleanup. Never run a global Docker prune on this host.

The runner image includes the web UI. The helper retains the previous scores container and removes retired socket volumes only after their containers are gone. The Cloudflare storage Worker, proxy configuration, credentials and migrations remain independently managed. A runner rollback cannot undo data writes or external actions.

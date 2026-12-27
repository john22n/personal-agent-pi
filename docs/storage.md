# Remote Pi storage feasibility check

Synthetic data only. One Node runner opens a real Pi Durable Harness over HTTP, with a fixed input, Pi's in-process faux provider and no tools. A separate storage process owns the SQLite file. The runner never opens that file. This tests process replacement, not deployment readiness, provider access or Cloudflare compatibility.

## Run locally

Use Node **26.15.1** (`.node-version`, native TypeScript and SQLite), npm and the committed lockfile. Pi Durable, Pi AI and Chord are pinned to **1.12.0**. From the repository root:

```sh
npm ci --ignore-scripts
npm run check
npm run benchmark
```

Set two independent disposable bearer tokens in your environment. For example, generate each with `openssl rand -hex 32` and pass values privately to the applicable processes. Do not check them in. Run the commands below in separate terminals with the indicated environment variables available. For the Docker build and packaging instructions see the [README](../README.md).

| Command | Required | Defaults |
| --- | --- | --- |
| `npm run storage` | `STORAGE_TOKEN` | `HOST=127.0.0.1`, `PORT=8787`, `DB_PATH=storage.sqlite` |
| `npm start` | `STORAGE_TOKEN`, `API_TOKEN` | `HOST=127.0.0.1`, `PORT=3000`, `STORAGE_URL=http://127.0.0.1:8787` |

Start storage first. Use a writable persistent directory for the DB and its WAL/SHM files. Only the runner needs both tokens. `STORAGE_URL` must be an HTTPS origin with no credentials, path, query or fragment. For local development only, HTTP works on `127.0.0.1`, `[::1]` or `localhost`. The Docker test shares a loopback interface between the two containers. The runner never follows storage redirects.

```sh
curl -fsS -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"requestId":"demo-1"}' http://127.0.0.1:3000/requests
# Stop and replace the runner, leaving storage intact, then:
curl -fsS -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:3000/requests/demo-1
```

POST accepts just `requestId` (1–64 ASCII letters, digits, `_` or `-`; 1 KiB body). A 200 means Pi settled the submission and the runner read `status: "done"` back from storage. GET returns the Pi submission record, including `requestId`, numeric `id` and `status`, or 404 if absent. During recovery it can show pending work. Repeat the POST with the **same** key to retrieve the same submission, not a second input. Missing/wrong bearer credentials return 401. Invalid input returns 400; oversized payloads are rejected.

**A 503 or lost connection is not proof of rollback.** Restore storage, GET the original ID, and retry with the same key as needed. The runner watches Pi's `closed` promise. After a failed Session it tries to reopen and `resume()` up to five times with delays of 250 ms to 4 s. A successful POST resets the budget. Requests return 503 while no Session is available. If recovery stops, check ownership and storage health before replacing the runner. Startup failure still requires a supervisor or operator restart.

The faux provider checks availability to stop early on failure. Even if its reply arrives after storage goes offline, the runner cannot produce an effect locally. The storage service records one synthetic effect per completed input submission ID in the same ownership-checked SQLite transaction as Pi's accepted writes and receipt. A rollback removes all three. This proves local atomicity only. There is no outgoing connector or exactly-once external delivery claim.

Future connectors must deduplicate at the destination using a stable key per logical action (including the submission and action identity). A submission can have multiple actions. Persist the key before dispatch, reuse it across retries and process replacement, and reconcile uncertain results before repeating an action. If a destination cannot deduplicate or confirm the outcome, stop for review. Never perform network calls inside the SQLite transaction.

## Contract and limits

- The runner admits one synthetic POST at a time, with at most 64 outstanding. A full queue returns 503. The TCP listener can drop excess connections before HTTP handling. Queued requests cannot cross a Session replacement. This keeps concurrent clients from growing Pi's commit batches together. A single oversized commit still fails the Session.
- `renew` rotates the current fence before reopening a failed Session. The runner retries an uncertain rotation with the same proposed UUID. A replacement owner's fence stops recovery with 409. `reserveIds` advances the persistent high-water mark before returning up to 32 IDs (fewer only at the end of the safe integer range). The runner waits for outstanding commits before issuing a reserved ID. A replacement discards unused IDs. Reserved IDs alone never authorize reads, commits or effects. Direct storage clients use `mintId`.
- Scans accept integer page sizes from 1 through 1,024. Invalid page sizes and oversized reads raise `StorageRequestError` without disabling subsequent operations in the same Pi Session. Failed commits remain fatal to the Session.
- **Protocol v1**: `POST /v1/storage` with `Authorization: Bearer $STORAGE_TOKEN`, JSON `{method,args,fence?,batchId?}`. `claim` returns a fresh random fence in `value`. A new claim supersedes every prior runner. All following operations, including receipt replay, check that fence in the same serial queue as the operation. Reopening the same database preserves the active fence and highest minted ID, including IDs not yet committed. The runner claims once, never automatically reclaims. Stale handles receive 409. A trusted holder of the storage credential can deliberately transfer ownership; this is not an election or a multi-tenant boundary.
- One storage process per file, one owning Pi Session. The service serializes claims, ID allocation, commits and full reads, including multi-query reads. No snapshot across separate calls or pages. A second independent storage service on the same file is unsupported. Read methods use Pi's positional arguments without Context, encoding absent optional positions as `null`. Replies carry `value` (omitted for absent records), `invalid` for `StorageRequestError`, or `failure` for ID allocation errors. The adapter honors read cancellation locally; closing it rejects subsequent operations. The server trusts the authenticated Pi peer for record semantics, not arbitrary public input.
- `commit` uses a UUID per call and `(batchId, index)` for each ordered batch. The service joins Pi SQLite's transaction to the v1 receipt transaction. It stores the accepted prefix and a receipt containing its ordered sequences and any refusal, together with a SHA-256 digest of the serialized arguments. No later batch survives a refusal. SQL failure rolls back the whole transaction. Only after commit and receipt validation does the adapter synchronously notify Pi in order. Replaying the same ID and arguments returns the original result; changed arguments get 409. A transport error or 5xx permits one identical replay, never a fresh UUID. If unresolved, the adapter rejects; Pi fails the Session. Recovery across runner replacement uses Pi's persisted root-conversation `requestId`, not the lost process's UUID.
- Each Node listener allows 64 connections and a 10 s incoming request timeout. The Worker relies on platform connection and timeout limits. Storage RPCs have a 5 s client deadline per attempt, 1 MiB request and 4 MiB serialized response caps, 128 batches and 1,024 total writes per commit, 1,024 records per scan. No splitting or silent truncation. These bounds do not cap total Session size, response materialization memory, work per SQL query, or end-to-end submission time. Records and receipts grow without pruning. SQLite WAL with `synchronous=NORMAL` targets process crashes, not power loss or lost disks.
- `npm run check` runs TypeScript and all 32 published `createStorageConformance` cases through authenticated loopback HTTP, plus transport and API tests. Those include a dropped successful response, two dropped admission responses followed by a killed runner, file reopen and replacement runners, conflicting replay, mismatched receipt, concurrent reads, ownership transfer and outages. Re-run before changing versions or backend. **Stop dependent work if the contract fails.**

## Transport measurement

Example `npm run benchmark` on Linux x64, pinned Node, milliseconds. Each backend gets 25 warmups then 250 sequential one-conversation commits and point reads, with ID minting outside the timed intervals. Direct Pi SQLite and authenticated localhost HTTP both use separate in-memory SQLite databases. Delta is the difference between corresponding percentiles, including HTTP, JSON, authentication, queue and receipt handling; not pure network latency.

| Operation | Direct | HTTP | Delta |
| --- | ---: | ---: | ---: |
| Commit p50 | 0.055 | 0.697 | 0.642 |
| Commit p95 | 0.127 | 1.225 | 1.098 |
| Read p50 | 0.004 | 0.494 | 0.490 |
| Read p95 | 0.011 | 0.970 | 0.958 |

The benchmark runs in one process over real loopback sockets. It does not measure disk flushes, WAN latency, a full Harness turn, load or hosted quotas. Each remote ID mint, read and commit adds a round trip.

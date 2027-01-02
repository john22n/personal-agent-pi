# personal-agent-pi

This experiment tests whether Pi Durable can recover a synthetic request after the application runner disappears. The runner talks to a separate storage service. Only that service owns the database. Keep the application isolated and use synthetic inputs only.

See [Extending the assistant](docs/extensions.md) for the Pi extension boundaries. Synthetic verification uses a separate, tool-free conversation. Browser Chat can propose a local Workspace task. The owner must approve its exact title within 24 hours. No outgoing connectors are installed.

The runner verifies [Cloudflare Access browser identities](docs/cloudflare.md#owner-browser-access) locally with signed test assertions. Cloudflare handles passkey sign-in. Real-device verification requires a separately approved private check.

Run `npm run build` to stage Chat, Today, Workspace and More in `public/` before building the image. Use the browser-mode runner with the matching same-origin proxy configuration. `/api/workspace` reads and updates a Pi session document (512 KiB total, 16 KiB per command) without a model call. Dates follow the device calendar. Switch views, refocus the window or choose Refresh to see changes from another device. On a conflict, compare the saved version with your draft before choosing one. Editing, completing or archiving a project preserves its tasks and their IDs for future references. Reference links open only on request.

Each save carries a UUID `commandId`. Retry an uncertain save with the same ID and payload. The Pi session keeps the last 16 successful workspace receipts atomically with the edits. A matching retry returns the original result, even after a restart. Reusing a retained ID with different input fails. After eviction, the record revision still prevents duplicate writes; refresh to reconcile a conflict.

## Metrics

More → Metrics → API health reads `/api/workspace?health` every 30 seconds while open. The signed endpoint reads runner memory only. It never probes the model, sports providers or project links. Counts show successful requests out of observed requests, not uptime. They cover the current UTC hour and 167 preceding hours, limited to this runner’s lifetime. Restarting the runner clears the counters. The latest outcome and last success are separate from the counts. A cached scoreboard can show an older observation without adding a sample.

NBA and NFL observations expire after 90 seconds, matching the live score window. Application, storage and model observations expire after 15 minutes to allow for gaps between interactions. A fresh success is Healthy. A fresh failure is Degraded while a previous success is still fresh, otherwise Unavailable. Older observations are Stale and missing observations are Unknown. If the browser loses contact, it marks the snapshot stale and continues aging it until the next successful read.

More → Metrics compares today with the last seven calendar days, including today, in the viewing device’s time zone. Open and overdue totals include unassigned tasks and tasks in archived projects. Project fractions exclude cancelled tasks. Only tasks still complete count toward completions, on the date of their latest completion.

The signed browser reads `/api/workspace?metrics=<IANA zone>` only on the Metrics view. The runner counts reminders and briefs by due time, not delivery time. It separates additional attempts from outcomes and shows all due, unresolved work. Cancelling, editing or replacing a pending brief preserves its consumed retries without recording a success or failure. The runner keeps the latest 256 such retry dates and reads up to 16 recent delivery history pages. It flags partial history when either limit may exclude relevant attempts.

Chat records up to 512 dated dispatches alongside its spending reservations, without messages or credentials. Calls include tool follow-ups. Metrics counts reported input and output independently, including cached input. Missing or incomplete receipts leave costs unknown and keep the full spending reservation. Estimates use model prices, not reservation amounts. Earlier conversations have no dated receipts and may make the window incomplete. Refreshing Metrics does not invoke a model or query a billing service.

## In-app schedules

Use Today → Schedule or More → Schedules to create, edit or cancel a reminder or daily brief. The signed owner can also select Managing schedules in Chat, edit a proposal and confirm it. Reviewing status shares recent schedule titles, timing and delivery state with OpenAI. Neither tool sends brief contents or feed preferences. The direct editor and scheduled deliveries use no model.

The editor previews the chosen IANA zone and UTC instant. Direct saves and Chat approvals must include the previewed `next` instant in epoch milliseconds. The runner rejects a different resolution before saving. Daily rules keep local time, moving to the first valid instant in a spring gap and firing just once at the earlier instant in a fall overlap.

Pi wakes tasks with the browser closed. During runner downtime nothing executes. On recovery, only missed briefs combine into one snapshot. Overdue reminders catch up one occurrence per wake, without dropping missed days. History marks any deadline already past when the scheduler starts as late. During uninterrupted operation, delivery within the scheduled minute counts as on time. Brief generation gets three attempts, with one and two minutes between attempts.

`/api/schedules` accepts up to 16 active schedules and retains up to 128 rules, reclaiming inactive slots as new rules are created. Permanent per-ID guards prevent old commands from recreating reclaimed rules. Retry the same command ID and payload after an uncertain save. The last 16 successful commands have receipts; older retries face revision and retired-ID checks.

Delivery history keeps up to 32 results on the latest page. Older settled results move into permanent pages of 16 in the same commit. Choose Older in Schedules to see them. Storage grows with delivery history and retired IDs. Briefs snapshot up to ten due or overdue tasks and a pending Chat approval. Review the current decision in Chat. [Weather and NBA/NFL sources](docs/brief-feeds.md) default off. These are dated snapshots, separate from the future live ticker. Do not enable the experimental sports adapter without permission.

## Memory

Use More → Memory to add, edit or forget explicit preferences across devices. Only the signed owner can access `/api/memory`. Each change checks the revision of the entire preference list, so another device’s changes require review before saving. The list holds up to 100 preferences of 500 characters each. Chat does not infer preferences or send this list to a provider.

Each Memory change requires a UUID `commandId`. Retry an uncertain save with the same ID and canonical payload (action, preference ID, list revision and trimmed text). The last 16 successful receipts are committed atomically with Memory and contain only the command ID, payload digest and committed revision, never preference text. A matching recent retry is acknowledged before revision checks, including after restart, and returns current active Memory rather than historical text. Reusing a retained ID with changed input fails. Evicted retries and distinct commands still face the list revision check. The browser retains the command ID for unchanged retries and creates a new one when the draft text or revision changes.

Forgetting removes a preference from active retrieval. It does not erase historical storage, earlier transcripts or copies already held by a provider.

## Runtime skill catalog

With Chat enabled, the signed owner can read `GET /api/skills` for the names, descriptions, versions and SHA-256 digests of the work, Memory, scheduling and status guides. With Chat disabled the list is empty. Listing skills does not call a model, activate instructions or grant tool access.

The runner image includes only the four named `runtime-skills/<name>/SKILL.md` files. Keep each package instruction-only. Use the existing frontmatter order, a JSON-quoted description and a quoted numeric `metadata.version` such as `"1.0.0"`. This restricted subset of the [Agent Skills format](https://agentskills.io/specification) excludes tool permissions and executable content. Keep development skills outside this tree.

## Interactive Chat

Choose **Skills** or type `/` at the start of a word to select one or more guides for the next message. Enter toggles the first search result. Done or Escape returns to the draft. Activity shows the versions used. With guides selected, only a selection that includes Managing work can propose a task. Every proposal still needs approval. If a pending run’s package changes, Chat pauses until the original package is restored.

`/api/chat` accepts a message and UUID with an optional ordered `skills` array of unique names, a decision for a pending task or schedule, or an owner draft command. Retrying a message requires the original UUID, text and ordered selection. The browser refreshes the latest 20 Pi submissions and their Activity without triggering inference. Closing the tab does not cancel a run. Unsubmitted composer text stays in memory only.

Ask Chat to draft a message and specify the recipient. Pi can prepare a proposal with `drafts_propose` without holding up the next message. Review it inline or in Today → Drafts, which reads the same owner records from `GET /api/chat?drafts`. Saving a changed destination or message clears approval. Choose **Review version**, then **Approve for copy**. **Copy message** checks the approved version again and copies only its plain text. Paste it into your own app to send it. Discard removes the draft from Today, but does not erase earlier conversation history.

The queue holds up to 32 drafts. At capacity Pi reuses the oldest discarded slot, never a pending or approved draft. Each change includes a UUID `commandId` and the draft ID and revision. A matching retry of one of the last 16 changes returns the current draft while it’s retained, without restoring an old approval.

Only the signed owner can approve. No browser command, model tool or skill can dispatch a message. Tests use a separate simulated destination to check one-use approval, including a lost response after acceptance. An uncertain result stays unknown without a retry.

Inference is off by default. Only an explicitly enabled browser runner (`CHAT_ENABLED=1` and a server-side `OPENAI_API_KEY`) can use GPT-5.4 mini through Pi's Responses adapter. Enabling it sends recent conversation content and tool results to OpenAI. The local tests substitute synthetic Responses events. No API key belongs in browser assets, storage, or logs. Background jobs are outside this interactive path and must use Workers AI.

Each message allows 2,000 characters and at most three model turns. Each call allows 32 KiB of serialized input and 1,024 output tokens, with no automatic provider retry or paid fallback. The owner store starts with a non-renewing $1 safety allowance. Each dispatch reserves $0.04 before sending, then charges the usage estimate rounded up to microdollars. Unknown usage keeps the reservation. This local cap is independent of the provider balance and cannot detect spending elsewhere. Verify available credits and disable paid overages before enabling a real provider.

An authentication or quota rejection pauses provider dispatch for one minute, even across a restart. During that minute queued and new messages fail locally without another reservation. They do not retry automatically. Activity marks incomplete token counts as partial and leaves the cost unknown.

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

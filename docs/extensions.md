# Extending the assistant

Chat is the home of the general-purpose assistant. On mobile, show one conversation with inline decisions and a link to Activity. On desktop, show the same conversation alongside Activity. Changing width must preserve the current conversation, draft and pending decision. Today summarizes the day. Workspace contains tasks and projects, which remain usable without a model. Adding a capability should not require another agent loop, event log, scheduler or storage connection.

Use the [Pi Durable specification](https://github.com/earendil-works/pi/blob/0bf1039d2114805fbbc88d9f5493b70205f55398/packages/durable/docs/spec.md) as the design reference. Check calls against the installed 1.12.0 types and rerun both storage suites on upgrades. This is a proposal, not authorization to connect a provider or an external account.

## The runner owns one Session

[The runner](../src/runner.ts) already opens a Harness over [remote storage](../src/remote.ts). Keep its ownership fence and supervisor. On each open, install reviewed `defineExtension` bundles into one process-local `createRegistry()` before opening the Harness. Restore compatible definitions before `resume()`. Pi stores records and extension selections, not executable code or credentials. A missing definition can leave work blocked. Never silently substitute a different tool or skip a required gate.

Select an explicit list of extensions per agent, including child conversations. Pi's default includes all installed extensions. Check permissions again at execution, including on wake. Keep the synthetic verification path tool-free and separate from real conversations. Retain [owner verification](adr/0001-owner-access.md) on every read, command and approval.

Pi skips missing extension names and lets later tools replace earlier tools of the same name (§7.1). Bundle each protected tool with its gate. Before opening or reloading, check the selected names, versions, tool ownership and hook order against the reviewed configuration. Refuse activation if a required gate is missing or a replacement can bypass it. Before enabling any such tool, test reopening a pending call with the gate removed and with a conflicting tool. Neither case may dispatch.

## Each capability has one implementation

| Capability | Pi interface | Application responsibility |
| --- | --- | --- |
| Chat and Activity | `Conversation.admit`, `watch`, entries, `pi.live`, `pi.inbox`, `pi.usage` (§§6, 9) | Admit with a stable request ID per conversation and intent. Return after admission. Browsers stop polling on disconnect. The Harness owns one bounded watch shared across tabs until shutdown so each poll avoids rereading the remote transcript. Disconnecting never cancels a run. Expose only owner-facing fields. |
| Tasks, projects and memory | Versioned session-scoped `defineDoc` or document families, `commit`, `snapshot`, `watchDoc` (§§3–4) | Keep shared owner records independent of conversation forks. A checklist item is not a Pi execution task. UI commands and `defineTool` calls use the same validation, revision checks and command deduplication. Keep indexes bounded, checkpoint changes and verify migrations. Do not maintain a second authoritative copy in SQL. |
| Integrations | `defineExtension`, `defineTool`, typed hooks (§7) | An MCP adapter handles transport and server credentials. Expose only reviewed, namespaced tools with validated arguments, bounded results, cancellation and timeouts. Treat discovered descriptions and results as untrusted data. Defer discovery for large catalogs; discovery never grants access. |
| Reminders and background work | Pi task definitions, sleep deadlines, signals and child tasks (§5) | Persist the next occurrence and its identity. Drive wakeups from the host, resume overdue work with an explicit late policy, and distinguish waiting from failure. Do not depend on an open tab. |

Prefix model-facing tools with their capability, including local tools such as `workspace_create_task`. Its approval expires after 24 hours so an old prompt cannot authorize a later write. Interactive Chat uses the selected provider. Scheduled inference belongs to #8 and must use Workers AI.

Keep model selection and spending limits in the host. A reviewed skill can supply instructions through a prompt section. It cannot install executable code, grant a permission or override a budget. Do not enable shell or code execution for MCP.

## A tool can wait without holding a request open

For example, a read-only calendar lookup can inform a draft. Creating a calendar event is a different capability and is outside launch scope.

1. Validate the final arguments and destination. Bind the exact preview to the owner, tool and version, account, task ID, canonical arguments and expiry. Do not rewrite approved arguments later.
2. A `beforeTool` hook on `ToolTask` can sleep on a typed `defineSignal` with a fixed deadline. Recover the pending question from durable state. Only an authenticated owner decision can call `Harness.signal` for that question. Denial, expiry, changed arguments or missing permission block dispatch. A delivered signal is not a delivery receipt.
3. For any future external write, enforce one-use authorization at dispatch. Record a stable action key before the network call. Keep network effects outside Session commits. Replay only when the destination can safely deduplicate; otherwise reconcile an uncertain result or stop for review. Never infer delivery from a completed model response.

Use stored commits for admissions, decisions and results. A deferred progress update can disappear after a crash (§4.1). After a fatal storage error, reopen the Session and look up the original request before retrying. See [storage limits](storage.md).

## Roadmap

| Work | Depends on | What the owner gets |
| --- | --- | --- |
| Access and workspace (#3, #4) | Storage (#2, #14), then authenticated access (#3) before #4 | A responsive shell, Today, tasks and projects. Check concurrent edits from two clients and restart recovery. |
| Memory (#5), Chat (#6) and sports (#9) | Each can start after #4 | Explicit memory controls, recoverable conversations with Activity, and live NBA and NFL scores. Sports do not depend on Chat, MCP or inference. Select the interactive provider before real inference. |
| Skills (#7), schedules (#8) and drafts (#12) | #7 follows #5 and #6. #8 follows #6 and #7. #12 follows #6. | Reviewed capabilities, reminders, briefs and drafts for manual copy. Trial read-only MCP tools separately with a local fixture before connecting any account. Real outgoing connectors require a separate decision. |
| Metrics (#10), health (#11) and release (#13) | #10 follows #4 and #8. #11 follows #9 and #10. #13 checks all release prerequisites. | Usage, work outcomes, separate league health and integrated recovery checks. Test disconnect, duplicate admission, quota exhaustion and approval replay before release. |

### Live scores are independent of the model

Place a compact NBA/NFL ticker at the top of Today and Chat, below navigation on desktop and above the conversation on mobile. Expand it for league filters, favorites and game details. Use one cached server adapter for the UI and any future read-only Pi tool. Refresh visible authorized clients about every 30 seconds, deduplicate upstream requests and keep the original source timestamp and owner timezone. Ticker movement is separate from data refresh. Support pause, previous/next, swipe and reduced motion.

Only a fresh in-progress game gets a live label. Distinguish scheduled, delayed and final games. If one league fails, mark its last result stale without advancing its timestamp, or unavailable if it has no prior data. Keep the other league working. Review feed terms and attribution before release. Never substitute model-generated scores or a paid fallback.

## What the current test proves

`npm run check` exercises a synthetic approval gate in [the runner suite](../test/runner.test.ts) against Node SQLite and a local Worker. It reopens the Harness with a fresh registry over the same store, retries the input and checks both denial and approval. It does not prove a real MCP connection, owner authorization or exactly-once delivery.

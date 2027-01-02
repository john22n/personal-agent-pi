import { useEffect, useState } from "react";
import { Copy, FileText } from "lucide-react";
import type { Draft } from "../src/drafts.ts";
import { readOwnerData } from "./use-workspace.ts";
import "./drafts.css";

type OwnerView = { refreshId: number; denied: (response: Response) => boolean };
export const draftLabels = {
  draft: "Draft",
  "awaiting-approval": "Awaiting approval",
  approved: "Approved for copy",
  discarded: "Discarded",
  executing: "Executing (test)",
  sent: "Sent (test)",
  failed: "Failed (test)",
  "delivery-unknown": "Delivery unknown (test)",
};

export function useDrafts({ refreshId, denied }: OwnerView, source: string) {
  const [records, setRecords] = useState<Draft[]>();
  const [edits, setEdits] = useState<Record<string, Draft | undefined>>({});
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!source) return;
    return readOwnerData<{ drafts: Draft[] }>(
      "/api/chat?drafts",
      denied,
      ({ drafts }) => {
        if (!Array.isArray(drafts)) throw Error();
        setRecords(drafts);
        setFailed(false);
      },
      () => setFailed(true)
    );
  }, [refreshId, denied, source, revision]);

  function reload() {
    setRevision((n) => n + 1);
  }
  function saved(next: Draft) {
    setRecords((rows) =>
      rows?.map((row) =>
        row.id === next.id && row.revision < next.revision ? next : row
      )
    );
    reload();
  }
  const error = failed && (
    <div role="alert">
      Couldn’t refresh drafts. <button onClick={reload}>Retry</button>
    </div>
  );
  return { records, error, failed, denied, saved, reload, edits, setEdits };
}

type Board = ReturnType<typeof useDrafts>;

export function DraftCard({ draft, board }: { draft: Draft; board: Board }) {
  const { id, revision, status } = draft;
  const edit = board.edits[id];
  function setEdit(value?: Draft) {
    board.setEdits((previous) => ({ ...previous, [id]: value }));
  }
  const [confirm, setConfirm] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copy, setCopy] = useState<{ revision: number; manual: boolean }>();
  const stale = edit && edit.revision !== revision;
  const disabled = busy || board.failed;

  async function change(action: "review" | "approve" | "discard" | "edit") {
    if (disabled || stale) return;
    setBusy(true);
    setError("");
    setCopy(undefined);
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          draft: {
            id,
            revision,
            action,
            ...(edit && { destination: edit.destination, body: edit.body }),
          },
        }),
      });
      if (board.denied(response)) return;
      if (response.status === 409) {
        setError(
          "This draft changed. Check the latest version before continuing."
        );
        board.reload();
        return;
      }
      if (response.status === 400)
        return setError("Check the destination and message, then try again.");
      if (!response.ok) throw Error();
      board.saved(await response.json());
      setEdit(undefined);
    } catch {
      setError(
        "Change unconfirmed. Check the saved version before trying again."
      );
      board.reload();
    } finally {
      setConfirm(undefined);
      setBusy(false);
    }
  }

  async function copyMessage() {
    setBusy(true);
    setError("");
    setCopy(undefined);
    try {
      const response = await fetch("/api/chat?drafts", {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });
      if (board.denied(response)) return;
      if (!response.ok) throw Error();
      const { drafts }: { drafts: Draft[] } = await response.json();
      if (
        !drafts.some(
          (item) =>
            item.id === id &&
            item.status === "approved" &&
            item.revision === revision &&
            item.body === draft.body &&
            item.destination === draft.destination
        )
      ) {
        board.reload();
        return setError("Approval changed. Review the latest version.");
      }
      try {
        await navigator.clipboard.writeText(draft.body);
        setCopy({ revision, manual: false });
      } catch {
        setCopy({ revision, manual: true });
      }
    } catch {
      setError("Couldn’t verify approval. Nothing copied.");
    } finally {
      setBusy(false);
    }
  }

  if (status === "discarded")
    return <small>Draft discarded. Nothing sent.</small>;
  return (
    <div className="draft-card" aria-busy={busy}>
      <div className="draft-heading">
        <b>{draft.title}</b>
        <small aria-live="polite">
          {draftLabels[status]} · v{revision}
        </small>
      </div>
      {(!edit || stale) && (
        <>
          <div className="draft-to">
            To <b>{draft.destination}</b>
          </div>
          <div className="draft-body">{draft.body}</div>
        </>
      )}
      {edit ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void change("edit");
          }}
        >
          <fieldset disabled={busy}>
            {stale && (
              <div role="alert">
                Saved version above. Keep a copy of your changes below before
                cancelling.
              </div>
            )}
            <label>
              To
              <input
                required
                maxLength={200}
                value={edit.destination}
                onChange={(e) =>
                  setEdit({ ...edit, destination: e.target.value })
                }
              />
            </label>
            <label>
              Message
              <textarea
                required
                rows={6}
                maxLength={3000}
                value={edit.body}
                onChange={(e) => setEdit({ ...edit, body: e.target.value })}
              />
            </label>
            <small>Saving changes clears any approval.</small>
            <div className="buttons">
              <button
                className="primary"
                disabled={
                  disabled ||
                  stale ||
                  !edit.body.trim() ||
                  !edit.destination.trim() ||
                  (edit.destination === draft.destination &&
                    edit.body === draft.body)
                }
              >
                Save draft
              </button>
              <button
                type="button"
                onClick={() => {
                  setEdit(undefined);
                  setError("");
                }}
              >
                Cancel
              </button>
            </div>
          </fieldset>
        </form>
      ) : confirm === revision ? (
        <div className="buttons">
          <button
            className="danger"
            disabled={disabled}
            onClick={() => change("discard")}
          >
            Discard this draft
          </button>
          <button disabled={busy} onClick={() => setConfirm(undefined)}>
            Keep draft
          </button>
        </div>
      ) : (
        ["draft", "awaiting-approval", "approved"].includes(status) && (
          <>
            <div className="buttons">
              {status === "approved" ? (
                <button
                  className="primary"
                  disabled={disabled}
                  onClick={copyMessage}
                >
                  <Copy />
                  Copy message
                </button>
              ) : status === "draft" ? (
                <button
                  className="primary"
                  disabled={disabled}
                  onClick={() => change("review")}
                >
                  Review version
                </button>
              ) : (
                <button
                  className="primary"
                  disabled={disabled}
                  onClick={() => change("approve")}
                >
                  Approve for copy
                </button>
              )}
              <button
                disabled={disabled}
                onClick={() => {
                  setEdit(draft);
                  setCopy(undefined);
                  setError("");
                }}
              >
                Edit
              </button>
              <button
                className="danger"
                disabled={disabled}
                onClick={() => setConfirm(revision)}
              >
                Discard
              </button>
            </div>
            <small>Only the message is copied. You send it yourself.</small>
            {copy?.revision === revision &&
              (copy.manual ? (
                <label>
                  Clipboard unavailable. Copy the selected text manually.
                  <textarea
                    readOnly
                    autoFocus
                    onFocus={(e) => e.target.select()}
                    value={draft.body}
                  />
                </label>
              ) : (
                <small role="status">Copied. Nothing sent.</small>
              ))}
          </>
        )
      )}
      {error && <div role="alert">{error}</div>}
    </div>
  );
}

export function DraftQueue(props: OwnerView) {
  const board = useDrafts(props, "today");
  const [selected, setSelected] = useState<string>();
  const drafts = board.records?.filter((row) => row.status !== "discarded");
  if (!drafts?.length) return board.error;
  const current = drafts.find((row) => row.id === selected) ?? drafts[0];
  return (
    <section aria-label="Drafts">
      <h2>Drafts · {drafts.length}</h2>
      {board.error}
      <div className="draft-queue">
        <div>
          {drafts.map((row) => (
            <button
              key={row.id}
              aria-pressed={row === current}
              onClick={() => setSelected(row.id)}
            >
              <FileText />
              <span>
                {row.title}
                <small>
                  {board.edits[row.id] ? "Editing" : draftLabels[row.status]} ·
                  v{row.revision}
                </small>
              </span>
            </button>
          ))}
        </div>
        <DraftCard key={current.id} draft={current} board={board} />
      </div>
    </section>
  );
}

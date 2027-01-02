import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Bookmark, Pencil, Plus, Trash2 } from "lucide-react";
import type { Memory } from "../src/memory.ts";
import { readOwnerData } from "./use-workspace.ts";
import "./memory.css";

type Draft = {
  commandId: string;
  action: "add" | "edit" | "forget";
  id: string;
  text: string;
  revision: number;
};
const retention =
  "Forgetting removes the preference from active Memory. It doesn’t erase earlier conversations or copies already held by providers.";

export function MemoryPage({
  refreshId,
  denied,
}: {
  refreshId: number;
  denied: (response: Response) => boolean;
}) {
  const [memory, setMemory] = useState<Memory>();
  const [draft, setDraft] = useState<Draft>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const opener = useRef<HTMLElement | null>(null);

  function accept(next: Memory) {
    if (
      !Number.isSafeInteger(next?.revision) ||
      !Array.isArray(next.preferences)
    )
      throw Error();
    setMemory((previous) =>
      previous && previous.revision > next.revision ? previous : next
    );
    setFailed(false);
  }

  useEffect(
    () => readOwnerData("/api/memory", denied, accept, () => setFailed(true)),
    [refreshId, retry, denied]
  );

  const current = memory?.preferences.find((item) => item.id === draft?.id);
  const stale = draft && memory && draft.revision !== memory.revision;
  const forgetting = draft?.action === "forget";
  const full = memory && memory.preferences.length >= 100;

  function start(
    action: Draft["action"],
    item: Memory["preferences"][number] = { id: crypto.randomUUID(), text: "" }
  ) {
    if (!memory) return;
    if (!draft && document.activeElement instanceof HTMLElement)
      opener.current = document.activeElement;
    setNotice("");
    setError("");
    setDraft({
      commandId: crypto.randomUUID(),
      action,
      ...item,
      revision: memory.revision,
    });
  }

  function reviewDraft() {
    if (draft && memory)
      setDraft({
        ...draft,
        commandId: crypto.randomUUID(),
        revision: memory.revision,
      });
  }

  async function save() {
    if (!draft || saving || stale) return;
    setSaving(true);
    setError("");
    try {
      const { action, id, revision, text, commandId } = draft;
      const response = await fetch("/api/memory", {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commandId,
          action,
          id,
          revision,
          text: forgetting ? undefined : text.trim(),
        }),
      });
      if (denied(response)) return;
      if (response.status === 400)
        return setError(
          "Check the preference and refresh Memory before trying again."
        );
      if (!response.ok && response.status !== 409) throw Error();
      const next: Memory = await response.json();
      accept(next);
      if (response.status === 409) return;
      setDraft(undefined);
      setNotice(
        next.revision > revision + 1
          ? "Change confirmed. Memory has changed again since then."
          : forgetting
            ? "Preference forgotten."
            : action === "add"
              ? "Preference saved."
              : "Preference updated."
      );
    } catch {
      setError(
        "Could not confirm the change. Retry to check the saved version."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="memory">
      <a className="back" href="#more">
        ‹ More
      </a>
      <div className="heading">
        <h1>Memory</h1>
        <button
          className="primary"
          disabled={!memory || full || failed}
          onClick={() => start("add")}
        >
          <Plus />
          Add preference
        </button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {failed && (
        <div role="alert">
          Could not load Memory. {memory && "Showing the last saved list."}
          <button onClick={() => setRetry((n) => n + 1)}>Retry</button>
        </div>
      )}
      <div className="columns">
        <section aria-label="Saved preferences">
          {!memory && !failed && <p role="status">Loading preferences…</p>}
          {memory && (
            <>
              <h2>
                Saved preferences{" "}
                <small>{memory.preferences.length} of 100</small>
              </h2>
              {full && <p>Forget a preference to make room for another.</p>}
              {!memory.preferences.length && (
                <div className="empty">
                  <Bookmark />
                  <h2>No preferences yet</h2>
                  <p>Save a detail you want to keep across devices.</p>
                </div>
              )}
              {memory.preferences.map((item) => (
                <article className="panel" key={item.id}>
                  <p>{item.text}</p>
                  <div className="buttons">
                    <button
                      disabled={failed}
                      onClick={() => start("edit", item)}
                    >
                      <Pencil />
                      Edit
                    </button>
                    <button
                      disabled={failed}
                      onClick={() => start("forget", item)}
                    >
                      <Trash2 />
                      Forget
                    </button>
                  </div>
                </article>
              ))}
            </>
          )}
        </section>
        <aside className="panel">
          <h2>What Pi remembers</h2>
          <p>
            Only preferences you save here appear in Memory. Chat doesn’t add
            them automatically or send them to the model.
          </p>
          <p>{retention}</p>
        </aside>
      </div>
      {draft && memory && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open && !saving) setDraft(undefined);
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="overlay" />
            <Dialog.Content
              className="dialog panel"
              aria-describedby={undefined}
              onPointerDownOutside={(e) => e.preventDefault()}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                opener.current?.focus();
              }}
            >
              <Dialog.Title>
                {forgetting
                  ? "Forget this preference?"
                  : draft.action === "edit"
                    ? "Edit preference"
                    : "Add preference"}
              </Dialog.Title>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void save();
                }}
              >
                <fieldset disabled={saving}>
                  {forgetting ? (
                    <>
                      <strong>{draft.text}</strong>
                      <p>{retention}</p>
                    </>
                  ) : (
                    <label>
                      Preference
                      <textarea
                        required
                        maxLength={500}
                        rows={4}
                        value={draft.text}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            commandId: crypto.randomUUID(),
                            text: event.target.value,
                          })
                        }
                      />
                      <small>{draft.text.length} / 500</small>
                    </label>
                  )}
                  {error && <p role="alert">{error}</p>}
                  {stale && (
                    <div className="conflict" role="alert">
                      Memory changed on another device or during a previous
                      save.
                      {current ? (
                        <p>Saved now: {current.text}</p>
                      ) : (
                        draft.action !== "add" && (
                          <p>This preference was forgotten.</p>
                        )
                      )}
                      {draft.action === "add"
                        ? !current &&
                          !full && (
                            <button type="button" onClick={reviewDraft}>
                              Review my addition
                            </button>
                          )
                        : current && (
                            <>
                              <button
                                type="button"
                                onClick={() => start(draft.action, current)}
                              >
                                Load saved version
                              </button>
                              {!forgetting && (
                                <button type="button" onClick={reviewDraft}>
                                  Keep my draft for review
                                </button>
                              )}
                            </>
                          )}
                    </div>
                  )}
                  <footer>
                    <Dialog.Close type="button">Cancel</Dialog.Close>
                    {!stale && (
                      <button className="primary" disabled={!draft.text.trim()}>
                        {saving
                          ? "Saving…"
                          : forgetting
                            ? "Forget preference"
                            : "Save preference"}
                      </button>
                    )}
                  </footer>
                </fieldset>
              </form>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </div>
  );
}

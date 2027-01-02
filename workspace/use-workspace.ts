import { useCallback, useEffect, useRef, useState } from "react";
import type { Workspace } from "../src/workspace.ts";

async function loadOwnerData<T>(
  url: string,
  signal: AbortSignal,
  denied: (response: Response) => boolean,
  accept: (data: T) => void,
  failed: () => void
) {
  try {
    const response = await fetch(url, {
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (signal.aborted || denied(response)) return;
    if (!response.ok) throw Error();
    const data = await response.json();
    if (!signal.aborted) accept(data);
  } catch {
    if (!signal.aborted) failed();
  }
}

export function readOwnerData<T>(
  url: string,
  denied: (response: Response) => boolean,
  accept: (data: T) => void,
  failed: () => void
) {
  const controller = new AbortController();
  void loadOwnerData(url, controller.signal, denied, accept, failed);
  return () => controller.abort();
}

export function localDateKey(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function useWorkspace(onDenied: () => void) {
  const [data, setData] = useState<Workspace>();
  const [error, setError] = useState("");
  const [accessDenied, setAccessDenied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshId, setRefreshId] = useState(0);
  const [today, setToday] = useState(() => localDateKey(new Date()));
  const read = useRef<AbortController | null>(null);

  const denied = useCallback(
    (response: Response) => {
      if (
        response.type !== "opaqueredirect" &&
        ![401, 403].includes(response.status)
      )
        return false;
      read.current?.abort();
      setLoading(false);
      setAccessDenied(true);
      onDenied();
      setData(undefined);
      setError(response.status === 403 ? "Access denied" : "Sign-in required");
      return true;
    },
    [onDenied]
  );

  const refresh = useCallback(async () => {
    read.current?.abort();
    const controller = (read.current = new AbortController());
    setRefreshId((id) => id + 1);
    setLoading(true);
    setToday(localDateKey(new Date()));
    await loadOwnerData<Workspace>(
      "/api/workspace",
      controller.signal,
      denied,
      (state) => {
        if (!Array.isArray(state?.tasks) || !Array.isArray(state?.projects))
          throw Error();
        setData(state);
        setAccessDenied(false);
        setError("");
      },
      () => setError("Could not refresh your workspace.")
    );
    if (!controller.signal.aborted) setLoading(false);
  }, [denied]);

  useEffect(() => {
    const clock = setInterval(() => setToday(localDateKey(new Date())), 30000);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    void refresh();
    return () => {
      clearInterval(clock);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      read.current?.abort();
    };
  }, [refresh]);

  return {
    data,
    error,
    loading,
    today,
    refresh,
    refreshId,
    denied,
    accessDenied,
  };
}

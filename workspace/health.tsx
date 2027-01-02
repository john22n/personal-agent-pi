import { useEffect, useState } from "react";
import type { HealthReport, Reason } from "../src/health.ts";
import { readOwnerData } from "./use-workspace.ts";

const services = {
  app: "Application",
  storage: "Storage",
  model: "AI model",
  nba: "NBA scores",
  nfl: "NFL scores",
} as const;
const reasons: Record<Reason, string> = {
  auth: "Authentication failed",
  quota: "Quota exhausted",
  "rate-limit": "Rate limited",
  transport: "Connection failed",
  server: "Server error",
  invalid: "Invalid response",
  request: "Request rejected",
};
type Service = keyof HealthReport["services"];
const keys = Object.keys(services) as Service[];

function age(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 120) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function HealthPanel({
  refreshId,
  denied,
}: {
  refreshId: number;
  denied: (response: Response) => boolean;
}) {
  const [snapshot, setSnapshot] = useState<{
    report: HealthReport;
    received: number;
  }>();
  const [lost, setLost] = useState(!navigator.onLine);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    let cancel: (() => void) | undefined;
    function offline() {
      cancel?.();
      setLost(true);
    }
    function refresh() {
      cancel?.();
      if (!navigator.onLine) return offline();
      cancel = readOwnerData<HealthReport>(
        "/api/workspace?health",
        denied,
        (report) => {
          if (
            !Number.isFinite(report.now) ||
            !Number.isFinite(report.since) ||
            keys.some((key) => {
              const { at, successAt, durationMs, reason, successes, total } =
                report.services[key];
              return (
                !Number.isSafeInteger(total) ||
                !Number.isSafeInteger(successes) ||
                successes < 0 ||
                successes > total ||
                (successAt !== null &&
                  (!Number.isFinite(successAt) ||
                    at === null ||
                    successAt > at)) ||
                (reason !== null && !Object.hasOwn(reasons, reason)) ||
                (at === null
                  ? durationMs !== null || reason !== null || total !== 0
                  : !Number.isFinite(at) ||
                    at > report.now ||
                    !Number.isFinite(durationMs) ||
                    (reason === null && successAt !== at))
              );
            })
          )
            throw Error();
          const received = Date.now();
          setClock(received);
          setSnapshot({ report, received });
          setLost(false);
        },
        offline
      );
    }
    refresh();
    const poll = setInterval(refresh, 30000);
    const tick = setInterval(() => setClock(Date.now()), 1000);
    window.addEventListener("offline", offline);
    return () => {
      cancel?.();
      clearInterval(poll);
      clearInterval(tick);
      window.removeEventListener("offline", offline);
    };
  }, [refreshId, denied]);

  const elapsed = snapshot ? Math.max(0, clock - snapshot.received) : 0;
  const unreachable = lost || elapsed >= 45000;
  return (
    <section className="panel health" aria-label="API health">
      <h2>API health</h2>
      {unreachable ? (
        <p role="alert">
          App unreachable.
          {snapshot &&
            ` Last snapshot ${age(elapsed)}. Statuses may have changed.`}
        </p>
      ) : !snapshot ? (
        <p role="status">Loading observations…</p>
      ) : null}
      {snapshot && (
        <>
          <small>
            Successful / observed requests · Up to 7 days, not uptime. Runner
            started {new Date(snapshot.report.since).toLocaleString()}.
          </small>
          <dl>
            {keys.map((key) => {
              const { at, successAt, durationMs, total, successes, reason } =
                snapshot.report.services[key];
              const now = snapshot.report.now + elapsed;
              const windowMs = key === "nba" || key === "nfl" ? 90000 : 900000;
              let status = "Unknown";
              if (at !== null) {
                if (unreachable || now - at >= windowMs) status = "Stale";
                else if (reason === null) status = "Healthy";
                else
                  status =
                    successAt !== null && now - successAt < windowMs
                      ? "Degraded"
                      : "Unavailable";
              }
              return (
                <div key={key}>
                  <dt>{services[key]}</dt>
                  <dd data-state={status}>{status}</dd>
                  <dd>
                    {at === null ? (
                      "No observations"
                    ) : (
                      <>
                        {age(now - at)} · {durationMs} ms
                        {reason && (
                          <small>
                            {reasons[reason]} ·{" "}
                            {successAt === null
                              ? "No success recorded"
                              : `Last success ${age(now - successAt)}`}
                          </small>
                        )}
                      </>
                    )}
                  </dd>
                  <dd>
                    {total
                      ? `${successes.toLocaleString()} / ${total.toLocaleString()}`
                      : "No samples"}
                  </dd>
                </div>
              );
            })}
          </dl>
          <small>
            Scores go stale after 90 seconds. Other services go stale after 15
            minutes. Refreshing this panel doesn’t contact providers.
          </small>
        </>
      )}
    </section>
  );
}

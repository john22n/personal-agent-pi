const reasons = [
  "auth",
  "quota",
  "rate-limit",
  "transport",
  "server",
  "invalid",
  "request",
] as const;
export type Reason = (typeof reasons)[number];
type Service = "app" | "storage" | "model" | "nba" | "nfl";
type Counts = { total: number; successes: number };
type HourlyCounts = Counts & { hour: number };
type Summary = Counts & {
  at: number | null;
  successAt: number | null;
  durationMs: number | null;
  reason: Reason | null;
};
export type HealthReport = {
  now: number;
  since: number;
  services: Record<Service, Summary>;
};

export function httpReason(status: number): Reason {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 429) return "rate-limit";
  return status >= 500 ? "server" : "request";
}

const hours = 168;
const utcHour = (at: number) => Math.floor(at / 3_600_000);

export class Health {
  private readonly since = Date.now();
  private readonly latest = new Map<Service, Omit<Summary, keyof Counts>>();
  private readonly counts = new Map<Service, Map<number, HourlyCounts>>();

  league(service: "nba" | "nfl", observation: unknown) {
    if (!observation || typeof observation !== "object") return;
    const { at, durationMs, reason } = observation as Partial<Summary>;
    if (
      typeof at !== "number" ||
      !Number.isSafeInteger(at) ||
      at > Date.now() ||
      at <= (this.latest.get(service)?.at ?? 0) ||
      typeof durationMs !== "number" ||
      !Number.isSafeInteger(durationMs) ||
      durationMs < 0 ||
      reason === undefined ||
      (reason !== null && !reasons.includes(reason))
    )
      return;
    this.record(service, durationMs, reason, at);
  }

  record(
    service: Service,
    durationMs: number,
    reason: Reason | null,
    at = Date.now()
  ) {
    this.latest.set(service, {
      at,
      durationMs: Math.round(durationMs),
      reason,
      successAt:
        reason === null ? at : (this.latest.get(service)?.successAt ?? null),
    });
    // A cached league observation may predate this runner. Preserve its age,
    // but only count upstream attempts in this runner's observation period.
    if (at < this.since) return;
    const hour = utcHour(at);
    let ring = this.counts.get(service);
    if (!ring) {
      ring = new Map();
      this.counts.set(service, ring);
    }
    const slot = hour % hours;
    let counts = ring.get(slot);
    if (counts?.hour !== hour) {
      counts = { hour, total: 0, successes: 0 };
      ring.set(slot, counts);
    }
    counts.total++;
    if (reason === null) counts.successes++;
  }

  report(): HealthReport {
    const now = Date.now();
    const current = utcHour(now);
    const summary = (service: Service): Summary => {
      let total = 0,
        successes = 0;
      for (const counts of this.counts.get(service)?.values() ?? []) {
        if (counts.hour <= current - hours || counts.hour > current) continue;
        total += counts.total;
        successes += counts.successes;
      }
      return {
        at: null,
        successAt: null,
        durationMs: null,
        reason: null,
        ...this.latest.get(service),
        total,
        successes,
      };
    };
    return {
      now,
      since: this.since,
      services: {
        app: summary("app"),
        storage: summary("storage"),
        model: summary("model"),
        nba: summary("nba"),
        nfl: summary("nfl"),
      },
    };
  }
}

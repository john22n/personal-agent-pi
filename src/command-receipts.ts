import { HttpError } from './http.ts';

type Receipt = { commandId: string; digest: string };
export type CommandReceipts<T> = { next: number; entries: (Receipt & T)[] };

export function findReceipt<T>(recent: CommandReceipts<T>, commandId: string, digest: string) {
  const prior = recent.entries.find(entry => entry.commandId === commandId);
  if (prior && prior.digest !== digest) throw new HttpError(400);
  return prior;
}

export function recordReceipt<T>(recent: CommandReceipts<T>, receipt: Receipt & T) {
  // Older retries still face the domain's revision check.
  recent.entries[recent.next] = receipt;
  recent.next = (recent.next + 1) % 16;
}

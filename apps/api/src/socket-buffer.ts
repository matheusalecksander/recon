// Order of the job statuses, used to tell which of two states of the same job is newer.
const RANK: Record<string, number> = {
  awaiting_upload: 0,
  queued: 1,
  splitting: 2,
  processing: 3,
  ingested: 4,
  matching: 5,
  reconciled: 6,
  failed: 6,
};
export const isTerminal = (status: string) =>
  status === 'reconciled' || status === 'failed';

interface Progress {
  status: string;
  totals: { sales: number | null; bank: number | null };
  processed: {
    sales: number;
    bank: number;
    invalid: { sales: number; bank: number };
  };
}

// Status first, then the counters (they only ever grow): a larger key is a newer state.
export function progressKey(p: Progress): number {
  const n =
    (p.totals.sales ?? 0) +
    (p.totals.bank ?? 0) +
    p.processed.sales +
    p.processed.bank +
    p.processed.invalid.sales +
    p.processed.invalid.bank;
  return (RANK[p.status] ?? 0) * 1e12 + n;
}

// Holds events while a snapshot is being read, then flushes them. An event held before the
// snapshot can describe a state older than the snapshot (it was committed before the read),
// so `release(floor)` drops those instead of letting them overwrite newer data.
export function createBuffer<T>(send: (e: T) => void, key: (e: T) => number) {
  let held: T[] | null = [];
  return {
    push(e: T) {
      if (held) held.push(e);
      else send(e);
    },
    hold() {
      held ??= [];
    },
    release(floor: number) {
      const pending = held ?? [];
      held = null;
      for (const e of pending) if (key(e) >= floor) send(e);
    },
  };
}

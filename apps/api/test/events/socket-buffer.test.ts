import { expect, test } from 'vitest';
import { createBuffer, progressKey } from '../../src/events/socket-buffer.ts';

const p = (status: string, sales: number) => ({
  status,
  totals: { sales: 10, bank: 10 },
  processed: { sales, bank: 0, invalid: { sales: 0, bank: 0 } },
});

test('progressKey orders by status first, then by counters', () => {
  expect(progressKey(p('processing', 9))).toBeLessThan(
    progressKey(p('ingested', 0)),
  );
  expect(progressKey(p('processing', 3))).toBeLessThan(
    progressKey(p('processing', 4)),
  );
});

test('held events are flushed after the snapshot, minus the ones it already covers', () => {
  const sent: number[] = [];
  const buf = createBuffer<ReturnType<typeof p>>(
    (e) => sent.push(e.processed.sales),
    progressKey,
  );
  buf.push(p('processing', 2)); // older than the snapshot
  buf.push(p('processing', 5)); // same as the snapshot
  buf.push(p('processing', 7)); // newer
  buf.release(progressKey(p('processing', 5)));
  expect(sent).toEqual([5, 7]);
  buf.push(p('processing', 8)); // open: goes straight through
  expect(sent).toEqual([5, 7, 8]);
  buf.hold();
  buf.push(p('processing', 9));
  expect(sent).toEqual([5, 7, 8]);
  buf.release(0);
  expect(sent).toEqual([5, 7, 8, 9]);
});

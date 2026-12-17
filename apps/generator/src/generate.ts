import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  BANK_HEADER,
  type Brand,
  type Contract,
  expectedFeeCents,
  formatMoney,
  type Modality,
  SALE_HEADER,
} from '@recon/core/domain';

export const CONTRACT: Contract = {
  visa: { debit: 99, credit: 249, credit_installments: 299 },
  mastercard: { debit: 99, credit: 259, credit_installments: 309 },
  elo: { debit: 129, credit: 279, credit_installments: 329 },
  amex: { debit: 149, credit: 299, credit_installments: 349 },
};

// Valid CNPJs (check digits verified in the tests).
const MERCHANTS = ['11222333000181', '11444777000161', '06990590000123'];

const DIVERGENCES = [
  'missing_credit',
  'amount_mismatch',
  'fee_above_contract',
  'duplicate_credit',
] as const;
type DivergenceType = (typeof DIVERGENCES)[number];
type InvalidReason = 'invalid_cnpj' | 'impossible_date' | 'net_mismatch';

export interface Options {
  sales: number;
  seed: number;
  out: string;
  errorRate: number;
  invalidRate: number;
}

interface Credit {
  date: string;
  description: string;
  document: string;
  amount: number;
}

// Seeded PRNG, so the same seed always produces the same bytes.
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EPOCH_2026 = Date.UTC(2026, 0, 1) / 86400000;
const day = (n: number) => new Date(n * 86400000).toISOString().slice(0, 10);
// The statement stops here: installments due later get no credit yet and are "pending".
const STATEMENT_END = day(EPOCH_2026 + 270);

export async function generate(opts: Options) {
  const rng = mulberry32(opts.seed);
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const weighted = <T>(items: readonly (readonly [T, number])[]): T => {
    let r = rng() * items.reduce((s, [, w]) => s + w, 0);
    for (const [item, w] of items) {
      r -= w;
      if (r < 0) return item;
    }
    return items[0]?.[0] as T;
  };

  const credits: Credit[] = [];
  // Planted divergences in generation order. Those that need a credit (or its absence) are
  // confirmed once the statement's last date is known: see `cutoff` below.
  const plantedAll: {
    type: DivergenceType;
    nsu: string;
    installment: number;
    payDate: string;
    paid: boolean;
  }[] = [];
  const unpaid: { payDate: string; net: number }[] = [];
  const invalidRows: {
    file: 'sales.csv';
    line: number;
    reason: InvalidReason;
  }[] = [];

  // Yields chunks of ~1000 lines so the file is streamed, never built as one string.
  function* saleChunks(): Generator<string> {
    let buf = [SALE_HEADER];
    let rows = 0;
    let txn = 0;
    while (rows < opts.sales) {
      txn++;
      const nsu = String(txn).padStart(6, '0');
      const brand = weighted<Brand>([
        ['visa', 45],
        ['mastercard', 35],
        ['elo', 12],
        ['amex', 8],
      ]);
      let modality = weighted<Modality>([
        ['debit', 35],
        ['credit', 40],
        ['credit_installments', 25],
      ]);
      const n =
        modality === 'credit_installments'
          ? Math.min(
              weighted([
                [2, 30],
                [3, 25],
                [4, 10],
                [5, 8],
                [6, 15],
                [10, 7],
                [12, 5],
              ]),
              opts.sales - rows,
            )
          : 1;
      if (n < 2)
        modality = modality === 'credit_installments' ? 'credit' : modality;
      const total = 500 * n + Math.floor(rng() ** 3 * 500000);
      const saleDay = EPOCH_2026 + int(0, 179);
      const authorization = String(int(100000, 999999));
      const cnpj = MERCHANTS[int(0, MERCHANTS.length - 1)] as string;
      const bps = CONTRACT[brand][modality];

      for (let k = 1; k <= n; k++) {
        rows++;
        const line = rows + 1; // header is line 1
        const gross = Math.floor(total / n) + (k === 1 ? total % n : 0);
        let fee = expectedFeeCents(gross, bps);
        let saleDate = day(saleDay);
        let merchant = cnpj;
        let netExtra = 0;
        let planted: DivergenceType | null = null;
        let invalid: InvalidReason | null = null;

        const u = rng();
        if (u < opts.invalidRate) {
          invalid = (
            ['invalid_cnpj', 'impossible_date', 'net_mismatch'] as const
          )[int(0, 2)] as InvalidReason;
        } else if (u < opts.invalidRate + opts.errorRate) {
          planted = DIVERGENCES[int(0, 3)] as DivergenceType;
        }
        // Raised by at least 2 cents so it clears the 1 cent rounding tolerance.
        if (planted === 'fee_above_contract')
          fee += Math.max(2, expectedFeeCents(gross, int(50, 150)));
        const net = gross - fee;

        if (invalid === 'invalid_cnpj')
          merchant = cnpj.slice(0, 13) + ((Number(cnpj[13]) + 1) % 10);
        if (invalid === 'impossible_date')
          saleDate = `${saleDate.slice(0, 4)}-02-30`;
        if (invalid === 'net_mismatch') netExtra = 1;
        if (invalid)
          invalidRows.push({ file: 'sales.csv', line, reason: invalid });

        const payDate = day(saleDay + (modality === 'debit' ? 1 : 30 * k));
        buf.push(
          [
            saleDate,
            nsu,
            authorization,
            brand,
            modality,
            formatMoney(gross),
            formatMoney(fee),
            formatMoney(net + netExtra),
            k,
            n,
            payDate,
            merchant,
          ].join(';'),
        );

        // Rows that fail validation never reach the bank in this dataset (no orphan credits).
        const paid =
          !invalid && planted !== 'missing_credit' && payDate <= STATEMENT_END;
        if (!invalid && !paid) unpaid.push({ payDate, net });
        if (paid) {
          let amount = net;
          if (planted === 'amount_mismatch') {
            const delta = int(1, Math.max(1, Math.floor(net * 0.05)));
            amount = rng() < 0.5 || delta >= net ? net + delta : net - delta;
          }
          const credit: Credit = {
            date: payDate,
            description: `CRED ${brand.toUpperCase()} ${modality === 'debit' ? 'DEBITO' : 'CREDITO'}`,
            document: `${nsu}-${k}`,
            amount,
          };
          credits.push(credit);
          if (planted === 'duplicate_credit') credits.push(credit);
        }
        if (planted)
          plantedAll.push({
            type: planted,
            nsu,
            installment: k,
            payDate,
            paid,
          });
      }
      if (buf.length >= 1000 || rows >= opts.sales) {
        yield `${buf.join('\n')}\n`;
        buf = [];
      }
    }
  }

  function* bankChunks(): Generator<string> {
    // Stable sort: credits of the same day keep their generation order.
    credits.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    let balance = 0;
    let buf = [BANK_HEADER];
    for (const c of credits) {
      balance += c.amount;
      buf.push(
        [
          c.date,
          c.description,
          c.document,
          formatMoney(c.amount),
          formatMoney(balance),
        ].join(';'),
      );
      if (buf.length >= 1000) {
        yield `${buf.join('\n')}\n`;
        buf = [];
      }
    }
    if (buf.length > 0) yield `${buf.join('\n')}\n`;
  }

  await mkdir(opts.out, { recursive: true });
  await pipeline(
    Readable.from(saleChunks()),
    createWriteStream(`${opts.out}/sales.csv`),
  );
  await pipeline(
    Readable.from(bankChunks()),
    createWriteStream(`${opts.out}/bank.csv`),
  );
  await writeFile(
    `${opts.out}/contract.json`,
    `${JSON.stringify(CONTRACT, null, 2)}\n`,
  );

  // Reconciliation's cutoff is the last statement date. A planted missing credit due after it is
  // only pending; a mismatch or duplicate planted on an unpaid row never happened.
  const cutoff =
    credits
      .map((c) => c.date)
      .sort()
      .at(-1) ?? '';
  const divergences = plantedAll
    .filter((d) =>
      d.type === 'fee_above_contract'
        ? true
        : d.type === 'missing_credit'
          ? d.payDate <= cutoff
          : d.paid,
    )
    .map(({ type, nsu, installment }) => ({ type, nsu, installment }));
  const pendingRows = unpaid.filter((u) => u.payDate > cutoff);
  const pending = {
    count: pendingRows.length,
    cents: pendingRows.reduce((sum, u) => sum + u.net, 0),
  };

  const counts: Record<string, number> = {};
  for (const t of [
    ...DIVERGENCES,
    'invalid_cnpj',
    'impossible_date',
    'net_mismatch',
  ])
    counts[t] = 0;
  for (const d of divergences) counts[d.type] = (counts[d.type] ?? 0) + 1;
  for (const r of invalidRows) counts[r.reason] = (counts[r.reason] ?? 0) + 1;
  const expected = {
    seed: opts.seed,
    sales: opts.sales,
    cutoffDate: cutoff || null,
    pending,
    counts,
    divergences,
    invalidRows,
  };
  await writeFile(
    `${opts.out}/expected.json`,
    `${JSON.stringify(expected, null, 2)}\n`,
  );
  return expected;
}

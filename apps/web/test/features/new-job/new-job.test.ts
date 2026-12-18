import { describe, expect, it } from 'vitest';
import {
  BANK_COLUMNS,
  countFilledFees,
  emptyFees,
  feesFromContract,
  feesToContract,
  formatBps,
  formatProgress,
  formatSize,
  inspectCsv,
  parsePercent,
  previewSales,
  SALE_COLUMNS,
  startBlocker,
} from '../../../src/features/new-job/new-job.ts';

const SALE_HEADER = SALE_COLUMNS.join(';');
const BANK_HEADER = BANK_COLUMNS.join(';');
const SALE_ROW =
  '2026-10-01;004701102;257332;visa;credit_installments;3102,42;80,35;3022,07;2;3;2026-11-01;11444777000161';

describe('inspectCsv', () => {
  it('accepts the exact header, counts rows and returns the first ones', () => {
    const rows = Array.from({ length: 7 }, () => SALE_ROW);
    const r = inspectCsv(`${SALE_HEADER}\n${rows.join('\n')}\n`, SALE_COLUMNS);
    expect(r).toMatchObject({ ok: true, rows: 7, columns: 12 });
    expect(r.ok && r.preview).toHaveLength(5);
  });

  it('counts the last line without a final newline', () => {
    expect(
      inspectCsv(`${BANK_HEADER}\na;b;c;d;e\nf;g;h;i;j`, BANK_COLUMNS),
    ).toMatchObject({
      ok: true,
      rows: 2,
    });
  });

  it('accepts CRLF line endings, like the worker (readline drops the \\r)', () => {
    const r = inspectCsv(`${BANK_HEADER}\r\na;b;c;d;e\r\n`, BANK_COLUMNS);
    expect(r).toMatchObject({
      ok: true,
      rows: 1,
      preview: [['a', 'b', 'c', 'd', 'e']],
    });
  });

  it('rejects a BOM, like the worker (the first column name would not match)', () => {
    const r = inspectCsv(`\uFEFF${BANK_HEADER}\na;b;c;d;e\n`, BANK_COLUMNS);
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('BOM') });
  });

  it('rejects the right columns in the wrong order', () => {
    const swapped = ['description', 'date', ...BANK_COLUMNS.slice(2)].join(';');
    expect(inspectCsv(`${swapped}\na;b;c;d;e\n`, BANK_COLUMNS)).toEqual({
      ok: false,
      reason: 'Colunas fora de ordem',
    });
  });

  it('names missing and unexpected columns', () => {
    const r = inspectCsv(
      'date;description;document;amount;total\nx\n',
      BANK_COLUMNS,
    );
    expect(r).toEqual({
      ok: false,
      reason: 'Faltam colunas: balance. Coluna inesperada: total',
    });
  });

  it('shortens long lists: a bank file in the sales slot', () => {
    const r = inspectCsv(`${BANK_HEADER}\na;b;c;d;e\n`, SALE_COLUMNS);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain('e mais 9');
  });

  it('rejects an empty file and a header-only file', () => {
    expect(inspectCsv('', SALE_COLUMNS)).toEqual({
      ok: false,
      reason: 'Arquivo vazio',
    });
    expect(inspectCsv(`${SALE_HEADER}\n`, SALE_COLUMNS)).toEqual({
      ok: false,
      reason: 'Arquivo sem linhas de dados',
    });
    expect(inspectCsv(SALE_HEADER, SALE_COLUMNS).ok).toBe(false);
  });
});

describe('previewSales', () => {
  it('formats date, names, money and installment', () => {
    expect(previewSales([SALE_ROW.split(';')])).toEqual([
      {
        date: '01/10/2026',
        nsu: '004701102',
        brand: 'Visa',
        modality: 'Parcelado',
        gross: 'R$ 3.102,42',
        fee: 'R$ 80,35',
        net: 'R$ 3.022,07',
        installment: '2/3',
      },
    ]);
  });

  it('shows unknown values as they came and survives short rows', () => {
    const [r] = previewSales([['oops', '1']]);
    expect(r).toMatchObject({
      date: 'oops',
      nsu: '1',
      brand: '',
      gross: '',
      installment: '/',
    });
    expect(
      previewSales([['x', 'y', 'z', 'diners', 'pix', '1.5']])[0],
    ).toMatchObject({
      brand: 'diners',
      modality: 'pix',
      gross: '1.5',
    });
  });
});

describe('parsePercent', () => {
  it.each([
    ['2,49', 249],
    ['1', 100],
    ['0,5', 50],
    ['0', 0],
    ['100', 10_000],
    ['100,00', 10_000],
    [' 3,5 ', 350],
    ['0,05', 5],
    ['2,10', 210],
  ])('%s -> %i bps', (text, bps) => {
    expect(parsePercent(text)).toBe(bps);
  });

  it.each([
    '',
    ' ',
    'abc',
    '100,01',
    '101',
    '1,234',
    '2.49',
    '-1',
    '-0,5',
    '1,',
    ',5',
    '1e2',
    '1000',
    '2,4,9',
  ])('rejects "%s"', (text) => {
    expect(parsePercent(text)).toBeNull();
  });

  it('has no float error on values like 1,15 and 4,35', () => {
    expect(parsePercent('1,15')).toBe(115);
    expect(parsePercent('4,35')).toBe(435);
  });
});

describe('formatBps', () => {
  it('always shows two decimals and round-trips with parsePercent', () => {
    expect(formatBps(249)).toBe('2,49');
    expect(formatBps(100)).toBe('1,00');
    expect(formatBps(5)).toBe('0,05');
    expect(formatBps(10_000)).toBe('100,00');
    for (const bps of [0, 5, 50, 99, 249, 9999, 10_000])
      expect(parsePercent(formatBps(bps))).toBe(bps);
  });
});

const fullContract = () => ({
  visa: { debit: 99, credit: 249, credit_installments: 299 },
  mastercard: { debit: 99, credit: 259, credit_installments: 309 },
  elo: { debit: 139, credit: 279, credit_installments: 329 },
  amex: { debit: 199, credit: 319, credit_installments: 359 },
});

describe('fees <-> contract', () => {
  it('converts a contract to texts and back', () => {
    const fees = feesFromContract(fullContract());
    expect(fees?.visa).toEqual({
      debit: '0,99',
      credit: '2,49',
      credit_installments: '2,99',
    });
    expect(fees && feesToContract(fees)).toEqual(fullContract());
  });

  it('ignores extra keys', () => {
    expect(
      feesFromContract({ ...fullContract(), diners: { debit: 1 } }),
    ).not.toBeNull();
  });

  it.each([
    ['null', null],
    ['not an object', 'x'],
    ['a missing brand', { visa: fullContract().visa }],
    [
      'a missing modality',
      { ...fullContract(), amex: { debit: 1, credit: 2 } },
    ],
    [
      'a fractional value',
      { ...fullContract(), elo: { ...fullContract().elo, debit: 1.5 } },
    ],
    [
      'a value above 10000',
      { ...fullContract(), elo: { ...fullContract().elo, debit: 10_001 } },
    ],
    [
      'a negative value',
      { ...fullContract(), elo: { ...fullContract().elo, debit: -1 } },
    ],
    [
      'a string value',
      { ...fullContract(), elo: { ...fullContract().elo, debit: '99' } },
    ],
  ])('rejects %s', (_name, value) => {
    expect(feesFromContract(value)).toBeNull();
  });

  it('is incomplete while any cell is empty or invalid', () => {
    const fees = feesFromContract(fullContract()) ?? emptyFees();
    expect(countFilledFees(fees)).toBe(12);
    expect(countFilledFees(emptyFees())).toBe(0);
    expect(feesToContract(emptyFees())).toBeNull();
    fees.elo.credit = '2.79';
    expect(countFilledFees(fees)).toBe(11);
    expect(feesToContract(fees)).toBeNull();
  });
});

describe('sizes', () => {
  it('formats bytes, KB and MB with a decimal comma', () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1536)).toBe('1,5 KB');
    expect(formatSize(8_808_038)).toBe('8,4 MB');
  });

  it('formats progress in the unit of the total', () => {
    expect(formatProgress(4_300_000, 6_900_000)).toBe('4,1 de 6,6 MB');
    expect(formatProgress(512, 2048)).toBe('0,5 de 2,0 KB');
  });
});

describe('startBlocker', () => {
  const ok = { sales: 'ok', bank: 'ok', fees: true } as const;
  it('is null when everything is ready', () => {
    expect(startBlocker(ok)).toBeNull();
  });
  it('names the first thing missing', () => {
    expect(startBlocker({ ...ok, bank: 'missing' })).toBe(
      'Escolha o extrato para continuar.',
    );
    expect(startBlocker({ ...ok, sales: 'missing', bank: 'missing' })).toBe(
      'Escolha as vendas para continuar.',
    );
    expect(startBlocker({ ...ok, sales: 'invalid' })).toContain('vendas');
    expect(startBlocker({ ...ok, fees: false })).toContain('12 taxas');
  });
});

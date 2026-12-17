import { describe, expect, it } from 'vitest';
import {
  type Contract,
  checkFee,
  formatMoney,
  isRealDate,
  isValidCnpj,
  parseBankRow,
  parseMoney,
  parseSaleRow,
} from '../src/domain/index.ts';

describe('money', () => {
  it('parses and formats without float', () => {
    expect(parseMoney('1234,56')).toBe(123456);
    expect(parseMoney('0,05')).toBe(5);
    expect(parseMoney('19,99')).toBe(1999);
    expect(formatMoney(123456)).toBe('1234,56');
    expect(formatMoney(5)).toBe('0,05');
    expect(formatMoney(0)).toBe('0,00');
  });

  it('rejects invalid formats', () => {
    for (const bad of [
      '',
      '12',
      '12,5',
      '12,345',
      '1.234,56',
      '12.34',
      '-1,00',
      ' 1,00',
      '01,00',
      '1e3,00',
      'abc',
    ]) {
      expect(parseMoney(bad), bad).toBeNull();
    }
    expect(parseMoney('99999999999999999,99')).toBeNull(); // beyond safe integer
    expect(() => formatMoney(1.5)).toThrow(RangeError);
    expect(() => formatMoney(-1)).toThrow(RangeError);
  });

  it('round-trips', () => {
    for (const c of [0, 1, 99, 100, 101, 987654321])
      expect(parseMoney(formatMoney(c))).toBe(c);
  });
});

describe('cnpj', () => {
  it('accepts valid ones, masked or not', () => {
    for (const ok of [
      '11222333000181',
      '11.222.333/0001-81',
      '11444777000161',
      '12.345.678/0001-95',
      '06990590000123',
    ]) {
      expect(isValidCnpj(ok), ok).toBe(true);
    }
  });

  it('rejects invalid ones', () => {
    for (const bad of [
      '11222333000180',
      '12345678000196',
      '00000000000000',
      '11111111111111',
      '1122233300018',
      '112223330001811',
      'abcdefghijklmn',
      '',
    ]) {
      expect(isValidCnpj(bad), bad).toBe(false);
    }
  });
});

describe('dates', () => {
  it('accepts only real dates', () => {
    expect(isRealDate('2026-02-28')).toBe(true);
    expect(isRealDate('2028-02-29')).toBe(true);
    expect(isRealDate('2026-02-30')).toBe(false);
    expect(isRealDate('2026-13-01')).toBe(false);
    expect(isRealDate('2026-2-1')).toBe(false);
  });
});

const goodSale =
  '2026-03-10;004512;123456;visa;credit_installments;100,00;2,99;97,01;2;3;2026-05-09;11222333000181'.split(
    ';',
  );
const sale = (patch: Record<number, string>) =>
  goodSale.map((v, i) => patch[i] ?? v);

describe('parseSaleRow', () => {
  it('parses a valid row', () => {
    const r = parseSaleRow(goodSale, 2);
    expect(r).toEqual({
      ok: true,
      value: {
        saleDate: '2026-03-10',
        nsu: '004512',
        authorization: '123456',
        brand: 'visa',
        modality: 'credit_installments',
        grossCents: 10000,
        feeCents: 299,
        netCents: 9701,
        installment: 2,
        installments: 3,
        expectedPaymentDate: '2026-05-09',
        merchantCnpj: '11222333000181',
      },
    });
  });

  const cases: [string, Record<number, string>, string][] = [
    ['empty authorization', { 2: '' }, 'authorization is required'],
    ['bad nsu', { 1: 'x1' }, 'nsu must be'],
    ['bad brand', { 3: 'diners' }, 'brand must be one of'],
    ['bad modality', { 4: 'pix' }, 'modality must be one of'],
    [
      'impossible sale date',
      { 0: '2026-02-30' },
      'sale_date must be a real date',
    ],
    [
      'impossible payment date',
      { 10: '2026-13-01' },
      'expected_payment_date must be a real date',
    ],
    ['bad cnpj', { 11: '11222333000180' }, 'not a valid CNPJ'],
    ['bad amount', { 5: '100.00' }, 'gross_amount must be an amount'],
    [
      'zero gross',
      { 5: '0,00', 6: '0,00', 7: '0,00' },
      'gross_amount must be greater than 0',
    ],
    [
      'zero net',
      { 6: '100,00', 7: '0,00' },
      'net_amount must be greater than 0',
    ],
    [
      'net mismatch',
      { 7: '97,02' },
      'net_amount must equal gross_amount - fee_amount',
    ],
    [
      'installment above installments',
      { 8: '4' },
      'installment must not exceed installments',
    ],
    [
      'installments above 12',
      { 9: '13' },
      'installments must be an integer from 1 to 12',
    ],
    [
      'installment zero',
      { 8: '0' },
      'installment must be an integer from 1 to 12',
    ],
    [
      'installments=1 for credit_installments',
      { 8: '1', 9: '1' },
      'at least 2 for credit_installments',
    ],
    [
      'installments>1 for credit',
      { 4: 'credit' },
      'installments must be 1 for credit',
    ],
    [
      'payment before sale',
      { 10: '2026-03-09' },
      'expected_payment_date must not be before sale_date',
    ],
  ];
  for (const [name, patch, msg] of cases) {
    it(`rejects ${name}`, () => {
      const r = parseSaleRow(sale(patch), 7);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.line).toBe(7);
        expect(r.errors.join('|')).toContain(msg);
      }
    });
  }

  it('rejects a wrong field count', () => {
    expect(parseSaleRow(['a'], 3)).toEqual({
      ok: false,
      line: 3,
      errors: ['expected 12 fields, got 1'],
    });
  });

  it('accepts debit with 1/1 and payment on the sale day', () => {
    const r = parseSaleRow(
      sale({ 4: 'debit', 8: '1', 9: '1', 10: '2026-03-10' }),
      2,
    );
    expect(r.ok).toBe(true);
  });
});

describe('parseBankRow', () => {
  const good = [
    '2026-05-09',
    'CRED VISA CREDITO',
    '004512-2',
    '97,01',
    '1000,00',
  ];
  it('parses a valid row', () => {
    expect(parseBankRow(good, 2)).toEqual({
      ok: true,
      value: {
        date: '2026-05-09',
        description: 'CRED VISA CREDITO',
        nsu: '004512',
        installment: 2,
        amountCents: 9701,
        balanceCents: 100000,
      },
    });
  });

  const cases: [string, string[], string][] = [
    [
      'impossible date',
      ['2026-02-30', ...good.slice(1)],
      'date must be a real date',
    ],
    [
      'empty description',
      [good[0] as string, '', ...good.slice(2)],
      'description is required',
    ],
    [
      'document without installment',
      [good[0] as string, good[1] as string, '004512', ...good.slice(3)],
      'document must be',
    ],
    [
      'installment 0',
      [good[0] as string, good[1] as string, '004512-0', ...good.slice(3)],
      'document must be',
    ],
    [
      'zero amount',
      [...good.slice(0, 3), '0,00', '1,00'],
      'amount must be greater than 0',
    ],
    [
      'bad amount',
      [...good.slice(0, 3), '97.01', '1,00'],
      'amount must be an amount',
    ],
    ['bad balance', [...good.slice(0, 4), 'x'], 'balance must be an amount'],
  ];
  for (const [name, fields, msg] of cases) {
    it(`rejects ${name}`, () => {
      const r = parseBankRow(fields, 9);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.join('|')).toContain(msg);
    });
  }

  it('rejects a wrong field count', () => {
    expect(parseBankRow(good.slice(1), 3).ok).toBe(false);
  });
});

describe('checkFee', () => {
  const contract: Contract = {
    visa: { debit: 99, credit: 249, credit_installments: 299 },
    mastercard: { debit: 99, credit: 259, credit_installments: 309 },
    elo: { debit: 129, credit: 279, credit_installments: 329 },
    amex: { debit: 149, credit: 299, credit_installments: 349 },
  };
  const row = (feeCents: number) => ({
    brand: 'visa' as const,
    modality: 'credit' as const,
    grossCents: 10000,
    feeCents,
  });

  it('reports the effective rate in bps', () => {
    expect(checkFee(row(249), contract)).toMatchObject({
      effectiveBps: 249,
      contractBps: 249,
      aboveContract: false,
    });
  });

  it('tolerates one cent, flags more', () => {
    expect(checkFee(row(250), contract).aboveContract).toBe(false);
    expect(checkFee(row(251), contract).aboveContract).toBe(true);
    expect(checkFee(row(100), contract).aboveContract).toBe(false);
  });
});

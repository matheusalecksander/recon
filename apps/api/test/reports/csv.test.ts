import { expect, test } from 'vitest';
import { csvLine, csvMoney, csvText } from '../../src/reports/csv.ts';

test('text starting with a formula character is neutralised', () => {
  for (const s of ['=1+1', '+1', '-1', '@SUM(A1)', '\tx'])
    expect(csvText(s)).toBe(`'${s}`);
  expect(csvText('000123')).toBe('000123');
  expect(csvText(null)).toBe('');
});

test('separators, quotes and line breaks are quoted', () => {
  expect(csvText('a;b')).toBe('"a;b"');
  expect(csvText('say "hi"')).toBe('"say ""hi"""');
  expect(csvText('a\nb')).toBe('"a\nb"');
  expect(csvText('=a;b')).toBe(`"'=a;b"`);
});

test('amounts use a decimal comma and keep the sign', () => {
  expect(csvMoney(123456)).toBe('1234,56');
  expect(csvMoney(-5)).toBe('-0,05');
  expect(csvMoney(null)).toBe('');
});

test('a row computes the difference with a missing side as zero', () => {
  const base = {
    type: 'missing_credit',
    nsu: '000001',
    installment: 1,
    sales_line: 2,
    bank_line: null,
    sale_date: '2026-05-01',
    brand: 'visa',
    modality: 'credit',
    expected_payment_date: '2026-05-31',
    expected_cents: '3022',
    actual_cents: null,
  };
  expect(csvLine(base)).toBe(
    'missing_credit;000001;1;2;;2026-05-01;visa;credit;2026-05-31;30,22;;-30,22\n',
  );
  expect(
    csvLine({
      ...base,
      type: 'unexpected_credit',
      sales_line: null,
      sale_date: null,
      brand: null,
      modality: null,
      expected_payment_date: null,
      expected_cents: null,
      actual_cents: '100',
    }),
  ).toBe('unexpected_credit;000001;1;;;;;;;;1,00;1,00\n');
});

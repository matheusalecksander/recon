import { parseArgs } from 'node:util';
import { generate } from './generate.ts';

const { values } = parseArgs({
  options: {
    sales: { type: 'string', default: '100000' },
    seed: { type: 'string', default: '42' },
    out: { type: 'string', default: 'data' },
    'error-rate': { type: 'string', default: '0.02' },
    'invalid-rate': { type: 'string', default: '0.002' },
  },
});

const sales = Number(values.sales);
const seed = Number(values.seed);
const errorRate = Number(values['error-rate']);
const invalidRate = Number(values['invalid-rate']);
if (!Number.isInteger(sales) || sales < 1)
  throw new Error('--sales must be a positive integer');
if (!Number.isInteger(seed)) throw new Error('--seed must be an integer');
for (const r of [errorRate, invalidRate]) {
  if (!(r >= 0 && r <= 1))
    throw new Error('--error-rate and --invalid-rate must be between 0 and 1');
}

const expected = await generate({
  sales,
  seed,
  out: values.out,
  errorRate,
  invalidRate,
});
console.log(`wrote ${values.out}/ (${sales} sale rows)`, expected.counts);

import type { Brand, Modality } from './rows.ts';

// Contract fee in basis points (1 bps = 0.01%), per brand and modality.
export type Contract = Record<Brand, Record<Modality, number>>;

// Acquirers round each installment on their own, so one cent of difference is not a breach.
export const FEE_TOLERANCE_CENTS = 1;

export function expectedFeeCents(grossCents: number, bps: number): number {
  return Math.floor((grossCents * bps + 5000) / 10000);
}

export function checkFee(
  row: {
    brand: Brand;
    modality: Modality;
    grossCents: number;
    feeCents: number;
  },
  contract: Contract,
) {
  const contractBps = contract[row.brand][row.modality];
  return {
    effectiveBps: (row.feeCents * 10000) / row.grossCents,
    contractBps,
    aboveContract:
      row.feeCents >
      expectedFeeCents(row.grossCents, contractBps) + FEE_TOLERANCE_CENTS,
  };
}

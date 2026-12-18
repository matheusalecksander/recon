import { brands, type Contract, modalities } from '@recon/core/domain';
import { z } from 'zod';

// Records keyed by an enum require every key, so all brand x modality pairs must be present.
export const contractSchema = z.record(
  z.enum(brands),
  z.record(z.enum(modalities), z.number().int().min(0).max(10_000)),
) satisfies z.ZodType<Contract>;

import type { Job, JobStatus } from '../../lib/api.ts';
import { formatInt } from '../../lib/format.ts';

// Chunk size of the worker's splitter. The API has no per-chunk data, so lots are derived
// from the row counters (the agreed cut): lot n of a file is done once n * LOT_SIZE rows are read.
export const LOT_SIZE = 1000;

export type FileKey = 'sales' | 'bank';
export const FILE_KEYS: FileKey[] = ['sales', 'bank'];
export const FILE_NAMES: Record<FileKey, string> = {
  sales: 'Vendas',
  bank: 'Extrato',
};

export interface FileProgress {
  total: number | null;
  // Rows taken in so far, valid or not: a rejected row is still a row read.
  read: number;
  invalid: number;
  lots: number;
  lotsDone: number;
}

export function fileProgress(job: Job, key: FileKey): FileProgress {
  const total = job.totals[key];
  const invalid = job.processed.invalid[key];
  const read = job.processed[key] + invalid;
  const lots = total === null ? 0 : Math.ceil(total / LOT_SIZE);
  const lotsDone =
    total === null
      ? 0
      : read >= total
        ? lots
        : Math.min(lots, Math.floor(read / LOT_SIZE));
  return { total, read, invalid, lots, lotsDone };
}

export function overall(job: Job) {
  const files = FILE_KEYS.map((k) => fileProgress(job, k));
  const sum = (f: (p: FileProgress) => number) =>
    files.reduce((n, p) => n + f(p), 0);
  return {
    known: files.every((p) => p.total !== null),
    read: sum((p) => p.read),
    total: sum((p) => p.total ?? 0),
    invalid: sum((p) => p.invalid),
    lots: sum((p) => p.lots),
    lotsDone: sum((p) => p.lotsDone),
  };
}

// Both tracks share one scale: the larger file fills the width, the other is proportional.
export function bars(
  job: Job,
): Record<FileKey, { track: number; fill: number }> {
  const totals = FILE_KEYS.map((k) => job.totals[k] ?? 0);
  const max = Math.max(...totals, 1);
  const one = (k: FileKey) => {
    const p = fileProgress(job, k);
    return {
      track: (p.total ?? 0) / max,
      fill: p.total ? Math.min(1, p.read / p.total) : 0,
    };
  };
  return { sales: one('sales'), bank: one('bank') };
}

export type LotState = 'done' | 'current' | 'pending';

// "current" is the next lot of a file still being read (several run at once; one is enough to show it).
export function lotStates(p: FileProgress, reading: boolean): LotState[] {
  return Array.from({ length: p.lots }, (_, i) =>
    i < p.lotsDone
      ? 'done'
      : i === p.lotsDone && reading
        ? 'current'
        : 'pending',
  );
}

export const isReading = (status: JobStatus) =>
  status === 'splitting' || status === 'processing';

export type StepState = 'done' | 'current' | 'pending';
export const STEPS = ['Enviados', 'Lendo', 'Cruzando', 'Pronto'];

export function stepStates(status: JobStatus): StepState[] {
  switch (status) {
    case 'reconciled':
      return ['done', 'done', 'done', 'done'];
    case 'ingested':
    case 'matching':
      return ['done', 'done', 'current', 'pending'];
    case 'splitting':
    case 'processing':
      return ['done', 'current', 'pending', 'pending'];
    default:
      return ['done', 'pending', 'pending', 'pending'];
  }
}

export interface Milestone {
  key: string;
  text: string;
}

// Everything that is already true of this job, in the order it happens. The activity list is
// the difference between two of these, so a snapshot taken mid-job yields the past steps too.
export function milestones(job: Job): Milestone[] {
  const out: Milestone[] = [];
  const add = (cond: boolean, key: string, text: string) =>
    cond && out.push({ key, text });
  add(
    job.status !== 'awaiting_upload',
    'arrived',
    'Os dois arquivos chegaram.',
  );
  const split = {
    sales: (n: number) => `Vendas divididas em ${formatInt(n)} lotes.`,
    bank: (n: number) => `Extrato dividido em ${formatInt(n)} lotes.`,
  };
  const read = {
    sales: 'Vendas lidas por inteiro.',
    bank: 'Extrato lido por inteiro.',
  };
  const bad = {
    sales:
      'Há linhas ilegíveis nas vendas. Elas saem no relatório e ficam fora do cruzamento.',
    bank: 'Há linhas ilegíveis no extrato. Elas saem no relatório e ficam fora do cruzamento.',
  };
  for (const k of FILE_KEYS) {
    const p = fileProgress(job, k);
    add(p.total !== null, `split-${k}`, split[k](p.lots));
    add(p.invalid > 0, `invalid-${k}`, bad[k]);
    add(p.total !== null && p.read >= p.total, `read-${k}`, read[k]);
  }
  add(
    ['matching', 'reconciled'].includes(job.status),
    'matching',
    'Cruzamento iniciado.',
  );
  add(job.status === 'reconciled', 'reconciled', 'Cruzamento concluído.');
  add(job.status === 'failed', 'failed', 'A conciliação falhou.');
  return out;
}

export function newMilestones(prev: Job | null, next: Job): Milestone[] {
  const seen = new Set(prev ? milestones(prev).map((m) => m.key) : []);
  return milestones(next).filter((m) => !seen.has(m.key));
}

export interface ActivityEvent extends Milestone {
  // Milliseconds after the job was queued, or null for a step this page only learned about afterwards.
  at: number | null;
}

export const isFinished = (status: JobStatus) =>
  status === 'reconciled' || status === 'failed';

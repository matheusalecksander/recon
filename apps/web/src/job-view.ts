import type { Job } from './api.ts';
import { formatCreated, formatInt, formatPeriod } from './format.ts';

export type Tone = 'accent' | 'miss' | 'ok' | 'muted';
export type Group = 'waiting' | 'running' | 'reconciled' | 'failed';

export const jobGroup = (job: Job): Group =>
  job.status === 'awaiting_upload'
    ? 'waiting'
    : job.status === 'reconciled'
      ? 'reconciled'
      : job.status === 'failed'
        ? 'failed'
        : 'running';

export const jobLabel = (job: Job) =>
  formatPeriod(job.summary?.period) ?? formatCreated(job.createdAt);

export function progress(job: Job): number | null {
  const total = (job.totals.sales ?? 0) + (job.totals.bank ?? 0);
  if (job.totals.sales === null || job.totals.bank === null || total === 0)
    return null;
  return Math.min(1, (job.processed.sales + job.processed.bank) / total);
}

export const missCount = (job: Job) =>
  Object.values(job.summary?.discrepancies ?? {}).reduce(
    (n, d) => n + d.count,
    0,
  );

// Text and tone shared by the sidebar line and the header pill.
export function jobState(job: Job): { text: string; tone: Tone } {
  switch (jobGroup(job)) {
    case 'waiting':
      return { text: 'Aguardando arquivos', tone: 'muted' };
    case 'failed':
      return { text: 'Falhou', tone: 'muted' };
    case 'reconciled': {
      const n = missCount(job);
      return n > 0
        ? { text: `${formatInt(n)} não bateram`, tone: 'miss' }
        : { text: 'Tudo bateu', tone: 'ok' };
    }
    default: {
      const p = progress(job);
      return {
        text:
          p === null ? 'Processando' : `Processando ${Math.floor(p * 100)}%`,
        tone: 'accent',
      };
    }
  }
}

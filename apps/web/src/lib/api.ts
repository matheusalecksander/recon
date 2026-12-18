export type JobStatus =
  | 'awaiting_upload'
  | 'queued'
  | 'splitting'
  | 'processing'
  | 'ingested'
  | 'matching'
  | 'reconciled'
  | 'failed';

export interface CountCents {
  count: number;
  cents: number;
}

export interface Summary {
  cutoffDate: string | null;
  discrepancies: Record<string, CountCents>;
  pending: CountCents;
  period: { from: string | null; to: string | null };
  sales: {
    total: number;
    matched: number;
    pending: number;
    mismatched: number;
  };
  bank: { total: number; matched: number; mismatched: number };
  byBrand: Record<string, CountCents>;
  byDueDate: { date: string; count: number; cents: number }[];
}

export interface Job {
  id: string;
  status: JobStatus;
  createdAt: string;
  queuedAt: string | null;
  ingestedAt: string | null;
  reconciledAt: string | null;
  contract: unknown;
  summary: Summary | null;
  failureReason: string | null;
  totals: { sales: number | null; bank: number | null };
  processed: {
    sales: number;
    bank: number;
    invalid: { sales: number; bank: number };
  };
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

export function apiFetch(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${getUser().token}`);
  if (init.body && !headers.has('content-type'))
    headers.set('content-type', 'application/json');
  return fetch(`/api${path}`, { ...init, headers });
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await apiFetch(path, init);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body?.error ?? 'unknown');
  return body as T;
}

// Demo users: the API has fixed tokens and no login (ADR 5).
export const USERS = [
  {
    id: 'alice',
    token: 'alice-dev-token',
    store: 'Loja Alice',
    initials: 'LA',
    cnpj: '12.345.678/0001-90',
  },
  {
    id: 'bob',
    token: 'bob-dev-token',
    store: 'Loja Bob',
    initials: 'LB',
    cnpj: '98.765.432/0001-10',
  },
] as const;

const STORAGE_KEY = 'recon.user';

export function getUser() {
  const id = localStorage.getItem(STORAGE_KEY);
  return USERS.find((u) => u.id === id) ?? USERS[0];
}

// Full navigation to /nova: drops state of the previous user (ids of their jobs are 404 for the other).
export function switchUser(id: string) {
  localStorage.setItem(STORAGE_KEY, id);
  location.assign('/nova');
}

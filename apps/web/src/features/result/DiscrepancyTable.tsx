import { ChevronLeft, ChevronRight, ListChecks, Search } from 'lucide-react';
import { useEffect, useReducer, useRef, useState } from 'react';
import { api, type Summary } from '../../lib/api.ts';
import { formatBRL, formatDate, formatInt } from '../../lib/format.ts';
import {
  type Discrepancy,
  difference,
  missTotals,
  pageIndex,
  pagerReducer,
  pagerStart,
  TYPES,
  type TypeKey,
  typeMeta,
  typeTotals,
} from './result.ts';

const PAGE_SIZE = 50;
const HEADERS = [
  'Tipo',
  'NSU',
  'Parcela',
  'Venda',
  'Bandeira',
  'Vencimento',
  'Esperado',
  'Recebido',
  'Diferença',
];
const BRAND_NAMES: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  elo: 'Elo',
  amex: 'Amex',
};

interface Page {
  items: Discrepancy[];
  nextCursor: string | null;
}

export function DiscrepancyTable({
  jobId,
  summary,
  type,
  onType,
}: {
  jobId: string;
  summary: Summary;
  type: TypeKey | null;
  onType: (t: TypeKey | null) => void;
}) {
  const [pager, dispatch] = useReducer(pagerReducer, pagerStart);
  const [nsuInput, setNsuInput] = useState('');
  const [nsu, setNsu] = useState('');
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const section = useRef<HTMLElement>(null);
  const all = missTotals(summary).count;
  const cursor = pager.cursors[pager.cursors.length - 1] ?? null;

  // Typing applies the search after a pause; Enter applies it at once.
  useEffect(() => {
    if (nsuInput === nsu) return;
    const t = setTimeout(() => setNsu(nsuInput), 400);
    return () => clearTimeout(t);
  }, [nsuInput, nsu]);

  // Whatever changes the filter goes back to the first page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: type and nsu are the reset triggers
  useEffect(() => dispatch({ type: 'reset' }), [type, nsu]);

  // Picking a type in the "Por tipo" card above brings the table into view.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else if (type)
      section.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [type]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is the retry trigger
  useEffect(() => {
    if (all === 0) return;
    let live = true;
    setPage(null);
    setError(false);
    const q = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (type) q.set('type', type);
    if (nsu) q.set('nsu', nsu);
    if (cursor) q.set('cursor', cursor);
    api<Page>(`/jobs/${jobId}/discrepancies?${q}`).then(
      (r) => live && setPage(r),
      () => live && setError(true),
    );
    return () => {
      live = false;
    };
  }, [jobId, type, nsu, cursor, all, attempt]);

  // The total is only known without the NSU search, which can match any subset.
  const total = nsu ? null : type ? typeTotals(summary, type).count : all;
  const start = pageIndex(pager) * PAGE_SIZE + 1;
  const shown = page?.items.length ?? 0;

  return (
    <section className="card table-card" ref={section}>
      <div className="table-head">
        <div className="card-head">
          <span className="icon-box">
            <ListChecks size={16} />
          </span>
          <h2 className="card-title">Lançamentos que não bateram</h2>
        </div>
        <label className="search">
          <Search size={15} />
          <input
            inputMode="numeric"
            placeholder="Buscar pelo NSU"
            aria-label="Buscar pelo NSU"
            value={nsuInput}
            onChange={(e) =>
              setNsuInput(e.target.value.replace(/\D/g, '').slice(0, 32))
            }
            onKeyDown={(e) => e.key === 'Enter' && setNsu(nsuInput)}
          />
        </label>
      </div>
      <div className="chips">
        <Chip
          label="Todos"
          n={all}
          on={type === null}
          onClick={() => onType(null)}
        />
        {TYPES.map((t) => (
          <Chip
            key={t.key}
            label={t.chip}
            n={typeTotals(summary, t.key).count}
            on={type === t.key}
            onClick={() => onType(t.key)}
          />
        ))}
      </div>
      {all === 0 ? (
        <p className="empty-note">
          Tudo bateu. Não há lançamentos para conferir.
        </p>
      ) : error ? (
        <p className="empty-note">
          Não foi possível carregar os lançamentos.{' '}
          <button
            type="button"
            className="link"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Tentar de novo
          </button>
        </p>
      ) : !page ? (
        <p className="empty-note">Carregando…</p>
      ) : shown === 0 ? (
        <p className="empty-note">
          {nsu
            ? `Nenhum lançamento com o NSU ${nsu}${type ? ' neste tipo' : ''}.`
            : 'Nenhum lançamento deste tipo.'}
        </p>
      ) : (
        <>
          <div className="table-scroll">
            <table className="grid-table">
              <thead>
                <tr>
                  {HEADERS.map((h, i) => (
                    <th key={h} className={i >= 6 ? 'num' : ''}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {page.items.map((d) => (
                  <Row key={d.id} d={d} />
                ))}
              </tbody>
            </table>
          </div>
          <div className="pager">
            <span className="card-sub">
              Mostrando {formatInt(start)} a {formatInt(start + shown - 1)}
              {total !== null && ` de ${formatInt(total)}`}
            </span>
            <span className="pager-buttons">
              <button
                type="button"
                className="btn"
                disabled={pageIndex(pager) === 0}
                onClick={() => dispatch({ type: 'prev' })}
              >
                <ChevronLeft size={14} /> Anterior
              </button>
              <button
                type="button"
                className="btn"
                disabled={!page.nextCursor}
                onClick={() =>
                  page.nextCursor &&
                  dispatch({ type: 'next', cursor: String(page.nextCursor) })
                }
              >
                Próxima <ChevronRight size={14} />
              </button>
            </span>
          </div>
        </>
      )}
    </section>
  );
}

function Chip({
  label,
  n,
  on,
  onClick,
}: {
  label: string;
  n: number;
  on: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`chip${on ? ' on' : ''}`}
      aria-pressed={on}
      onClick={onClick}
    >
      {label}
      <span>{formatInt(n)}</span>
    </button>
  );
}

const dash = <span className="faint">—</span>;

function Row({ d }: { d: Discrepancy }) {
  const meta = typeMeta(d.type);
  const diff = difference(d);
  return (
    <tr>
      <td>
        <span className="type-cell">
          <i className="swatch" style={{ background: meta?.shade }} />
          {meta?.label ?? d.type}
        </span>
      </td>
      <td>{d.nsu}</td>
      <td>{d.installment ?? dash}</td>
      <td>{d.saleDate ? formatDate(d.saleDate) : dash}</td>
      <td>{d.brand ? (BRAND_NAMES[d.brand] ?? d.brand) : dash}</td>
      <td>
        {d.expectedPaymentDate ? formatDate(d.expectedPaymentDate) : dash}
      </td>
      <td className="num">
        {d.expectedCents === null ? dash : formatBRL(d.expectedCents)}
      </td>
      <td className="num">
        {d.actualCents === null ? dash : formatBRL(d.actualCents)}
      </td>
      <td
        className={`num ${diff !== null && diff < 0 ? 'miss-text' : diff ? 'accent-text' : ''}`}
      >
        {diff === null ? dash : `${diff > 0 ? '+' : ''}${formatBRL(diff)}`}
      </td>
    </tr>
  );
}

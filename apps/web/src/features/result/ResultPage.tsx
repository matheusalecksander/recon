import {
  ChartColumn,
  ChartPie,
  Clock,
  Download,
  LoaderCircle,
  Percent,
  Tags,
  Timer,
  TriangleAlert,
} from 'lucide-react';
import { useState } from 'react';
import { apiFetch, type Job, type Summary } from '../../lib/api.ts';
import {
  formatBRL,
  formatDate,
  formatElapsed,
  formatInt,
  formatPercent,
} from '../../lib/format.ts';
import { jobLabel, jobState } from '../../lib/job-view.ts';
import { Header } from '../../shell/Header.tsx';
import { Kpi } from '../../shell/Kpi.tsx';
import { DiscrepancyTable } from './DiscrepancyTable.tsx';
import {
  axisTicks,
  brandArcs,
  bucketLong,
  bucketShort,
  csvFilename,
  DUE_UNIT_TEXT,
  dueSeries,
  elapsedMs,
  hitRate,
  missTotals,
  pairBars,
  type TypeKey,
  typeShares,
} from './result.ts';

const plural = (n: number, one: string, many: string) =>
  `${formatInt(n)} ${n === 1 ? one : many}`;

export function ResultPage({ job, summary }: { job: Job; summary: Summary }) {
  const [type, setType] = useState<TypeKey | null>(null);
  const label = jobLabel(job);
  const miss = missTotals(summary);
  const rate = hitRate(summary);
  const ms = elapsedMs(job);
  return (
    <>
      <Header
        title={label}
        crumb={label}
        pill={jobState(job)}
        aside={<DownloadButton job={job} />}
      />
      <div className="kpis">
        <Kpi
          title="Não bateram"
          Icon={TriangleAlert}
          value={formatBRL(miss.cents)}
          foot={
            <>
              <span className={`pill ${miss.count > 0 ? 'miss' : 'ok'}`}>
                {formatInt(miss.count)}
              </span>
              {miss.count === 1 ? 'lançamento' : 'lançamentos'} para conferir
            </>
          }
        />
        <Kpi
          title="A receber"
          Icon={Clock}
          value={formatBRL(summary.pending.cents)}
          foot={
            <>
              <span className="pill">{formatInt(summary.pending.count)}</span>
              {summary.cutoffDate
                ? `parcelas vencem depois de ${formatDate(summary.cutoffDate)}`
                : 'parcelas sem extrato para comparar'}
            </>
          }
        />
        <Kpi
          title="Taxa de acerto"
          Icon={Percent}
          value={rate.ratio === null ? '-' : formatPercent(rate.ratio)}
          foot={
            <>
              <span className="pill ok">{formatInt(rate.matched)}</span>
              de {formatInt(rate.due)} parcelas vencidas
            </>
          }
        />
        <Kpi
          title="Tempo"
          Icon={Timer}
          value={ms === null ? '-' : formatElapsed(ms)}
          foot={
            <>
              <span className="pill muted">
                {formatInt(summary.sales.total + summary.bank.total)}
              </span>
              linhas lidas e cruzadas
            </>
          }
        />
      </div>
      <PairCard summary={summary} />
      <div className="breakdown">
        <TypeCard summary={summary} active={type} onPick={setType} />
        <BrandCard summary={summary} />
        <DueCard summary={summary} />
      </div>
      <DiscrepancyTable
        jobId={job.id}
        summary={summary}
        type={type}
        onType={setType}
      />
    </>
  );
}

function DownloadButton({ job }: { job: Job }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function download() {
    setBusy(true);
    setFailed(false);
    try {
      const res = await apiFetch(`/jobs/${job.id}/discrepancies.csv`);
      if (!res.ok) throw new Error(String(res.status));
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = csvFilename(jobLabel(job), job.id);
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="download">
      {failed && (
        <span className="miss-text">O download falhou. Tente de novo.</span>
      )}
      <button
        type="button"
        className="btn primary"
        disabled={busy}
        onClick={download}
      >
        {busy ? (
          <LoaderCircle size={15} className="spin" />
        ) : (
          <Download size={15} />
        )}
        {busy ? 'Baixando…' : 'Baixar relatório (CSV)'}
      </button>
    </span>
  );
}

const SEGMENT_TEXT = {
  matched: 'bateram',
  pending: 'a receber, vencem depois do extrato',
  miss: 'não bateram',
};

function PairCard({ summary }: { summary: Summary }) {
  const bars = pairBars(summary);
  const rows = [
    {
      name: 'Vendas',
      sub: plural(summary.sales.total, 'parcela', 'parcelas'),
      segs: bars.sales,
    },
    {
      name: 'Extrato',
      sub: plural(summary.bank.total, 'crédito', 'créditos'),
      segs: bars.bank,
    },
  ];
  return (
    <section className="card pair">
      <div>
        <h2 className="card-title">Vendas e extrato, lado a lado</h2>
        <p className="card-sub">
          Cada barra é um arquivo inteiro, na mesma escala. Um arquivo menor
          fica com a barra mais curta.
        </p>
      </div>
      {rows.map((r) => (
        <div key={r.name} className="bar-row top">
          <div className="bar-label">
            <span className="bar-name">{r.name}</span>
            <span className="card-sub">{r.sub}</span>
          </div>
          <div className="bar-area">
            <div className="bar-track seg-track">
              {r.segs.map(
                (s) =>
                  s.count > 0 && (
                    <i
                      key={s.key}
                      className={`seg ${s.key}`}
                      style={{ width: `${s.width * 100}%` }}
                    />
                  ),
              )}
            </div>
            <div className="seg-legend">
              {r.segs.map((s) => (
                <span key={s.key} className="seg-note">
                  <i className={`swatch ${s.key}`} />
                  <b className={s.key === 'miss' ? 'miss-text' : ''}>
                    {formatInt(s.count)}
                  </b>
                  {SEGMENT_TEXT[s.key]}
                </span>
              ))}
            </div>
          </div>
        </div>
      ))}
    </section>
  );
}

function CardHead({
  Icon,
  title,
  sub,
}: {
  Icon: typeof Tags;
  title: string;
  sub?: string;
}) {
  return (
    <div className="card-head">
      <span className="icon-box">
        <Icon size={16} />
      </span>
      <h2 className="card-title grow">{title}</h2>
      {sub && <span className="card-sub">{sub}</span>}
    </div>
  );
}

function TypeCard({
  summary,
  active,
  onPick,
}: {
  summary: Summary;
  active: TypeKey | null;
  onPick: (t: TypeKey | null) => void;
}) {
  const miss = missTotals(summary);
  const shares = typeShares(summary);
  return (
    <section className="card breakdown-card">
      <CardHead Icon={Tags} title="Por tipo" />
      <div>
        <div className="big">{formatBRL(miss.cents)}</div>
        <div className="card-sub">
          em {plural(miss.count, 'lançamento', 'lançamentos')}
        </div>
      </div>
      <div className="stack-bar">
        {shares.map(
          (t) =>
            t.share > 0 && (
              <i
                key={t.key}
                style={{ width: `${t.share * 100}%`, background: t.shade }}
              />
            ),
        )}
      </div>
      <ul className="type-list">
        {shares.map((t) => (
          <li key={t.key} className={t.count === 0 ? 'zero' : ''}>
            <button
              type="button"
              disabled={t.count === 0}
              className={active === t.key ? 'on' : ''}
              onClick={() => onPick(active === t.key ? null : t.key)}
            >
              <i className="swatch" style={{ background: t.shade }} />
              <span className="grow">
                <span className="type-name">{t.label}</span>
                <span className="card-sub">{t.hint}</span>
              </span>
              <span className="type-num">
                <span>{formatBRL(t.cents)}</span>
                <span className="card-sub">{formatInt(t.count)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

const R = 52;
const C = 2 * Math.PI * R;

function BrandCard({ summary }: { summary: Summary }) {
  const arcs = brandArcs(summary.byBrand);
  const total = arcs.reduce((n, a) => n + a.cents, 0);
  return (
    <section className="card breakdown-card">
      <CardHead Icon={ChartPie} title="Por bandeira" />
      <div className="donut-zone">
        <svg
          viewBox="0 0 140 140"
          className="donut"
          role="img"
          aria-label="Valor que não bateu por bandeira"
        >
          <circle
            cx="70"
            cy="70"
            r={R}
            fill="none"
            stroke="var(--raised)"
            strokeWidth="22"
          />
          {arcs.map(
            (a) =>
              a.share > 0 && (
                <circle
                  key={a.key}
                  cx="70"
                  cy="70"
                  r={R}
                  fill="none"
                  stroke={a.shade}
                  strokeWidth="22"
                  strokeDasharray={`${Math.max(a.share * C - 1.5, 0.5)} ${C}`}
                  strokeDashoffset={-a.from * C}
                  transform="rotate(-90 70 70)"
                />
              ),
          )}
        </svg>
        <div className="donut-center">
          <b>{formatInt(arcs.filter((a) => a.share > 0).length)}</b>
          <span>
            {arcs.filter((a) => a.share > 0).length === 1
              ? 'bandeira'
              : 'bandeiras'}
          </span>
        </div>
        <ul className="donut-list">
          {arcs.map((a) => (
            <li key={a.key} className={a.cents === 0 ? 'zero' : ''}>
              <div className="between">
                <span className="donut-name">
                  <i className="swatch" style={{ background: a.shade }} />
                  {a.label}
                </span>
                <span className="card-sub">
                  {total > 0 ? formatPercent(a.share) : '-'}
                </span>
              </div>
              <div className="donut-value">{formatBRL(a.cents)}</div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function DueCard({ summary }: { summary: Summary }) {
  const { unit, buckets, peak } = dueSeries(summary.byDueDate);
  const max = peak?.cents ?? 0;
  const ticks = new Set(axisTicks(buckets.length));
  return (
    <section className="card breakdown-card">
      <CardHead
        Icon={ChartColumn}
        title="Por vencimento"
        sub={DUE_UNIT_TEXT[unit].by}
      />
      {peak && max > 0 ? (
        <>
          <div>
            <div className="big">{bucketLong(peak, unit)}</div>
            <div className="card-sub">
              {DUE_UNIT_TEXT[unit].peak} com mais valor que não bateu:{' '}
              {formatBRL(peak.cents)}
            </div>
          </div>
          <div className="columns">
            {buckets.map((b) => (
              <i
                key={b.from}
                className={b === peak ? 'peak' : ''}
                style={{ height: `${Math.max((b.cents / max) * 100, 2)}%` }}
                title={`${bucketLong(b, unit)}: ${formatBRL(b.cents)}`}
              />
            ))}
          </div>
          <div className="axis">
            {buckets.map((b, i) => (
              <span key={b.from}>
                {ticks.has(i) ? bucketShort(b, unit) : ''}
              </span>
            ))}
          </div>
        </>
      ) : (
        <p className="empty-note">
          Nada para mostrar: nenhum lançamento não bateu.
        </p>
      )}
    </section>
  );
}

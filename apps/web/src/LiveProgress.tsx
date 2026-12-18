import {
  Activity,
  FileText,
  Layers,
  type LucideIcon,
  Timer,
  TriangleAlert,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import type { Job, JobStatus } from './api.ts';
import { formatElapsed, formatInt, formatPercent } from './format.ts';
import { Header } from './Header.tsx';
import { jobLabel, jobState } from './job-view.ts';
import {
  type ActivityEvent,
  bars,
  FILE_KEYS,
  FILE_NAMES,
  fileProgress,
  isFinished,
  isReading,
  LOT_SIZE,
  lotStates,
  overall,
  STEPS,
  stepStates,
} from './progress.ts';
import { useJobEvents } from './useJobEvents.ts';

// Time to show the finished state before the page swaps to the result.
const FINISH_DELAY_MS = 1200;

const STATUS_TEXT: Record<JobStatus, string> = {
  awaiting_upload: 'aguardando',
  queued: 'na fila',
  splitting: 'dividindo',
  processing: 'lendo',
  ingested: 'cruzando',
  matching: 'cruzando',
  reconciled: 'pronto',
  failed: 'falhou',
};

export function LiveProgress({
  initial,
  onFinished,
}: {
  initial: Job;
  onFinished: () => void;
}) {
  const { job, events, doneAt, live } = useJobEvents(initial);
  const finished = isFinished(job.status);

  useEffect(() => {
    if (!finished) return;
    const t = setTimeout(
      onFinished,
      job.status === 'reconciled' ? FINISH_DELAY_MS : 0,
    );
    return () => clearTimeout(t);
  }, [finished, job.status, onFinished]);

  const label = jobLabel(initial);
  const all = overall(job);
  const reading = isReading(job.status);
  return (
    <>
      <Header
        title={label}
        crumb={label}
        pill={jobState(job)}
        aside={
          !finished && (
            <span className="live">
              <span className={`dot ${live ? 'ok' : ''}`} />
              {live
                ? 'Atualizando ao vivo. Pode fechar a página, o trabalho continua.'
                : 'Conectando…'}
            </span>
          )
        }
      />
      <div className="kpis">
        <Kpi
          title="Linhas lidas"
          Icon={FileText}
          value={formatInt(all.read)}
          foot={
            all.known && all.total > 0 ? (
              <>
                <span className="pill">
                  {formatPercent(all.read / all.total)}
                </span>
                de {formatInt(all.total)} nos dois arquivos
              </>
            ) : job.status === 'queued' ? (
              'esperando o início'
            ) : (
              'contando as linhas'
            )
          }
        />
        <Kpi
          title="Lotes concluídos"
          Icon={Layers}
          value={formatInt(all.lotsDone)}
          foot={
            all.lots > 0 ? (
              <>
                <span className="pill">de {formatInt(all.lots)}</span>
                lotes de {formatInt(LOT_SIZE)} linhas
              </>
            ) : (
              <>os lotes saem da divisão dos arquivos</>
            )
          }
        />
        <Kpi
          title="Linhas ilegíveis"
          Icon={TriangleAlert}
          value={formatInt(all.invalid)}
          foot={
            all.invalid > 0 ? (
              <>
                <span className="pill miss">{invalidWhere(job)}</span>
                ficam fora do cruzamento
              </>
            ) : (
              <>nenhuma até agora</>
            )
          }
        />
        <Kpi
          title="Tempo decorrido"
          Icon={Timer}
          value={<Elapsed queuedAt={job.queuedAt} doneAt={doneAt} />}
          foot={
            <>
              <span className="pill muted">{STATUS_TEXT[job.status]}</span>
              desde que entrou na fila
            </>
          }
        />
      </div>

      <section className="card pair">
        <div className="pair-head">
          <div>
            <h2 className="card-title">Leitura dos arquivos</h2>
            <p className="card-sub">
              As barras estão na mesma escala. A parte preenchida é o que já foi
              lido.
            </p>
          </div>
          <Steps status={job.status} />
        </div>
        <Bars job={job} />
      </section>

      <div className="bottom">
        <section className="card lots">
          <div className="card-head">
            <span className="icon-box">
              <Layers size={16} />
            </span>
            <h2 className="card-title grow">Lotes</h2>
            <span className="legend">
              <i className="cell done" /> lido
              <i className="cell current" /> lendo agora
              <i className="cell" /> na fila
            </span>
          </div>
          {FILE_KEYS.map((k) => {
            const p = fileProgress(job, k);
            return (
              <div key={k} className="lot-group">
                <div className="between">
                  <span className="col-group-name">{FILE_NAMES[k]}</span>
                  <span className="card-sub">
                    {formatInt(p.lotsDone)} de {formatInt(p.lots)} lotes
                  </span>
                </div>
                <div className="lot-grid">
                  {lotStates(p, reading).map((s, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional and never reorder
                    <i key={i} className={`cell ${s}`} />
                  ))}
                </div>
              </div>
            );
          })}
        </section>
        <ActivityList events={events} />
      </div>
    </>
  );
}

function invalidWhere(job: Job) {
  const s = job.processed.invalid.sales > 0;
  const b = job.processed.invalid.bank > 0;
  return s && b ? 'vendas e extrato' : s ? 'vendas' : 'extrato';
}

export function Kpi({
  title,
  Icon,
  value,
  foot,
}: {
  title: string;
  Icon: LucideIcon;
  value: ReactNode;
  foot: ReactNode;
}) {
  return (
    <div className="card kpi">
      <div className="between">
        <span className="muted">{title}</span>
        <span className="icon-box">
          <Icon size={16} />
        </span>
      </div>
      <div className="kpi-value">{value}</div>
      <div className="kpi-foot">{foot}</div>
    </div>
  );
}

// Ticks on its own so the rest of the screen does not re-render ten times a second.
function Elapsed({
  queuedAt,
  doneAt,
}: {
  queuedAt: string | null;
  doneAt: number | null;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (doneAt !== null) return;
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [doneAt]);
  if (!queuedAt) return <>-</>;
  return <>{formatElapsed((doneAt ?? now) - Date.parse(queuedAt))}</>;
}

function Steps({ status }: { status: JobStatus }) {
  const states = stepStates(status);
  return (
    <ol className="steps">
      {STEPS.map((name, i) => (
        <li key={name} className={`step ${states[i]}`}>
          <span className="step-mark">
            <i />
          </span>
          {name}
          {i < STEPS.length - 1 && <span className="step-link" />}
        </li>
      ))}
    </ol>
  );
}

function Bars({ job }: { job: Job }) {
  const b = bars(job);
  return (
    <div className="stack">
      {FILE_KEYS.map((k) => {
        const p = fileProgress(job, k);
        return (
          <div key={k} className="bar-row">
            <div className="bar-label">
              <span className="bar-name">{FILE_NAMES[k]}</span>
              <span className="card-sub">
                {p.total === null
                  ? 'ainda sem contagem'
                  : `${formatInt(p.read)} de ${formatInt(p.total)} linhas`}
              </span>
            </div>
            <div className="bar-area">
              <div
                className="bar-track"
                style={{ width: `${b[k].track * 100}%` }}
              >
                <div
                  className="bar-fill"
                  style={{ width: `${b[k].fill * 100}%` }}
                />
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function ActivityList({ events }: { events: ActivityEvent[] }) {
  return (
    <section className="card activity">
      <div className="card-head">
        <span className="icon-box">
          <Activity size={16} />
        </span>
        <h2 className="card-title">O que aconteceu</h2>
      </div>
      <ul className="events">
        {[...events].reverse().map((e) => (
          <li key={e.key} className="event">
            <span className="dot accent" />
            <span className="grow">{e.text}</span>
            <span className="event-time">
              {e.at === null ? 'antes' : `+${formatElapsed(e.at)}`}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

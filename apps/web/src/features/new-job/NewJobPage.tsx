import { brands, modalities } from '@recon/core/domain';
import {
  Check,
  Copy,
  FileCheck,
  FileSpreadsheet,
  FileUp,
  Landmark,
  ListChecks,
  Loader,
  Percent,
  Receipt,
  Table2,
  X,
} from 'lucide-react';
import {
  type ComponentType,
  type DragEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router';
import { ApiError, api, type Job } from '../../lib/api.ts';
import { formatInt, formatPeriod } from '../../lib/format.ts';
import { Header } from '../../shell/Header.tsx';

import {
  BANK_COLUMNS,
  BRAND_NAMES,
  type CsvCheck,
  countFilledFees,
  emptyFees,
  FEE_CELLS,
  type Fees,
  type FileState,
  feesFromContract,
  feesToContract,
  formatProgress,
  formatSize,
  inspectCsv,
  MODALITY_NAMES,
  parsePercent,
  previewSales,
  SALE_COLUMNS,
  startBlocker,
} from './new-job.ts';
import { putFile } from './upload.ts';

type Kind = 'sales' | 'bank';
interface Picked {
  file: File;
  check: CsvCheck;
}
interface Transfer {
  loaded: number;
  total: number;
}
type Phase = 'idle' | 'uploading' | 'starting';

const KINDS = {
  sales: {
    title: 'Vendas da adquirente',
    hint: 'Exportado do portal da Cielo, Rede ou Stone',
    Icon: Receipt,
    columns: SALE_COLUMNS,
    pickText: 'Escolha o arquivo de vendas',
    sendError: 'O envio das vendas falhou. Tente de novo.',
  },
  bank: {
    title: 'Extrato bancário',
    hint: 'CSV do internet banking da conta de recebimento',
    Icon: Landmark,
    columns: BANK_COLUMNS,
    pickText: 'Escolha o extrato bancário',
    sendError: 'O envio do extrato falhou. Tente de novo.',
  },
} as const;

class SendError extends Error {}

export function NewJobPage() {
  const navigate = useNavigate();
  const [picked, setPicked] = useState<Record<Kind, Picked | null>>({
    sales: null,
    bank: null,
  });
  const [transfer, setTransfer] = useState<Record<Kind, Transfer | null>>({
    sales: null,
    bank: null,
  });
  const [fees, setFees] = useState<Fees>(emptyFees);
  const [previous, setPrevious] = useState<{
    label: string | null;
    fees: Fees;
  } | null>(null);
  const [contractError, setContractError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const edited = useRef(false);
  const busy = phase !== 'idle';

  // Prefill with the contract of the most recent job that has a valid one.
  useEffect(() => {
    api<{ items: Job[] }>('/jobs?limit=100').then(
      ({ items }) => {
        for (const job of items) {
          const f = feesFromContract(job.contract);
          if (!f) continue;
          setPrevious({ label: formatPeriod(job.summary?.period), fees: f });
          if (!edited.current) setFees(f);
          return;
        }
      },
      () => {},
    );
  }, []);

  const changeFees = (f: Fees) => {
    edited.current = true;
    setFees(f);
  };

  async function pick(kind: Kind, file: File) {
    const check = inspectCsv(await file.text(), KINDS[kind].columns);
    setPicked((p) => ({ ...p, [kind]: { file, check } }));
  }

  async function loadContract(file: File) {
    try {
      const f = feesFromContract(JSON.parse(await file.text()));
      if (!f) throw new Error('shape');
      changeFees(f);
      setContractError(null);
    } catch {
      setContractError(
        'Contrato inválido. O JSON precisa ter as 4 bandeiras, cada uma com debit, credit e credit_installments em bps.',
      );
    }
  }

  const fileState = (k: Kind): FileState =>
    !picked[k] ? 'missing' : picked[k].check.ok ? 'ok' : 'invalid';
  const feesOk = countFilledFees(fees) === FEE_CELLS;
  const blocker = startBlocker({
    sales: fileState('sales'),
    bank: fileState('bank'),
    fees: feesOk,
  });

  async function start() {
    const contract = feesToContract(fees);
    if (blocker || !contract || !picked.sales || !picked.bank) return;
    const files = { sales: picked.sales.file, bank: picked.bank.file };
    setError(null);
    setPhase('uploading');
    setTransfer({
      sales: { loaded: 0, total: files.sales.size },
      bank: { loaded: 0, total: files.bank.size },
    });
    try {
      // A retry after a failure creates a new job; the abandoned one stays awaiting_upload.
      const job = await api<{
        id: string;
        uploads: Record<Kind, { url: string }>;
      }>('/jobs', { method: 'POST', body: JSON.stringify({ contract }) }).catch(
        () => {
          throw new SendError(
            'Não foi possível criar a conciliação. Tente de novo.',
          );
        },
      );
      await Promise.all(
        (['sales', 'bank'] as const).map((k) =>
          putFile(job.uploads[k].url, files[k], (loaded, total) =>
            setTransfer((t) => ({ ...t, [k]: { loaded, total } })),
          ).catch(() => {
            throw new SendError(KINDS[k].sendError);
          }),
        ),
      );
      setPhase('starting');
      await api(`/jobs/${job.id}/start`, { method: 'POST' }).catch((e) => {
        throw new SendError(
          e instanceof ApiError && e.code === 'missing_upload'
            ? 'O servidor não recebeu os arquivos. Tente de novo.'
            : 'Não foi possível iniciar a conciliação. Tente de novo.',
        );
      });
      navigate(`/jobs/${job.id}`);
    } catch (e) {
      setError(
        e instanceof SendError ? e.message : 'Algo deu errado. Tente de novo.',
      );
      setPhase('idle');
      setTransfer({ sales: null, bank: null });
    }
  }

  return (
    <>
      <Header title="Nova conciliação" crumb="Nova" />
      <div className="new-body">
        <div className="new-left">
          <div className="upload-row">
            {(['sales', 'bank'] as const).map((k) => (
              <UploadCard
                key={k}
                kind={k}
                picked={picked[k]}
                transfer={transfer[k]}
                disabled={busy}
                onPick={(f) => pick(k, f)}
                onRemove={() => setPicked((p) => ({ ...p, [k]: null }))}
              />
            ))}
          </div>
          <FeesCard
            fees={fees}
            previous={previous}
            disabled={busy}
            contractError={contractError}
            onChange={changeFees}
            onLoadContract={loadContract}
          />
          <PreviewCard check={picked.sales?.check} />
        </div>
        <div className="new-right">
          <section className="card stack">
            <CardHead Icon={ListChecks} title="Antes de iniciar" />
            <div className="checks">
              <Check_
                label="Vendas"
                state={fileState('sales')}
                transfer={transfer.sales}
                ready={`${formatInt(rowsOf(picked.sales))} linhas prontas`}
              />
              <Check_
                label="Extrato"
                state={fileState('bank')}
                transfer={transfer.bank}
                ready={`${formatInt(rowsOf(picked.bank))} linhas prontas`}
              />
              <Check_
                label="Taxas"
                state={feesOk ? 'ok' : 'missing'}
                transfer={null}
                ready={`${FEE_CELLS} de ${FEE_CELLS} preenchidas`}
                missing={`${countFilledFees(fees)} de ${FEE_CELLS} preenchidas`}
              />
            </div>
            <div className="divider" />
            <button
              type="button"
              className="start"
              disabled={busy || blocker !== null}
              onClick={start}
            >
              {phase === 'uploading'
                ? 'Enviando arquivos…'
                : phase === 'starting'
                  ? 'Iniciando…'
                  : 'Iniciar conciliação'}
            </button>
            {error ? (
              <p className="why miss-text" role="alert">
                {error}
              </p>
            ) : (
              blocker && <p className="why">{blocker}</p>
            )}
          </section>
          <section className="card stack">
            <CardHead
              Icon={FileSpreadsheet}
              title="Colunas esperadas"
              sub="Separadas por ponto e vírgula"
            />
            <ColumnGroup name="Vendas" columns={SALE_COLUMNS} />
            <ColumnGroup name="Extrato" columns={BANK_COLUMNS} />
          </section>
        </div>
      </div>
    </>
  );
}

const rowsOf = (p: Picked | null) => (p?.check.ok ? p.check.rows : 0);

function CardHead({
  Icon,
  title,
  sub,
}: {
  Icon: ComponentType<{ size?: number }>;
  title: string;
  sub?: string;
}) {
  return (
    <div className="card-head">
      <div className="icon-box">
        <Icon size={15} />
      </div>
      <div className="grow">
        <h2 className="card-title">{title}</h2>
        {sub && <p className="card-sub">{sub}</p>}
      </div>
    </div>
  );
}

function UploadCard({
  kind,
  picked,
  transfer,
  disabled,
  onPick,
  onRemove,
}: {
  kind: Kind;
  picked: Picked | null;
  transfer: Transfer | null;
  disabled: boolean;
  onPick: (file: File) => void;
  onRemove: () => void;
}) {
  const { title, hint, Icon, pickText } = KINDS[kind];
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const file = e.dataTransfer.files[0];
    if (file && !disabled) onPick(file);
  };
  return (
    <section className="card stack">
      <CardHead Icon={Icon} title={title} sub={hint} />
      {!picked ? (
        <button
          type="button"
          className={`dropzone${over ? ' over' : ''}`}
          disabled={disabled}
          onClick={() => input.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={drop}
        >
          <FileUp size={18} />
          <span className="dropzone-title">{pickText}</span>
          <span className="card-sub">Clique ou arraste um arquivo .csv</span>
        </button>
      ) : transfer ? (
        <div className="file-box col">
          <div className="between">
            <span className="file-name">{picked.file.name}</span>
            <span className="accent-text">
              {Math.floor(
                (transfer.loaded / Math.max(transfer.total, 1)) * 100,
              )}
              %
            </span>
          </div>
          <div className="track">
            <div
              className="fill"
              style={{
                width: `${(transfer.loaded / Math.max(transfer.total, 1)) * 100}%`,
              }}
            />
          </div>
          <span className="card-sub">
            Enviando {formatProgress(transfer.loaded, transfer.total)}
          </span>
        </div>
      ) : (
        <div className="file-box">
          <div className={`doc ${picked.check.ok ? '' : 'bad'}`}>
            <FileCheck size={17} />
          </div>
          <div className="grow">
            <div className="file-name">{picked.file.name}</div>
            <div className="card-sub">
              {picked.check.ok
                ? `${formatInt(picked.check.rows)} linhas, ${formatSize(picked.file.size)}`
                : formatSize(picked.file.size)}
            </div>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Remover arquivo"
            disabled={disabled}
            onClick={onRemove}
          >
            <X size={15} />
          </button>
        </div>
      )}
      {picked &&
        (picked.check.ok ? (
          <div className="col-status">
            <span className="pill ok">
              {picked.check.columns} de {picked.check.columns}
            </span>
            <span className="card-sub">colunas reconhecidas</span>
          </div>
        ) : (
          <div className="col-status">
            <span className="pill miss">{picked.check.reason}</span>
          </div>
        ))}
      <input
        ref={input}
        type="file"
        accept=".csv,text/csv"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onPick(file);
          e.target.value = ''; // lets the same file be chosen again after removing it
        }}
      />
    </section>
  );
}

function FeesCard({
  fees,
  previous,
  disabled,
  contractError,
  onChange,
  onLoadContract,
}: {
  fees: Fees;
  previous: { label: string | null; fees: Fees } | null;
  disabled: boolean;
  contractError: string | null;
  onChange: (fees: Fees) => void;
  onLoadContract: (file: File) => void;
}) {
  const json = useRef<HTMLInputElement>(null);
  return (
    <section className="card stack">
      <CardHead
        Icon={Percent}
        title="Taxas do contrato"
        sub="Com elas calculamos o líquido esperado de cada parcela. Taxa cobrada acima vira divergência."
      />
      <div className="head-actions">
        {previous && (
          <button
            type="button"
            className="btn"
            disabled={disabled}
            onClick={() => onChange(previous.fees)}
          >
            <Copy size={14} />
            {previous.label
              ? `Usar as taxas de ${previous.label}`
              : 'Usar as taxas da conciliação anterior'}
          </button>
        )}
        <button
          type="button"
          className="btn"
          disabled={disabled}
          onClick={() => json.current?.click()}
        >
          Carregar contrato (JSON)
        </button>
        <input
          ref={json}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onLoadContract(file);
            e.target.value = '';
          }}
        />
      </div>
      {contractError && <p className="why miss-text">{contractError}</p>}
      <table className="table fees">
        <thead>
          <tr>
            <th className="brand-col">Bandeira</th>
            {modalities.map((m) => (
              <th key={m} className="num">
                {m === 'credit_installments'
                  ? 'Crédito parcelado'
                  : MODALITY_NAMES[m]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {brands.map((b) => (
            <tr key={b}>
              <td className="brand-cell brand-col">{BRAND_NAMES[b]}</td>
              {modalities.map((m) => {
                const text = fees[b][m];
                const invalid =
                  text.trim() !== '' && parsePercent(text) === null;
                return (
                  <td key={m} className="num">
                    <label className={`fee-input${invalid ? ' invalid' : ''}`}>
                      <input
                        value={text}
                        inputMode="decimal"
                        disabled={disabled}
                        aria-invalid={invalid}
                        aria-label={`${BRAND_NAMES[b]}, ${MODALITY_NAMES[m]}`}
                        title={
                          invalid
                            ? 'Use vírgula e até 2 casas, de 0 a 100. Ex.: 2,49'
                            : undefined
                        }
                        onChange={(e) =>
                          onChange({
                            ...fees,
                            [b]: { ...fees[b], [m]: e.target.value },
                          })
                        }
                      />
                      <span className="unit">%</span>
                    </label>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function PreviewCard({ check }: { check: CsvCheck | undefined }) {
  const rows = check?.ok ? previewSales(check.preview) : null;
  return (
    <section className="card stack">
      <CardHead
        Icon={Table2}
        title="Prévia das vendas"
        sub="As primeiras linhas, do jeito que vamos ler. Confira se valores e datas fazem sentido."
      />
      {rows ? (
        <table className="table preview">
          <thead>
            <tr>
              <th>Venda</th>
              <th>NSU</th>
              <th>Bandeira</th>
              <th>Modalidade</th>
              <th className="num">Bruto</th>
              <th className="num">Taxa</th>
              <th className="num">Líquido</th>
              <th className="num">Parcela</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: static list of 5 rows
              <tr key={i}>
                <td className="muted">{r.date}</td>
                <td>{r.nsu}</td>
                <td>{r.brand}</td>
                <td>{r.modality}</td>
                <td className="num">{r.gross}</td>
                <td className="num">{r.fee}</td>
                <td className="num">{r.net}</td>
                <td className="num">{r.installment}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="empty">
          Escolha o arquivo de vendas para ver as primeiras linhas aqui.
        </p>
      )}
    </section>
  );
}

function Check_({
  label,
  state,
  transfer,
  ready,
  missing = 'falta escolher o arquivo',
}: {
  label: string;
  state: FileState;
  transfer: Transfer | null;
  ready: string;
  missing?: string;
}) {
  const sending = transfer !== null;
  const tone = sending
    ? 'accent'
    : state === 'ok'
      ? 'ok'
      : state === 'invalid'
        ? 'miss'
        : '';
  const text = sending
    ? `enviando, ${Math.floor((transfer.loaded / Math.max(transfer.total, 1)) * 100)}%`
    : state === 'ok'
      ? ready
      : state === 'invalid'
        ? 'cabeçalho inválido'
        : missing;
  return (
    <div className="check">
      <span className={`mark ${tone}`}>
        {sending ? (
          <Loader size={12} />
        ) : state === 'ok' ? (
          <Check size={12} />
        ) : state === 'invalid' ? (
          <X size={12} />
        ) : null}
      </span>
      <span className="grow check-label">{label}</span>
      <span className="card-sub">{text}</span>
    </div>
  );
}

function ColumnGroup({ name, columns }: { name: string; columns: string[] }) {
  return (
    <div className="col-group">
      <div className="col-group-name">{name}</div>
      <div className="chips">
        {columns.map((c) => (
          <span key={c} className="chip">
            {c}
          </span>
        ))}
      </div>
    </div>
  );
}

import { useEffect, useReducer, useState } from 'react';
import { getUser, type Job } from '../../lib/api.ts';
import { type ActivityEvent, isFinished, newMilestones } from './progress.ts';

interface State {
  job: Job;
  events: ActivityEvent[];
  // When the job was seen finishing (epoch ms); freezes the elapsed time.
  doneAt: number | null;
}

// A snapshot replaces the job; a progress event patches the fields it carries.
type Action = { job?: Job; patch?: Partial<Job>; now: number };

const queuedMs = (job: Job) => (job.queuedAt ? Date.parse(job.queuedAt) : null);

function apply(state: State | null, { job: full, patch, now }: Action): State {
  const job = full ?? ({ ...state?.job, ...patch } as Job);
  const q = queuedMs(job);
  // A step seen in the first state we hold is older than this page: no time for it.
  const at = state && q !== null ? Math.max(0, now - q) : null;
  // Arrival is queuedAt itself, the clock's zero, so its time is known even on the first state.
  const added = newMilestones(state?.job ?? null, job).map((m) => ({
    ...m,
    at: m.key === 'arrived' && q !== null ? 0 : at,
  }));
  const doneAt = isFinished(job.status)
    ? (state?.doneAt ?? (job.reconciledAt ? Date.parse(job.reconciledAt) : now))
    : null;
  return { job, events: [...(state?.events ?? []), ...added], doneAt };
}

type WireEvent =
  | { type: 'snapshot'; job: Job }
  | ({ type: 'progress'; id: string } & Partial<Job>);

// Close codes after which retrying is pointless: done, bad token, not ours.
const FINAL = new Set([1000, 4401, 4404]);

// Follows one job over the WebSocket. The snapshot sent after every (re)connect is the truth
// (events are at most once), so a reconnect just applies the new snapshot.
export function useJobEvents(initial: Job) {
  const [state, dispatch] = useReducer(
    (s: State | null, a: Action) => apply(s, a),
    null,
    () => apply(null, { job: initial, now: Date.now() }),
  ) as [State, (a: Action) => void];
  const [live, setLive] = useState(false);
  const { id } = initial;

  useEffect(() => {
    let ws: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 500;
    let stopped = false;

    const connect = () => {
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      const socket = new WebSocket(
        `${scheme}://${location.host}/api/jobs/${id}/events`,
      );
      ws = socket;
      socket.onopen = () =>
        socket.send(JSON.stringify({ token: getUser().token }));
      socket.onmessage = (e) => {
        const msg = JSON.parse(e.data) as WireEvent;
        const now = Date.now();
        if (msg.type === 'snapshot') {
          delay = 500;
          setLive(true);
          dispatch({ job: msg.job, now });
        } else if (msg.type === 'progress') {
          const { type: _t, id: _id, ...patch } = msg;
          dispatch({ patch, now });
        }
      };
      socket.onclose = (e) => {
        setLive(false);
        if (stopped || FINAL.has(e.code)) return;
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 5000);
      };
    };

    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = null;
        ws.close();
      }
    };
  }, [id]);

  return { ...state, live };
}

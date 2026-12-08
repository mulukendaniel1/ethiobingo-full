// P5-E: fakes for the heartbeat worker. fakeWorkers() stands in for createWorker (autoDraw.js): every worker made is recorded
// with what the page gave it (only the message callback), whether it was terminated, and beat() delivers 'beat' as
// heartbeatWorker.js would. runWorker() runs the real heartbeatWorker.js source in a node:vm context whose only globals are a
// fake worker scope (self) and fake setInterval/clearInterval on a driven clock: nothing else exists there, so a fetch, an import
// or a token would fail or show.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

export function fakeWorkers() {
  const made = [];
  /** @param {(data: unknown) => void} onMessage */
  const createWorker = (onMessage, ...rest) => {
    const w = { onMessage, extraArgs: rest, terminated: false, terminatedAt: null };
    w.terminate = () => {
      if (!w.terminated) w.terminatedAt = made.events.length;
      w.terminated = true;
      made.events.push('terminate');
    };
    /** Delivers a message from the worker, as long as it runs. */
    w.send = (data) => {
      if (!w.terminated) onMessage(data);
    };
    w.beat = () => w.send('beat');
    made.push(w);
    made.events.push('create');
    return w;
  };
  made.events = [];
  return {
    made,
    createWorker,
    running: () => made.filter((w) => !w.terminated),
    /** 'beat' from every running worker. */
    beat() {
      for (const w of made) w.beat();
    },
  };
}

const WORKER_SOURCE = new URL('../heartbeatWorker.js', import.meta.url);

/** The real heartbeatWorker.js in an empty context: self, setInterval and clearInterval only, on a driven clock. */
export function runWorker() {
  const posted = [];
  const listeners = [];
  const timers = new Map();
  let now = 0;
  let nextId = 1;
  const self = {
    postMessage: (m) => posted.push(m),
    addEventListener: (type, fn) => listeners.push({ type, fn }),
  };
  const context = vm.createContext({
    self,
    setInterval: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms, due: now + ms });
      return id;
    },
    clearInterval: (id) => {
      timers.delete(id);
    },
  });
  const source = readFileSync(WORKER_SOURCE, 'utf8');
  vm.runInContext(source, context, { filename: 'heartbeatWorker.js' });
  return {
    source,
    posted,
    listeners,
    timers,
    /** A message from the page. */
    message: (data) => {
      for (const l of listeners) if (l.type === 'message') l.fn({ data });
    },
    /** Moves the clock: every interval due fires, in order. */
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let due = null;
        for (const [id, t] of timers) if (t.due <= end && (due === null || t.due < due.t.due)) due = { id, t };
        if (due === null) break;
        now = due.t.due;
        due.t.due += due.t.ms;
        due.t.fn();
      }
      now = end;
    },
  };
}

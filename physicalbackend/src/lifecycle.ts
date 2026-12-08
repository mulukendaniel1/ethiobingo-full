// Start-up and shut-down bookkeeping. No drivers here, so it is tested without any service running.
// Each resource registers a stop step right after it has started. Shutdown runs the steps in reverse
// order (last started, first stopped), keeps going if one step fails, runs only once, and forces the
// process to exit if the steps take too long.
import { log as defaultLog } from './lib/log.ts';

export interface StopStep {
  readonly name: string;
  readonly run: () => Promise<void>;
}

export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface Lifecycle {
  add(name: string, run: () => Promise<void>): void;
  // Runs every registered step once. Later calls return the same promise. Exit code is 0 only if every step succeeded.
  shutdown(reason: string, requestedCode?: number): Promise<void>;
}

export interface LifecycleOptions {
  readonly exit: (code: number) => void;
  readonly timeoutMs?: number; // default 10000
  readonly logger?: Logger;
}

export function createLifecycle(opts: LifecycleOptions): Lifecycle {
  const steps: StopStep[] = [];
  const logger = opts.logger ?? defaultLog;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let running: Promise<void> | null = null;

  async function runAll(reason: string, requestedCode: number): Promise<void> {
    logger.info('shutting down', { reason });
    let code = requestedCode;
    const timer = setTimeout(() => {
      logger.error('shutdown timed out, forcing exit', { timeoutMs });
      opts.exit(1);
    }, timeoutMs);
    timer.unref?.();
    for (const step of [...steps].reverse()) {
      try {
        await step.run();
        logger.info('stopped', { step: step.name });
      } catch (err) {
        code = 1;
        logger.error('stop step failed', { step: step.name, error: err instanceof Error ? err.message : 'unknown error' });
      }
    }
    clearTimeout(timer);
    opts.exit(code);
  }

  return {
    add(name, run) {
      if (running) throw new Error('cannot register a stop step during shutdown');
      steps.push({ name, run });
    },
    shutdown(reason, requestedCode = 0) {
      running ??= runAll(reason, requestedCode);
      return running;
    },
  };
}

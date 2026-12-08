// @ts-check
// P5-E: the heartbeat clock of the operator dashboard (plan section 7). A dedicated worker, because a page's own timers are slowed in a
// background tab and a worker's are not. It only says 'beat' every 5 s: it sends no request, imports nothing and never sees the
// token; autoDraw.js answers each beat with at most one heartbeat request through api.js. The only message it accepts is 'stop'.
(() => {
  const EVERY_MS = 5000; // physicalbackend HEARTBEAT_EVERY_MS
  const scope = /** @type {{ postMessage(m: string): void, addEventListener(type: 'message', fn: (e: { data: unknown }) => void): void }} */ (/** @type {unknown} */ (self));
  const id = setInterval(() => scope.postMessage('beat'), EVERY_MS);
  scope.addEventListener('message', (e) => {
    if (e.data === 'stop') clearInterval(id);
  });
})();

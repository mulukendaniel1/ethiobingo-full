// Mounts the money routes (src/routes/payments.ts, P5-H) as an Elysia plugin: src/server.ts composes it next to the other plugins.
// parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field limits always apply.
// The recordings and the close are non-GET, so their handlers run inside withSession and their writes are fenced on the caller's
// token (src/http/logoutRoutes.ts); the two views are reads.
import { Elysia } from 'elysia';
import { createPaymentHandlers, type PaymentRouteDeps } from '../routes/payments.ts';
import { withSession } from './logoutRoutes.ts';

export function paymentRoutes(deps: PaymentRouteDeps) {
  const h = createPaymentHandlers(deps);
  return new Elysia({ name: 'physical-payments' })
    .get('/money', ({ request }) => h.money(request))
    .get('/rounds/:roundId/payments', ({ request, params }) => h.roundPayments(request, params))
    .post('/payouts/:payoutId/paid', ({ request, params }) => withSession(request, () => h.payPayout(request, params)), { parse: 'none' })
    .post('/refunds/:refundId/paid', ({ request, params }) => withSession(request, () => h.payRefund(request, params)), { parse: 'none' })
    .post('/rounds/:roundId/close', ({ request, params }) => withSession(request, () => h.close(request, params)), { parse: 'none' });
}

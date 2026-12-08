// Mounts the operator subscription routes (src/routes/subscriptions.ts) as an Elysia plugin: composeApp(...).use(subscriptionRoutes(...)).
// parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field limits always apply.
// Every non-GET route runs its handler inside withSession, so its writes are fenced on the caller's token (src/http/logoutRoutes.ts).
import { Elysia } from 'elysia';
import { createSubscriptionHandlers, type SubscriptionRouteDeps } from '../routes/subscriptions.ts';
import { withSession } from './logoutRoutes.ts';

export function subscriptionRoutes(deps: SubscriptionRouteDeps) {
  const h = createSubscriptionHandlers(deps);
  const none = { parse: 'none' } as const;
  return new Elysia({ name: 'physical-subscriptions' })
    .get('/subscriptions', ({ request }) => h.overview(request))
    .get('/subscriptions/history', ({ request }) => h.history(request))
    .get('/subscriptions/mine', ({ request }) => h.mine(request))
    .post('/subscriptions/payments', ({ request }) => withSession(request, () => h.submitPayment(request)), none)
    .patch('/subscriptions/gate', ({ request }) => withSession(request, () => h.setGate(request)), none)
    .patch('/subscriptions/plans/:planCode', ({ request, params }) => withSession(request, () => h.changePlan(request, params)), none)
    .post('/subscriptions/payments/:paymentId/approve', ({ request, params }) => withSession(request, () => h.approvePayment(request, params)), none)
    .post('/subscriptions/payments/:paymentId/reject', ({ request, params }) => withSession(request, () => h.rejectPayment(request, params)), none)
    .post('/subscriptions/operators/:userId/suspend', ({ request, params }) => withSession(request, () => h.suspend(request, params)), none)
    .post('/subscriptions/operators/:userId/reinstate', ({ request, params }) => withSession(request, () => h.reinstate(request, params)), none);
}

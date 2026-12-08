// Mounts the access routes (src/routes/access.ts) as an Elysia plugin: createApp(cfg, deps).use(accessRoutes(...)).
// Wiring it into src/app.ts and src/index.ts is a separate, approved integration step (it is shared with Stage 4G).
// parse: 'none' leaves the body unread, so src/http/request.ts is the only body parser and its size and field limits always apply.
// B3: every non-GET route runs its handler inside withSession, so its writes are fenced on the caller's token (src/http/logoutRoutes.ts).
import { Elysia } from 'elysia';
import { createAccessHandlers, type AccessRouteDeps } from '../routes/access.ts';
import { withSession } from './logoutRoutes.ts';

export function accessRoutes(deps: AccessRouteDeps) {
  const h = createAccessHandlers(deps);
  const none = { parse: 'none' } as const;
  return new Elysia({ name: 'physical-access' })
    .get('/session', ({ request }) => h.session(request))
    .get('/pin', ({ request }) => h.pinStatus(request))
    .post('/pin', ({ request }) => withSession(request, () => h.pinSet(request)), none)
    .post('/pin/change', ({ request }) => withSession(request, () => h.pinChange(request)), none)
    .get('/operators', ({ request }) => h.operatorList(request))
    .post('/operators', ({ request }) => withSession(request, () => h.operatorAdd(request)), none)
    .post('/operators/:userId/remove', ({ request, params }) => withSession(request, () => h.operatorRemove(request, params)), none)
    .post('/operators/:userId/pin-reset', ({ request, params }) => withSession(request, () => h.pinReset(request, params)), none)
    .get('/settings', ({ request }) => h.settingsList(request))
    .patch('/settings/:key', ({ request, params }) => withSession(request, () => h.settingsUpdate(request, params)), none);
}

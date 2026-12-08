// Access routes of the operator dashboard (B2): the caller's session, their PIN, the operator allowlist and the settings. Plain
// Request -> Response handlers with no framework dependency; src/http/accessRoutes.ts mounts them in Elysia.
// Every handler: requireAccess first (identity, role from the allowlist, permissions.ts, freshness, PIN), then validated input, then
// one approved service call. Any throw becomes a response in src/http/errors.ts. No response holds a PIN or a hash.
import { jsonResponse } from '../auth/guard.ts';
import { actionsFor, type Action } from '../domain/permissions.ts';
import { confirmPin, requireAccess, type AccessDeps, type AccessOptions } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam, readJsonObject } from '../http/request.ts';
import type { SettingsService } from '../services/settingsService.ts';
import type { AdminIdentity } from '../auth/types.ts';
import type { Role } from '../domain/permissions.ts';

export interface AccessRouteDeps extends AccessDeps {
  readonly settings: SettingsService;
}

type Caller = { readonly identity: AdminIdentity; readonly role: Role };
type Handler = (request: Request, params?: Record<string, string | undefined>) => Promise<Response>;

export function createAccessHandlers(deps: AccessRouteDeps) {
  // Access check (authentication, role, permissions.ts) -> body, when the route takes one -> ids in the path or body -> PIN, when
  // needed -> the work. Ids are checked before the PIN so a malformed request never spends a PIN attempt.
  const route = (
    action: Action,
    work: (caller: Caller, body: Record<string, unknown>, ids: Readonly<Record<string, string>>) => Promise<Response>,
    opts: { readonly fields?: readonly string[]; readonly access?: AccessOptions; readonly ids?: Readonly<Record<string, 'path' | 'body'>> } = {},
  ): Handler => async (request, params = {}) => {
    try {
      const access = await requireAccess(deps, request, action, opts.access);
      if (!access.ok) return access.response;
      const body = opts.fields === undefined ? {} : await readJsonObject(request, opts.fields);
      const ids: Record<string, string> = {};
      for (const [name, from] of Object.entries(opts.ids ?? {})) ids[name] = idParam(from === 'path' ? params[name] : body[name], name);
      const refused = await confirmPin(deps, access, body['pin']);
      if (refused !== null) return refused;
      return await work(access, body, ids);
    } catch (err) {
      return errorResponse(err, deps.logger);
    }
  };

  return {
    // GET /session: who the dashboard is talking to, as the server decides it.
    session: route('dashboard.view', async ({ identity, role }) =>
      jsonResponse(200, { userId: identity.userId, isMainAdmin: identity.isMainAdmin, role, actions: actionsFor(role), pinSet: await deps.pins.isSet(identity.userId) }),
    ),

    // GET /pin
    pinStatus: route('dashboard.view', async ({ identity }) => jsonResponse(200, { set: await deps.pins.isSet(identity.userId) })),

    // POST /pin { newPin }: the caller's own first PIN.
    pinSet: route('dashboard.view', async ({ identity }, body) => {
      await deps.pins.set({ actorId: identity.userId, pin: body['newPin'] });
      return jsonResponse(201, { set: true });
    }, { fields: ['newPin'] }),

    // POST /pin/change { currentPin, newPin }
    pinChange: route('dashboard.view', async ({ identity }, body) => {
      await deps.pins.change({ actorId: identity.userId, currentPin: body['currentPin'], newPin: body['newPin'] });
      return jsonResponse(200, { changed: true });
    }, { fields: ['currentPin', 'newPin'] }),

    // POST /operators/:userId/pin-reset { pin }: main admin, fresh, their own PIN.
    pinReset: route('operator.manage', async ({ identity }, _body, ids) => {
      await deps.pins.reset({ actorId: identity.userId, userId: ids['userId']! });
      return jsonResponse(200, { reset: true });
    }, { fields: ['pin'], ids: { userId: 'path' } }),

    // GET /operators: main admin, fresh; reading needs no PIN.
    operatorList: route('operator.manage', async () =>
      jsonResponse(200, { operators: (await deps.operators.list()).map((o) => ({ userId: o.userId, addedBy: o.addedBy, addedAt: o.addedAt })) }),
    { access: { read: true } }),

    // POST /operators { userId, pin }
    operatorAdd: route('operator.manage', async ({ identity }, _body, ids) => {
      await deps.operators.add({ actorId: identity.userId, userId: ids['userId']! });
      return jsonResponse(201, { added: true });
    }, { fields: ['userId', 'pin'], ids: { userId: 'body' } }),

    // POST /operators/:userId/remove { pin }
    operatorRemove: route('operator.manage', async ({ identity }, _body, ids) => {
      await deps.operators.remove({ actorId: identity.userId, userId: ids['userId']! });
      return jsonResponse(200, { removed: true });
    }, { fields: ['pin'], ids: { userId: 'path' } }),

    // GET /settings: every role sees the approved values.
    settingsList: route('dashboard.view', async () => jsonResponse(200, { settings: await deps.settings.list() })),

    // PATCH /settings/:key { value, expectedVersion, pin }: main admin, fresh, PIN.
    settingsUpdate: route('settings.change', async ({ identity }, body, ids) => {
      const setting = await deps.settings.update({ actorId: identity.userId, key: ids['key']!, value: body['value'], expectedVersion: body['expectedVersion'] });
      return jsonResponse(200, { setting });
    }, { fields: ['value', 'expectedVersion', 'pin'], ids: { key: 'path' } }),
  } satisfies Record<string, Handler>;
}

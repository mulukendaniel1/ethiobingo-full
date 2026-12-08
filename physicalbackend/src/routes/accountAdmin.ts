// Main admin routes for Physical-owned operator accounts (B3c). Plain Request -> Response handlers; src/http/accountAdminRoutes.ts
// mounts them. The same checks as the other operator.manage writes (src/routes/access.ts): requireAccess (authentication through the
// existing Main Admin sign-in, role from permissions.ts: main admin only, fresh check), then the body, then the main admin's own PIN,
// then one AccountAdminService call. A Physical operator session is never a main admin, so it always gets 403.
//   GET  /operators/accounts                  (B3d) no PIN: reading, like GET /operators     200 { accounts: [{ ...account, onAllowlist, suspended }] }
//   POST /operators/accounts                  { username, fullName, phone, location, pin }   201 { account, temporaryPassword }
//   POST /operators/:userId/password-reset    { pin }                                        200 { account, temporaryPassword }
// The temporary password is in this answer only (Cache-Control: no-store); no answer holds a hash or a token. Bodies are read by
// src/http/request.ts: only the fields named here, so nothing else the client sends (role, version, a password) is ever read.
import { jsonResponse } from '../auth/guard.ts';
import type { StoredAccount } from '../db/accountRepository.ts';
import { confirmPin, requireAccess, type AccessDeps } from '../http/access.ts';
import { errorResponse } from '../http/errors.ts';
import { idParam, readJsonObject } from '../http/request.ts';
import type { AccountAdminService, IssuedTemporaryPassword } from '../services/accountAdminService.ts';

export interface AccountAdminRouteDeps extends AccessDeps {
  readonly accountAdmin: AccountAdminService;
}

export const adminAccountDto = (a: StoredAccount) => ({
  userId: a.userId, username: a.username, fullName: a.fullName, location: a.location, phone: a.phoneE164, mustChangePassword: a.mustChangePassword, version: a.version,
});
const issuedDto = (i: IssuedTemporaryPassword) => ({ account: adminAccountDto(i.account), temporaryPassword: i.temporaryPassword });
const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export function createAccountAdminHandlers(deps: AccountAdminRouteDeps) {
  return {
    async list(request: Request): Promise<Response> {
      try {
        const access = await requireAccess(deps, request, 'operator.manage', { read: true });
        if (!access.ok) return access.response;
        const listed = await deps.accountAdmin.list();
        return jsonResponse(200, { accounts: listed.map((l) => ({ ...adminAccountDto(l.account), createdAt: l.account.createdAt, createdBy: l.account.createdBy, onAllowlist: l.onAllowlist, suspended: l.suspended })) }, NO_STORE);
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },
    async create(request: Request): Promise<Response> {
      try {
        const access = await requireAccess(deps, request, 'operator.manage');
        if (!access.ok) return access.response;
        const body = await readJsonObject(request, ['username', 'fullName', 'phone', 'location', 'pin']);
        const refused = await confirmPin(deps, access, body['pin']);
        if (refused !== null) return refused;
        const issued = await deps.accountAdmin.create({
          actorId: access.identity.userId, username: body['username'], fullName: body['fullName'], phone: body['phone'], location: body['location'],
        });
        return jsonResponse(201, issuedDto(issued), NO_STORE);
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },
    async resetPassword(request: Request, params: Record<string, string | undefined>): Promise<Response> {
      try {
        const access = await requireAccess(deps, request, 'operator.manage');
        if (!access.ok) return access.response;
        const body = await readJsonObject(request, ['pin']);
        const userId = idParam(params['userId'], 'userId');
        const refused = await confirmPin(deps, access, body['pin']);
        if (refused !== null) return refused;
        const issued = await deps.accountAdmin.resetPassword({ actorId: access.identity.userId, userId });
        return jsonResponse(200, issuedDto(issued), NO_STORE);
      } catch (err) {
        return errorResponse(err, deps.logger);
      }
    },
  };
}

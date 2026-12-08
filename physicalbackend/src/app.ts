// UNVERIFIED: needs elysia and @elysiajs/cors installed. The authentication logic it uses
// (src/auth, src/routes/identity.ts) has no framework dependency and is tested without Elysia.
import { Elysia } from 'elysia';
import { cors } from '@elysiajs/cors';
import type { PhysicalConfig } from './config.ts';
import type { AdminAuthenticator } from './auth/authenticator.ts';
import type { AuditLog } from './lib/audit.ts';
import { log } from './lib/log.ts';
import { createIdentityHandler } from './routes/identity.ts';

export interface AppDeps {
  readonly auth: AdminAuthenticator;
  readonly audit: AuditLog; // PostgreSQL backed. Routes that change state will write to it.
}

export function createApp(cfg: PhysicalConfig, deps: AppDeps) {
  const identity = createIdentityHandler(deps.auth); // cached check. Sensitive routes will use { fresh: true }.
  return new Elysia()
    .use(
      cors({
        origin: [...cfg.allowedOrigins],
        methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'Last-Event-ID'],
      }),
    )
    .onError(({ code, error }) => {
      log.error('request failed', { code, error });
      return { error: 'Internal server error' };
    })
    .get('/health', () => ({ status: 'ok', service: 'physicalbackend' }))
    .get('/auth/me', ({ request }) => identity(request));
}

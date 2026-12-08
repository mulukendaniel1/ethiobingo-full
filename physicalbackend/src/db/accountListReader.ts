// B3d: the main admin's list of Physical-owned operator accounts (GET /operators/accounts, src/routes/accountAdmin.ts). Read only,
// one statement outside any transaction. Each account with what decides whether it can work:
//   onAllowlist  it has an allowlist entry that is not removed (src/db/accountSessionReader.ts ON_ALLOWLIST, without the session's
//                start time: the list describes the account, not a session)
//   suspended    its subscription is suspended (the same condition as SUSPENDED there)
// Never a password hash or a session token: the columns are named one by one. The sign-in lockout lives in Redis and is not read here
// (owner decision 2026-12-06).
import { rowToAccount, type StoredAccount } from './accountRepository.ts';
import type { SqlQueryable } from './pgTypes.ts';

export const ACCOUNT_LIST_LIMIT = 500;

const ACCOUNT_LIST_SQL = `SELECT a.user_id, a.username, a.phone_e164, a.full_name, a.location, a.must_change_password, a.password_changed_at,
       a.created_by, a.created_at, a.version,
       EXISTS (SELECT 1 FROM physical_operators o WHERE o.user_id = a.user_id AND o.removed_at IS NULL) AS on_allowlist,
       EXISTS (SELECT 1 FROM physical_operator_subscriptions u WHERE u.user_id = a.user_id AND u.suspended_at IS NOT NULL) AS suspended
  FROM physical_operator_accounts a
 ORDER BY a.username
 LIMIT ${ACCOUNT_LIST_LIMIT}`;

export interface ListedAccount {
  readonly account: StoredAccount;
  readonly onAllowlist: boolean;
  readonly suspended: boolean;
}

export async function listAccounts(db: SqlQueryable): Promise<ListedAccount[]> {
  const res = await db.query(ACCOUNT_LIST_SQL);
  return (res.rows as Array<Record<string, unknown>>).map((row) => {
    if (typeof row['on_allowlist'] !== 'boolean' || typeof row['suspended'] !== 'boolean') throw new Error('account list: unexpected row');
    return { account: rowToAccount(row), onAllowlist: row['on_allowlist'], suspended: row['suspended'] };
  });
}

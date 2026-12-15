import { Pool } from 'pg';

/** Grants or removes a staff role by alias: `pnpm seed:staff <alias> MODERATOR|SUPER_ADMIN|NONE`. */
async function main() {
  const [alias, role] = process.argv.slice(2);
  if (!alias || !['MODERATOR', 'SUPER_ADMIN', 'NONE'].includes(role ?? '')) {
    console.error('Usage: pnpm seed:staff <alias> MODERATOR|SUPER_ADMIN|NONE');
    process.exitCode = 1;
    return;
  }
  const url = process.env.VAULT_MIGRATION_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL ?? process.env.VAULT_DATABASE_URL;
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 8000 });
  try {
    const { rows: [user] } = await pool.query<{ id: string }>('SELECT id FROM identity_vault.users WHERE name = $1', [alias.toLowerCase()]);
    if (!user) throw new Error('Alias not found');
    if (role === 'NONE') await pool.query('DELETE FROM identity_vault.staff_roles WHERE user_id = $1', [user.id]);
    else await pool.query(`INSERT INTO identity_vault.staff_roles (user_id, role) VALUES ($1, $2)
      ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role`, [user.id, role]);
    console.log(`Role for @${alias}: ${role}. Staff access becomes active after the account enables two-factor authentication.`);
  } finally { await pool.end(); }
}
void main().catch(error => { console.error('Failed:', error instanceof Error ? error.message.replace(/postgres(ql)?:\/\/\S+/g, '<url>') : 'unknown'); process.exitCode = 1; });

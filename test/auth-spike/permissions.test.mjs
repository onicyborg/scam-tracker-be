import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Redis } from 'ioredis';
import pg from 'pg';
import { reservePhoneDelivery } from '../../dist/src/phone-rate-limit.js';

test('ordinary runtime cannot read vault and audit writer cannot mutate history', async () => {
  const db = new pg.Client({ connectionString: process.env.AUTH_SPIKE_DATABASE_URL });
  await db.connect();
  const name = randomBytes(8).toString('hex');
  const appRole = 'auth_app_' + name;
  const vaultRole = 'auth_vault_' + name;
  try {
    await db.query('BEGIN');
    await db.query(`CREATE ROLE ${appRole} NOLOGIN; CREATE ROLE ${vaultRole} NOLOGIN`);
    await db.query(`GRANT USAGE ON SCHEMA identity_vault TO ${vaultRole}`);
    await db.query(`GRANT INSERT ON identity_vault.identity_access_logs TO ${vaultRole}`);
    const userId = randomUUID();
    await db.query(`insert into identity_vault.users(id,name,email,email_ciphertext) values($1,$2,$2,'synthetic')`, [userId,name]);
    await db.query("insert into identity_vault.staff_roles(user_id,role) values($1,'MODERATOR')", [userId]);
    await db.query("update identity_vault.staff_roles set role='SUPER_ADMIN' where user_id=$1", [userId]);
    await db.query("delete from identity_vault.staff_roles where user_id=$1", [userId]);
    const changes = await db.query(`select previous_role, next_role, database_actor=session_user as actor_recorded
      from identity_vault.staff_role_audit where user_id=$1 order by id`, [userId]);
    assert.deepEqual(changes.rows, [
      { previous_role:null, next_role:'MODERATOR', actor_recorded:true },
      { previous_role:'MODERATOR', next_role:'SUPER_ADMIN', actor_recorded:true },
      { previous_role:'SUPER_ADMIN', next_role:null, actor_recorded:true },
    ]);
    await db.query('SAVEPOINT test_grants');
    await db.query(`SET LOCAL ROLE ${appRole}`);
    await assert.rejects(db.query('SELECT email FROM identity_vault.users'), { code: '42501' });
    await db.query('ROLLBACK TO SAVEPOINT test_grants');
    await db.query(`SET LOCAL ROLE ${vaultRole}`);
    await db.query(
      'INSERT INTO identity_vault.identity_access_logs (id, actor_id, target_id, purpose, reauth_at) VALUES ($1,$2,$3,$4,now())',
      [randomUUID(), randomUUID(), randomUUID(), 'ACCOUNT_RECOVERY'],
    );
    await db.query('SAVEPOINT audit_write');
    await assert.rejects(db.query('DELETE FROM identity_vault.staff_role_audit'), { code: '42501' });
    await db.query('ROLLBACK TO SAVEPOINT audit_write');
    await assert.rejects(db.query('DELETE FROM identity_vault.identity_access_logs'), { code: '42501' });
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});

test('Redis atomically limits phone issuance across users and numbers', async () => {
  const url = process.env.AUTH_SPIKE_REDIS_URL;
  assert(url, 'AUTH_SPIKE_REDIS_URL must target the isolated Redis instance');
  const redis = new Redis(url);
  try {
    const reserve = reservePhoneDelivery(redis);
    const prefix = randomUUID();
    const same = [prefix + ':a', prefix + ':phone', prefix + ':ip'];
    const results = await Promise.all([reserve(same), reserve(same)]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal(await reserve([prefix + ':b', prefix + ':phone', prefix + ':ip']), false);
    assert.equal(await reserve([prefix + ':b', prefix + ':other', prefix + ':ip']), true);
  } finally {
    await redis.quit();
  }
});

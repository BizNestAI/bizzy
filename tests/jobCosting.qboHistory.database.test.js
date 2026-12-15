/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';

test('history writes preserve immutable identity and restricted grants', { timeout: 60000 }, async t => {
  const container = `bizzi-qbo-history-${process.pid}-${Date.now()}`;
  const docker = (args, input, allowFailure = false) => {
    const result = spawnSync('docker', args, { input, encoding: 'utf8', timeout: 30000 });
    if (!allowFailure) assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const sql = (input, allowFailure = false) => docker(['exec', '-i', container, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt'], input, allowFailure);
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const OTHER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const NEW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const row = (overrides = {}) => ({ id: ID, business_id: A, realm_id: 'realm', qbo_env: 'production', qbo_txn_type: 'Invoice', qbo_txn_id: '42', date: '2026-12-01', vendor: 'Original', description: 'Invoice', amount_minor: 150000, revenue_minor: 150000, cost_minor: 0, gl_accounts: [], currency: 'USD', status: 'posted', source_updated_at: '2026-12-15T12:00:00Z', updated_at: '2026-12-15T12:00:00Z', ...overrides });
  const replace = (rows, { business = A, realm = 'realm', env = 'production', entity = 'Invoice', snapshot = '2026-12-15T13:00:00Z' } = {}) => `select replace_job_costing_qbo_history_entity('${business}','${realm}','${env}','${entity}','2025-12-16','2026-12-15','${snapshot}',$json$${JSON.stringify(rows)}$json$::jsonb);`;
  const write = (rows, options, allowFailure = false) => sql('set role service_role;' + replace(rows, options), allowFailure);
  const allRows = () => JSON.parse(sql("select coalesce(jsonb_agg(to_jsonb(h) order by id),'[]') from job_costing_qbo_history h;").stdout);
  const reset = () => sql(`truncate job_costing_qbo_history;update quickbooks_tokens set realm_id='realm',qbo_env='production';`);
  try {
    docker(['run', '--pull=never', '-d', '--name', container, '--network', 'none', '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17']);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!docker(['exec', container, 'pg_isready', '-U', 'postgres'], undefined, true).status) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    sql(`create role anon;create role authenticated;create role service_role bypassrls;
      create table quickbooks_tokens(business_id uuid unique,realm_id text,qbo_env text,is_active boolean,status text);
      insert into quickbooks_tokens values('${A}','realm','production',true,'active'),('${B}','realm','production',true,'active');
      grant usage on schema public to anon,authenticated,service_role;grant select on quickbooks_tokens to service_role;
      alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
      alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
    sql(readFileSync('supabase/migrations/20261216010000_job_costing_qbo_history.sql', 'utf8'));

    await t.test('installation is empty; effective table/function grants remain service-only', () => {
      assert.deepEqual(allRows(), []);
      const signature = 'replace_job_costing_qbo_history_entity(uuid,text,text,text,date,date,timestamptz,jsonb)';
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const expected = role === 'service_role' ? 't' : 'f';
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) {
          assert.equal(sql(`select has_table_privilege('${role}','job_costing_qbo_history','${privilege}');`).stdout.trim(), expected);
        }
        assert.equal(sql(`select has_function_privilege('${role}','${signature}','EXECUTE');`).stdout.trim(), expected);
      }
      assert.equal(sql(`select exists(select 1 from pg_proc p,lateral aclexplode(p.proacl) a where p.oid='${signature}'::regprocedure and a.grantee=0 and a.privilege_type='EXECUTE');`).stdout.trim(), 'f');
      assert.equal(sql("select relrowsecurity from pg_class where oid='job_costing_qbo_history'::regclass;").stdout.trim(), 't');
      assert.equal(sql(`select prosecdef from pg_proc where oid='${signature}'::regprocedure;`).stdout.trim(), 'f');
      assert.notEqual(sql('set role anon;select * from job_costing_qbo_history;', true).status, 0);
      assert.notEqual(sql('set role authenticated;' + replace([]), true).status, 0);
    });

    await t.test('same UUID and complete identity can refresh repeatedly; stale snapshots cannot overwrite', () => {
      reset();write([row()]);
      const refreshed = row({ revenue_minor: 200000, amount_minor: 200000, vendor: 'Updated', source_updated_at: '2026-12-15T13:00:00Z', updated_at: '2026-12-15T13:00:00Z' });
      write([refreshed]);write([refreshed]);
      const expected = allRows();
      assert.equal(expected.length, 1);assert.equal(expected[0].id, ID);assert.equal(expected[0].revenue_minor, 200000);
      write([row()], { snapshot: '2026-12-15T12:00:00Z' });
      assert.deepEqual(allRows(), expected);
      write([], { snapshot: '2026-12-15T12:30:00Z' });
      assert.deepEqual(allRows(), expected);
    });

    await t.test('same QuickBooks identity with a different supplied UUID refreshes without moving the stored UUID', () => {
      reset();write([row()]);
      write([row({ id: OTHER_ID, revenue_minor: 240000, updated_at: '2026-12-15T14:00:00Z', source_updated_at: '2026-12-15T14:00:00Z' })], { snapshot: '2026-12-15T14:00:00Z' });
      const actual = allRows();
      assert.equal(actual.length, 1);assert.equal(actual[0].id, ID);assert.equal(actual[0].revenue_minor, 240000);assert.equal(actual[0].status, 'posted');
      // Repeating an old alternate-UUID snapshot must not tombstone the canonical row.
      const before = allRows();write([row({ id: OTHER_ID })]);assert.deepEqual(allRows(), before);
    });

    for (const boundary of ['business', 'realm', 'environment', 'QuickBooks transaction', 'entity type']) {
      await t.test(`UUID collision across ${boundary} is rejected and the full snapshot is intact`, () => {
        reset();
        const original = row(boundary === 'business' ? { business_id: B } : boundary === 'entity type' ? { qbo_txn_type: 'Bill' } : {});
        write([original], { business: original.business_id, entity: original.qbo_txn_type });
        const realm = boundary === 'realm' ? 'new-realm' : 'realm';
        const env = boundary === 'environment' ? 'sandbox' : 'production';
        if (boundary === 'realm' || boundary === 'environment') sql(`update quickbooks_tokens set realm_id='${realm}',qbo_env='${env}' where business_id='${A}';`);
        // A current-scope row would be inactivated, and a fresh row inserted, if
        // a collision were silently skipped rather than aborting the replacement.
        write([row({ id: OTHER_ID, realm_id: realm, qbo_env: env, qbo_txn_id: 'survivor' })], { realm, env, snapshot: '2026-12-15T11:00:00Z' });
        const before = allRows();
        const collision = row({ realm_id: realm, qbo_env: env, qbo_txn_id: boundary === 'QuickBooks transaction' ? 'different-transaction' : '42', revenue_minor: 999999, updated_at: '2026-12-15T14:00:00Z', source_updated_at: '2026-12-15T14:00:00Z' });
        const fresh = row({ ...collision, id: NEW_ID, qbo_txn_id: 'fresh' });
        const failed = write([fresh, collision], { realm, env, snapshot: '2026-12-15T14:00:00Z' }, true);
        assert.notEqual(failed.status, 0);assert.match(failed.stderr, /history_identity_conflict/);
        assert.deepEqual(allRows(), before);
      });
    }

    await t.test('invalid incoming scope/connection still rejects before writes', () => {
      reset();write([row()]);const before = allRows();
      assert.match(write([row({ business_id: B })], {}, true).stderr, /invalid_history_rows/);
      assert.match(write([], { realm: 'foreign-realm' }, true).stderr, /invalid_history_scope/);
      assert.deepEqual(allRows(), before);
    });

    await t.test('a concurrent unseen UUID collision cannot select a foreign row as an update target', async () => {
      reset();
      write([row({ business_id: B, id: OTHER_ID, qbo_txn_id: 'survivor' })], { business: B });
      const writer = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt'], { stdio: ['pipe', 'pipe', 'pipe'] });
      const done = once(writer, 'close');let stderr = '';writer.stderr.on('data', chunk => { stderr += chunk; });writer.stdout.resume();
      writer.stdin.end("set application_name='history-collision-writer';begin;set local role service_role;" + replace([row()]) + 'select pg_sleep(1);commit;');
      let sleeping = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        sleeping = sql("select exists(select 1 from pg_stat_activity where application_name='history-collision-writer' and wait_event='PgSleep');").stdout.trim() === 't';
        if (sleeping) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(sleeping, 'first transaction must hold the unseen UUID before the second scope writes');
      const failed = write([row({ business_id: B, revenue_minor: 999999 })], { business: B }, true);
      const [exitCode] = await done;assert.equal(exitCode, 0, stderr);
      assert.notEqual(failed.status, 0);assert.match(failed.stderr, /duplicate key value violates unique constraint.*job_costing_qbo_history_pkey/);
      const rows = allRows();assert.equal(rows.length, 2);
      assert.equal(rows.find(r => r.id === ID).business_id, A);assert.equal(rows.find(r => r.id === ID).revenue_minor, 150000);
      assert.equal(rows.find(r => r.id === OTHER_ID).status, 'posted');assert.equal(rows.find(r => r.id === OTHER_ID).revenue_minor, 150000);
    });

    await t.test('successful empty replacement still inactivates only its scoped stale rows', () => {
      reset();write([row()]);write([row({ business_id: B, id: OTHER_ID })], { business: B });
      write([], { snapshot: '2099-01-01T00:00:00Z' });
      const rows = allRows();assert.equal(rows.find(r => r.business_id === A).status, 'inactive');assert.equal(rows.find(r => r.business_id === B).status, 'posted');
    });
  } finally {
    docker(['rm', '-f', container], undefined, true);
  }
});

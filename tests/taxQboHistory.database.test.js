/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Tax history migration preserves tenant identity, review sources, deduplication and service-only access', { timeout: 120_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bizzi-tax-history-test-'));
  const container = `bizzi-tax-history-${process.pid}-${Date.now()}`;
  const run = (command, args, input, allowFailure = false) => {
    const result = spawnSync(command, args, { input, encoding: 'utf8', timeout: 40_000 });
    if (!allowFailure) assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const sql = (input, allowFailure = false) => run('docker', ['exec', '-i', container, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt'], input, allowFailure);
  const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
  const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', BANK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const row = (extra = {}) => {
    const r = { id: ID, business_id: A, realm_id: 'realm', qbo_env: 'production', qbo_txn_type: 'Purchase', qbo_txn_id: '42', qbo_line_id: '1', date: '2026-01-01', status: 'posted', source_updated_at: '2026-12-15T12:00:00Z', updated_at: '2026-12-15T12:00:00Z', ...extra };
    r.bank_context = { id: r.id, business_id: r.business_id, date: r.date, pending: false, is_archived: false, name: 'Synthetic expense', amount: -100, signed_amount: -100, raw: { tax_history: {
      transactionId: r.id, businessId: r.business_id, qboTxnId: r.qbo_txn_id, qboTxnType: r.qbo_txn_type, qboLineId: r.qbo_line_id,
      metadata: { realm_id: r.realm_id, qbo_env: r.qbo_env },
    } } };
    return r;
  };
  const replace = (rows, scope = {}) => {
    const s = { business: A, realm: 'realm', env: 'production', snapshot: '2026-12-15T13:00:00Z', ...scope };
    return `set role service_role;select replace_tax_qbo_history_entity('${s.business}','${s.realm}','${s.env}','Purchase',2026,'${s.snapshot}',$json$${JSON.stringify(rows)}$json$);reset role;`;
  };
  const switchScope = (business, realm = 'realm', env = 'production') => sql(`delete from quickbooks_tokens where business_id='${business}';insert into quickbooks_tokens(business_id,realm_id,qbo_env,is_active,status,access_token,refresh_token) values('${business}','${realm}','${env}',true,'active','local','local');`);
  const state = () => sql("select coalesce(jsonb_agg(to_jsonb(h) order by id),'[]') from tax_qbo_history h;").stdout.trim();
  try {
    // Reuse the captured production catalog and its dependency builder, with
    // actual Tax tables, triggers, constraints and review RPC definitions.
    for (const file of ['catalog.json', 'supplement.json', 'scope-roots.json']) copyFileSync(`tests/fixtures/stalePendingProduction/${file}`, join(directory, file));
    const catalog = JSON.parse(readFileSync(join(directory, 'catalog.json')));
    const roots = JSON.parse(readFileSync(join(directory, 'scope-roots.json')));
    roots.relations = [...new Set([...roots.relations, 'transaction_tax_classifications', 'tax_classification_overrides', 'tax_classification_run_items', 'tax_adjustments'])];
    const names = ['apply_grouped_tax_deduction_decision', 'tax_vehicle_command_plan', 'get_tax_deduction_transaction_drilldown', 'apply_bizzi_operator_tax_decision', 'guard_tax_classification_run_item_identity', 'tax_vehicle_command_state', 'apply_grouped_tax_category_decision'];
    roots.functions = [...new Set([...roots.functions, ...catalog.functions.filter(f => names.includes(f.signature.split('(')[0])).map(f => f.signature)])];
    writeFileSync(join(directory, 'scope-roots.json'), JSON.stringify(roots));
    run(process.execPath, ['scripts/buildStalePendingCatalogFixture.js', directory]);
    run('docker', ['run', '--pull=never', '-d', '--name', container, '--network', 'none', '-e', 'POSTGRES_USER=supabase_admin', '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17']);
    for (let i = 0; i < 100; i++) {
      const logs = run('docker', ['logs', container], undefined, true);
      if ((logs.stdout + logs.stderr).includes('PostgreSQL init process complete') && !run('docker', ['exec', container, 'pg_isready', '-U', 'supabase_admin'], undefined, true).status) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    sql(readFileSync(join(directory, 'prerequisites.sql'), 'utf8'));
    const migration = readFileSync('supabase/migrations/20261217010000_tax_qbo_history_workspace.sql', 'utf8');
    sql(`set role postgres;${migration}`);
    sql(readFileSync("supabase/migrations/20261218010000_tax_history_read_performance.sql", "utf8"));
    sql(`insert into business_profiles(id,business_name,industry,team_size,state) values('${A}','Synthetic A','trades',1,'NC'),('${B}','Synthetic B','trades',1,'NC');
      insert into quickbooks_tokens(business_id,realm_id,qbo_env,is_active,status,access_token,refresh_token) values('${A}','realm','production',true,'active','local','local'),('${B}','realm-b','production',true,'active','local','local');`);
    await t.test('install performs no import and grants only service access', () => {
      assert.equal(state(), '[]');
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const expected = role === 'service_role' ? 't' : 'f';
        for (const table of ['tax_qbo_history', 'tax_source_identities', 'tax_history_import_requests']) {
          assert.equal(sql(`select has_table_privilege('${role}','${table}','SELECT');`).stdout.trim(), expected);
          assert.equal(sql(`select has_table_privilege('${role}','${table}','INSERT');`).stdout.trim(), expected);
          assert.equal(sql(`select relrowsecurity from pg_class where oid='${table}'::regclass;`).stdout.trim(), 't');
        }
        for (const fn of ['replace_tax_qbo_history_entity(uuid,text,text,text,integer,timestamptz,jsonb)', 'claim_tax_history_imports(integer)'])
          assert.equal(sql(`select has_function_privilege('${role}','${fn}','EXECUTE');`).stdout.trim(), expected);
      }
      const functions = sql(`select count(*) from pg_proc where pronamespace='public'::regnamespace and proname in (${names.map(name => `'${name}'`).join(',')})
        and position('public.bank_transactions' in pg_get_functiondef(oid))=0
        and not has_function_privilege('authenticated',oid,'EXECUTE') and not has_function_privilege('anon',oid,'EXECUTE');`).stdout.trim();
      assert.equal(functions, String(names.length));
    });
    await t.test('historical source supports existing classification FK and repeat refresh keeps confirmed decisions', () => {
      sql(replace([row()]));
      sql(`insert into transaction_tax_classifications(business_id,transaction_id,tax_year,tax_category,classification_status,user_override,source) values('${A}','${ID}',2026,'bank_fees','user_confirmed',true,'user');`);
      sql(replace([row({ updated_at: '2026-12-15T14:00:00Z', source_updated_at: '2026-12-15T14:00:00Z' })], { snapshot: '2026-12-15T14:00:00Z' }));
      assert.equal(sql(`select classification_status||':'||user_override from transaction_tax_classifications where transaction_id='${ID}';`).stdout.trim(), 'user_confirmed:true');
      assert.equal(sql(`select count(*) from tax_transaction_bank_context where id='${ID}';`).stdout.trim(), '1');
      assert.notEqual(sql(`insert into transaction_tax_classifications(business_id,transaction_id,tax_year) values('${B}','${ID}',2026);`, true).status, 0);
    });
    for (const boundary of ['business', 'realm', 'environment', 'transaction', 'line']) await t.test(`${boundary} UUID collision aborts without touching existing rows`, () => {
      const extra = boundary === 'business' ? { business_id: B, realm_id: 'realm-b' } : boundary === 'realm' ? { realm_id: 'other' } : boundary === 'environment' ? { qbo_env: 'sandbox' } : boundary === 'transaction' ? { qbo_txn_id: 'other' } : { qbo_line_id: '2' };
      const scope = { business: extra.business_id || A, realm: extra.realm_id || 'realm', env: extra.qbo_env || 'production' };
      switchScope(scope.business, scope.realm, scope.env);
      const before = state();
      const failed = sql(replace([row(extra)], scope), true);
      assert.notEqual(failed.status, 0); assert.match(failed.stderr, /tax_history_identity_conflict/);
      assert.equal(state(), before);
      switchScope(A); switchScope(B, 'realm-b');
    });
    await t.test('different UUID for same QuickBooks line preserves the canonical source ID in nested context', () => {
      sql(replace([row({ id: BANK, updated_at: '2026-12-15T15:00:00Z', source_updated_at: '2026-12-15T15:00:00Z' })], { snapshot: '2026-12-15T15:00:00Z' }));
      assert.equal(sql(`select bank_context#>>'{raw,tax_history,transactionId}' from tax_qbo_history;`).stdout.trim(), ID);
      assert.equal(sql('select count(*) from tax_source_identities;').stdout.trim(), '1');
    });
    await t.test('later bank receipt is suppressed, voids remove eligibility, and realm switching hides old history', () => {
      sql(`insert into bank_transactions(id,business_id,plaid_item_id,plaid_account_id,plaid_transaction_id,date,name,amount,signed_amount,pending,is_archived,raw) values('${BANK}','${A}','item','account','txn','2026-01-01','Bank copy',-100,-100,false,false,'{}');
      insert into qbo_posted_transactions(business_id,transaction_id,realm_id,qbo_env,qbo_txn_type,qbo_txn_id,status) values('${A}','${BANK}','realm','production','Purchase','42','posted');`);
      assert.equal(sql('select count(*) from tax_transaction_bank_context;').stdout.trim(), '1');
      assert.equal(sql(`select count(*) from tax_transaction_bank_context where id='${ID}';`).stdout.trim(), '1');
      sql(replace([], { snapshot: '2026-12-15T16:00:00Z' }));
      assert.equal(sql('select count(*) from tax_transaction_bank_context where not is_archived;').stdout.trim(), '0');
      switchScope(A, 'other');
      assert.equal(sql(`select count(*) from tax_transaction_bank_context where id='${ID}';`).stdout.trim(), '0');
      assert.equal(sql(`select count(*) from tax_transaction_bank_context where id='${BANK}';`).stdout.trim(), '0');
    });
    await t.test('existing bank receipt remains canonical and bank raw metadata cannot impersonate an imported source', () => {
      switchScope(A);
      const existingBank = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', history = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      sql(`insert into bank_transactions(id,business_id,plaid_item_id,plaid_account_id,plaid_transaction_id,date,name,amount,signed_amount,pending,is_archived,raw) values('${existingBank}','${A}','item','account','bank-first','2026-01-01','Existing bank',-100,-100,false,false,'{"tax_history":{"businessId":"forged"},"tax_source_kind":"quickbooks_history"}');
        insert into qbo_posted_transactions(business_id,transaction_id,realm_id,qbo_env,qbo_txn_type,qbo_txn_id,status) values('${A}','${existingBank}','realm','production','Purchase','bank-first','posted');`);
      sql(replace([row({ id: history, qbo_txn_id: 'bank-first', updated_at: '2026-12-15T17:00:00Z' })], { snapshot: '2026-12-15T17:00:00Z' }));
      assert.equal(sql(`select canonical_bank_transaction_id from tax_qbo_history where id='${history}';`).stdout.trim(), existingBank);
      assert.equal(sql(`select count(*) from tax_transaction_bank_context where id='${history}';`).stdout.trim(), '0');
      assert.equal(sql(`select (raw->'tax_history') is null from tax_transaction_bank_context where id='${existingBank}';`).stdout.trim(), 't');
    });
    await t.test('view filters expose real tenant and source keys before JSON expansion', () => {
      const definition = sql("select pg_get_viewdef('tax_transaction_bank_context'::regclass,true);").stdout;
      assert.match(definition, /b.business_id/);
      assert.match(definition, /h.business_id/);
      assert.doesNotMatch(definition, /to_jsonb\(b\.\*\)/);
      const plan = JSON.parse(sql(`explain (format json) select id from tax_transaction_bank_context where business_id='${A}' and id='${ID}';`).stdout);
      const text = JSON.stringify(plan);
      assert.match(text, /tax_qbo_history/);
      assert.match(text, /id =/);
      assert.doesNotMatch(text, /ctx.business_id/);
      assert.equal(sql("select has_table_privilege('authenticated','tax_transaction_bank_context','SELECT');").stdout.trim(), 'f');
    });
    await t.test('expired final import attempt terminates instead of polling forever', () => {
      sql(`insert into tax_history_import_requests(business_id,tax_year,status,attempts,lease_until) values('${A}',2026,'processing',5,now()-interval '1 minute');set role service_role;select count(*) from claim_tax_history_imports(2);reset role;`);
      assert.equal(sql('select status from tax_history_import_requests;').stdout.trim(), 'failed');
    });
  } finally {
    run('docker', ['rm', '-f', container], undefined, true);
    rmSync(directory, { recursive: true, force: true });
  }
});

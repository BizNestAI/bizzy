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
    await t.test('631 historical Meals decisions commit atomically and replay without duplicate overrides', () => {
      switchScope(A);
      sql(`insert into tax_qbo_history(id,business_id,realm_id,qbo_env,qbo_txn_type,qbo_txn_id,qbo_line_id,date,status,source_updated_at,bank_context)
        select md5('meal-'||i)::uuid,'${A}','realm','production','Purchase','meal-'||i,'1','2026-01-01','posted',now(),
          jsonb_build_object('pending',false,'is_archived',false) from generate_series(1,631) i;
        insert into transaction_tax_classifications(business_id,transaction_id,tax_year,tax_category,classification_status,requires_review,source_qbo_account_id,source_qbo_account_name,book_amount,deductibility_status,deductible_percent,source)
        select business_id,id,2026,'business_meals','needs_review',true,'meals','Meals',-10,'partially_deductible',50,'rule_engine'
        from tax_qbo_history where qbo_txn_id like 'meal-%';`);
      const command = `select apply_grouped_tax_deduction_decision('${A}',2026,null,'user','Confirmed business meals','meals-save-regression-key',
        '{"tax_category":"business_meals","qbo_account_id":"meals"}', 'meals-fingerprint',
        jsonb_agg(to_jsonb(transaction_id::text)),jsonb_agg(to_jsonb(transaction_id::text)),
        jsonb_agg(to_jsonb(c)||jsonb_build_object('classification_id',c.id,'classification_status','user_confirmed','requires_review',false,
          'deductible_amount',5,'nondeductible_amount',5,'capitalizable_amount',0,'confidence_score',1,'confidence_level','high',
          'reason','Confirmed business meals','source','user','user_override',true)),
        '{"rule_code":"meals-regression","tax_category":"business_meals","deductibility_status":"partially_deductible","default_deductible_percent":50,"effective_from":"2026-01-01","version":"v1","explanation":"Confirmed business purpose","source_reference":"user"}') ->> 'applied_count'
        from transaction_tax_classifications c where business_id='${A}' and source_qbo_account_id='meals';`;
      const before = Date.now();
      const baseline = sql("begin;set local plan_cache_mode='force_generic_plan';set local statement_timeout='8s';"+command+'rollback;', true);
      t.diagnostic(`Baseline generic save plan: ${Date.now()-before}ms, ${baseline.status === 0 ? 'completed' : baseline.stderr.split('\n')[0]}`);
      sql(readFileSync('supabase/migrations/20261219010000_tax_grouped_decision_source_read.sql','utf8'));
      for (const role of ['anon','authenticated']) assert.equal(sql(`select has_function_privilege('${role}',
        'apply_grouped_tax_deduction_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)','EXECUTE');`).stdout.trim(),'f');
      assert.equal(sql(`select has_function_privilege('service_role',
        'apply_grouped_tax_deduction_decision(uuid,integer,uuid,text,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb)','EXECUTE');`).stdout.trim(),'t');
      const rejected = sql(command.replace("'deductible_amount',5", "'deductible_percent',150,'deductible_amount',5"),true);
      assert.notEqual(rejected.status,0);
      assert.equal(sql(`select count(*) from tax_classification_overrides where business_id='${A}' and override_reason='Confirmed business meals';`).stdout.trim(),'0');
      assert.equal(sql(`select count(*) from tax_grouped_deduction_decision_operations where business_id='${A}';`).stdout.trim(),'0');
      const started = Date.now();
      sql("set role service_role;set plan_cache_mode='force_generic_plan';set statement_timeout='8s';"+command);
      t.diagnostic(`Optimized generic save plan: ${Date.now()-started}ms`);
      assert.equal(sql(`select count(*) from transaction_tax_classifications where business_id='${A}' and source_qbo_account_id='meals' and user_override and classification_status='user_confirmed';`).stdout.trim(),'631');
      assert.equal(sql(`select count(*) from tax_classification_overrides where business_id='${A}' and override_reason='Confirmed business meals';`).stdout.trim(),'631');
      assert.equal(sql(`select sum(deductible_amount) from transaction_tax_classifications where business_id='${A}' and source_qbo_account_id='meals';`).stdout.trim(),'3155');
      assert.equal(sql(`select count(*) from tax_deduction_rules where business_id='${A}' and rule_code='meals-regression';`).stdout.trim(),'1');
      sql(command);
      assert.equal(sql(`select count(*) from tax_classification_overrides where business_id='${A}' and override_reason='Confirmed business meals';`).stdout.trim(),'631');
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

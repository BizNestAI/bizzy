/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { monthlyApprovalEndpoint, monthlyApprovalButtons } from '../helpers/monthlyReviewApprovalFlow.js';
const container = `bizzi-open-items-${process.pid}`;
function docker(args, input) { const r = spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 16e6 }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); }
const sql = text => docker(['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-Atq', '-v', 'ON_ERROR_STOP=1'], text);
const quote = value => value == null ? 'null' : `'${String(typeof value === 'object' ? JSON.stringify(value) : value).replaceAll("'", "''")}'`;
function functionSql(file, name) { const text = fs.readFileSync(file, 'utf8'), start = text.indexOf(`create or replace function public.${name}(`); assert.ok(start >= 0); return text.slice(start, text.indexOf('$$;', start) + 3); }

test('actual approval endpoint → existing PostgreSQL finalizer → customer stamp and durable exceptions; no feed mutations', { timeout: 60000 }, async () => {
  try {
    docker(['run', '--pull=never', '--name', container, '--network', 'none', '-e', 'POSTGRES_PASSWORD=local-only', '-d', 'postgres:17']);
    for (let i = 0; i < 150; i++) { if (spawnSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status === 0) break; await new Promise(resolve => setTimeout(resolve, 100)); }
    const captured = fs.readFileSync('tests/fixtures/stalePendingProduction/prerequisites.sql', 'utf8');
    for (const table of ['monthly_review_runs', 'financial_monthly_review_stamps', 'accounting_period_closes', 'monthly_review_qbo_pnl_snapshots']) {
      const start = captured.indexOf(`create table public."${table}" (`); assert.ok(start >= 0); sql(captured.slice(start, captured.indexOf('\n);', start) + 3));
    }
    const remote = fs.readFileSync('supabase/migrations/20260808174146_remote_schema.sql', 'utf8'), start = remote.indexOf('CREATE TABLE IF NOT EXISTS "public"."monthly_review_audit_events"');
    sql(remote.slice(start, remote.indexOf('\n);', start) + 3));
    sql('create table public.monthly_review_qbo_pnl_accounts(business_id uuid, snapshot_id uuid); create unique index stamp_period on public.financial_monthly_review_stamps(business_id,review_month);');
    sql(functionSql('supabase/migrations/20260920_accounting_period_close_authority.sql', 'record_accounting_period_close_authority'));
    sql(functionSql('supabase/migrations/20261101114000_monthly_review_close_function_volatility_repair.sql', 'finalize_monthly_admin_review_close'));
    sql(functionSql('supabase/migrations/20261101115000_monthly_review_close_and_report_fingerprint_repair.sql', 'validate_accounting_period_close_snapshot'));
    for (const counts of [{ pending: 5, needs_review: 0, handled: 0 }, { pending: 2, needs_review: 1, handled: 2 }, { pending: 0, needs_review: 0, handled: 0 }]) {
      const business = randomUUID(), snapshot = randomUUID(), actor = randomUUID();
      const run = { id: randomUUID(), business_id: business, review_month: '2026-10-01', status: 'in_progress' };
      const feed = { rows_by_status: Object.fromEntries(Object.entries(counts).map(([status, count]) => [status, Array.from({ length: count }, () => ({ id: randomUUID(), date: '2026-10-20', amount: -10, final_qbo_account_id: status === 'handled' ? 'Meals' : null }))])) };
      const before = JSON.stringify(feed);
      sql(`insert into public.monthly_review_runs(id,business_id,review_month) values('${run.id}','${business}','2026-10-01'); insert into public.monthly_review_qbo_pnl_snapshots(id,business_id,review_year,review_month,accounting_method,source_start_date,source_end_date,raw_hash) values('${snapshot}','${business}',2026,10,'Cash','2026-10-01','2026-10-31','financial-fingerprint'); insert into public.monthly_review_qbo_pnl_accounts values('${business}','${snapshot}');`);
      let stamp = null;
      const endpoint = monthlyApprovalEndpoint({ run, feed, report: { status: 'published_current', report: { id: 'report', monthly_review_source_snapshot_id: snapshot } }, stamp: () => stamp,
        rpc: async (name, args) => {
          const result = JSON.parse(sql(`select public.${name}(${Object.values(args).map(quote).join(',')});`));
          stamp = JSON.parse(sql(`select row_to_json(s) from public.financial_monthly_review_stamps s where business_id='${business}';`));
          run.status = 'finalized'; return { data: result };
        } });
      const request = body => endpoint(body, { id: actor, email: 'operator@example.test' });
      const buttons = monthlyApprovalButtons({ run, request }); await buttons.approve();
      if (Object.values(counts).some(Boolean)) { assert.equal(stamp, null); await buttons.approve(true); }
      assert.equal(buttons.state.detail.stamp.status, 'finalized'); assert.equal(stamp.reviewer_user_id, actor);
      assert.equal(JSON.stringify(feed), before);
      const evidence = JSON.parse(sql(`select readiness_evidence from public.accounting_period_closes where business_id='${business}';`));
      if (Object.values(counts).some(Boolean)) { assert.deepEqual(evidence.open_items_acknowledgement.counts, counts); assert.equal(evidence.open_items_acknowledgement.actor_user_id, actor); }
      await request({ approve_with_open_items: true });
      assert.equal(sql(`select count(*) from public.monthly_review_audit_events where run_id='${run.id}';`), '1');
      assert.equal(sql(`select count(*) from public.accounting_period_closes where business_id='${business}';`), '1');
    }
  } finally { spawnSync('docker', ['rm', '-f', container]); }
});

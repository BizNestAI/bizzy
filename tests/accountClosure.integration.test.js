/* global process, Buffer */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { SignJWT } from 'jose';
import { createClient } from '@supabase/supabase-js';
import { localPostgrestProxy } from './helpers/localPostgrest.js';
import { requestAccountClosure, processAccountClosure } from '../src/services/accountClosureService.js';
import { verifyAccountClosurePassword } from '../src/services/accountClosurePassword.js';

test('account closure preserves history, revokes login/JWT, retries providers and permits fresh signup', { skip: process.env.RUN_ACCOUNT_CLOSURE_DB_TEST !== '1', timeout: 180000 }, async () => {
  const suffix = `${process.pid}-${Date.now()}`, network = `bizzi-closure-${suffix}`;
  const pg = `${network}-db`, auth = `${network}-auth`, rest = `${network}-rest`;
  const docker = (args, input) => {
    const result = spawnSync('docker', args, { input, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  const sql = text => docker(['exec','-i',pg,'psql','-U','postgres','-v','ON_ERROR_STOP=1','-qAt'], text);
  const proxies = [];
  const secret = 'disposable-local-account-closure-test-secret-123456';
  const wait = async url => { for (let i=0;i<200;i++) { try { if ((await fetch(url)).ok) return; } catch { /* startup */ } await new Promise(r=>setTimeout(r,200)); } throw new Error(`Local service startup failed: ${url}`); };
  docker(['network','create','--internal',network]);
  try {
    docker(['run','--pull=never','-d','--name',pg,'--network',network,'-e','POSTGRES_PASSWORD=local-only','postgres:17']);
    for (let i=0;i<100;i++) { const r=spawnSync('docker',['exec',pg,'pg_isready','-h','127.0.0.1','-U','postgres']); if (!r.status) break; await new Promise(r=>setTimeout(r,100)); }
    sql(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      create role authenticator login noinherit password 'local-only'; grant anon, authenticated, service_role to authenticator;
      alter role postgres set search_path = auth, public; create schema auth; grant usage on schema public, auth to anon, authenticated, service_role;`);
    docker(['run','--pull=never','-d','--name',auth,'--network',network,'-p','127.0.0.1::9999',
      '-e','GOTRUE_API_HOST=0.0.0.0','-e','GOTRUE_API_PORT=9999','-e','API_EXTERNAL_URL=http://localhost:9999',
      '-e','GOTRUE_SITE_URL=http://localhost:3000','-e','GOTRUE_DB_DRIVER=postgres','-e',`GOTRUE_DB_DATABASE_URL=postgres://postgres:local-only@${pg}:5432/postgres?sslmode=disable`,
      '-e','GOTRUE_DB_NAMESPACE=auth','-e',`GOTRUE_JWT_SECRET=${secret}`,'-e','GOTRUE_JWT_ADMIN_ROLES=service_role',
      '-e','GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated','-e','GOTRUE_JWT_AUD=authenticated','-e','GOTRUE_EXTERNAL_EMAIL_ENABLED=true','-e','GOTRUE_MAILER_AUTOCONFIRM=true',
      'public.ecr.aws/supabase/gotrue:v2.197.0']);
    const authProxy = await localPostgrestProxy({container:pg, apiName:auth, apiPort:9999}); proxies.push(authProxy);
    const authUrl = authProxy.url;
    await wait(`${authUrl}/health`);
    sql(`create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claims', true)::jsonb->>'sub','')::uuid $$;
      create table public.user_profiles(id uuid primary key references auth.users(id) on delete cascade, email text);
      create table public.business_profiles(id uuid primary key default gen_random_uuid(), user_id uuid references public.user_profiles(id) on delete cascade, auto_post_to_quickbooks boolean default true);
      create table public.business_billing(business_id uuid, stripe_subscription_id_test text);
      create table public.plaid_items(id uuid primary key default gen_random_uuid(), business_id uuid, plaid_access_token text not null, is_active boolean, status text, disconnected_at timestamptz);
      create table public.plaid_accounts(business_id uuid, is_active boolean, connection_state text);
      create table public.quickbooks_tokens(id uuid primary key default gen_random_uuid(), business_id uuid, access_token text not null, refresh_token text not null, is_active boolean, status text, disconnected_at timestamptz);
      create table public.bookkeeping_posting_jobs(business_id uuid, state text, next_attempt_at timestamptz, updated_at timestamptz, blocking_code text);
      create table public.bookkeeping_interactive_posting_commands(business_id uuid, state text, next_attempt_at timestamptz);
      alter table public.business_profiles enable row level security;
      create policy read_business on public.business_profiles for select to authenticated using (user_id = auth.uid());
      create function public.history_rpc() returns text language sql security definer as $$ select 'retained-history'::text $$;
      grant usage on schema public,auth to anon,authenticated,service_role;
      grant all on all tables in schema public to service_role;
      grant select on public.business_profiles to authenticated;`);
    sql(readFileSync('supabase/migrations/20261208010000_account_closure.sql','utf8'));
    sql(readFileSync('supabase/migrations/20261210202000_account_closure_atomic_claim.sql','utf8'));
    docker(['run','--pull=never','-d','--name',rest,'--network',network,'-p','127.0.0.1::3000',
      '-e',`PGRST_DB_URI=postgres://authenticator:local-only@${pg}:5432/postgres`,'-e','PGRST_DB_SCHEMAS=public','-e','PGRST_DB_ANON_ROLE=anon','-e',`PGRST_JWT_SECRET=${secret}`,
      'public.ecr.aws/supabase/postgrest:v16.4']);
    const restProxy = await localPostgrestProxy({container:pg, apiName:rest}); proxies.push(restProxy);
    const restUrl = restProxy.url;
    await wait(restUrl);
    const jwt = role => new SignJWT({role}).setProtectedHeader({alg:'HS256'}).setAudience('authenticated').setExpirationTime('1h').sign(Buffer.from(secret));
    const service = await jwt('service_role'), anon = await jwt('anon');
    const localFetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      assert.equal(url.origin,'http://closure.local');
      if (url.pathname.startsWith('/auth/v1')) return fetch(authUrl + url.pathname.slice(8) + url.search, init);
      return fetch(restUrl + url.pathname.replace(/^\/rest\/v1/,'') + url.search, init);
    };
    const client = key => createClient('http://closure.local',key,{global:{fetch:localFetch},auth:{persistSession:false,autoRefreshToken:false}});
    const db = client(service), customer = client(anon);
    const email = 'closure-test@example.com', password = 'local-Only-Password-123!';
    const created = await db.auth.admin.createUser({email,password,email_confirm:true,role:"authenticated"}); assert.ifError(created.error);
    const oldId = created.data.user.id;
    sql(`insert into public.user_profiles values ('${oldId}','${email}'); insert into public.business_profiles(user_id) values('${oldId}');`);
    const businessId = sql(`select id from public.business_profiles where user_id='${oldId}'`);
    sql(`insert into public.business_billing values('${businessId}','sub_local');
      insert into public.plaid_items(business_id,plaid_access_token,is_active,status) values('${businessId}','synthetic-plaid-token',true,'connected');
      insert into public.quickbooks_tokens(business_id,access_token,refresh_token,is_active,status) values('${businessId}','synthetic-qbo-token','synthetic-refresh',true,'active');
      insert into public.bookkeeping_posting_jobs(business_id,state) values('${businessId}','scheduled'),('${businessId}','posted');`);
    const signed = await customer.auth.signInWithPassword({email,password}); assert.ifError(signed.error);
    const oldJwt = signed.data.session.access_token;
    let calls = [], failBilling = true;
    const providers = { cancelBilling: async()=>{calls.push('stripe'); if(failBilling) throw new Error('synthetic-secret-error');}, removePlaid:async()=>calls.push('plaid'), revokeQuickBooks:async()=>calls.push('qbo') };
    const verifyPassword = (actualEmail, actualPassword, id) => verifyAccountClosurePassword(actualEmail, actualPassword, id, {
      env: { SUPABASE_URL: 'http://closure.local', SUPABASE_SERVICE_ROLE_KEY: service },
      clientFactory: (url, key, options) => createClient(url, key, { ...options, global: { fetch: localFetch } }),
    });
    assert.equal(await verifyPassword(email, password, oldId), true);
    assert.equal((await db.auth.getSession()).data.session, null, 'password verification leaves shared admin client untouched');
    assert.equal(sql(`select count(*) from auth.sessions where user_id='${oldId}'`), '1', 'temporary verification session is revoked');
    await assert.rejects(requestAccountClosure({userId:oldId,password:'wrong',confirmation:'DELETE',db,verifyPassword,providers}),/verification failed/);
    assert.equal(sql('select count(*) from public.account_closures'),'0');
    const result = await requestAccountClosure({userId:oldId,password,confirmation:'DELETE',db,verifyPassword,providers});
    assert.equal(result.state,'closing');
    assert.equal(await processAccountClosure(oldId,{db,providers}),false);
    assert.deepEqual(calls,['stripe','plaid','qbo']);
    assert.equal(sql('select count(*) from public.business_profiles'),'1');
    assert.equal(sql('select count(*) from public.business_profiles where account_closed_at is null'),'0');
    assert.equal(sql("select count(*) from public.bookkeeping_posting_jobs where state='cancelled'"),'1');
    assert.equal(sql("select count(*) from public.bookkeeping_posting_jobs where state='posted'"),'1');
    assert.equal(sql('select last_error from public.account_closures'),'cleanup_retry_required');
    assert.ok((await client(anon).auth.signInWithPassword({email,password})).error,'old password no longer logs in');
    assert.equal(sql(`select count(*) from auth.sessions where user_id='${oldId}'`),'0','all sessions are revoked');
    assert.ok((await client(anon).auth.refreshSession({refresh_token:signed.data.session.refresh_token})).error);
    for (const path of ['/business_profiles','/rpc/history_rpc']) {
      const response = await fetch(restUrl+path,{headers:{Authorization:`Bearer ${oldJwt}`}});
      assert.equal(response.status,403,await response.text());
    }
    failBilling=false; calls=[];
    assert.equal(await processAccountClosure(oldId,{db,providers}),true);
    assert.deepEqual(calls,['stripe'],'already disconnected providers are not called again');
    assert.equal(await processAccountClosure(oldId,{db,providers}),false,'completed closure is idempotent');
    const fresh = await client(anon).auth.signUp({email,password}); assert.ifError(fresh.error);
    assert.notEqual(fresh.data.user.id,oldId);
    const freshData = await fetch(restUrl+'/business_profiles',{headers:{Authorization:`Bearer ${fresh.data.session.access_token}`}});
    assert.equal(freshData.status,200, freshData.status !== 200 ? await freshData.text() : undefined); assert.deepEqual(await freshData.json(),[]);
    assert.equal(sql(`select count(*) from public.user_profiles where id='${oldId}'`),'1');
    sql(`update public.user_profiles set email='obfuscated' where id='${oldId}';`);
    assert.equal(sql(`select email from public.user_profiles where id='${oldId}'`),email,'historical profile remains intact');
    sql(`update public.business_profiles set account_closed_at=null, auto_post_to_quickbooks=true where id='${businessId}';`);
    assert.equal(sql('select auto_post_to_quickbooks from public.business_profiles'),'f');
    sql(`update public.quickbooks_tokens set is_active=true,status='active' where business_id='${businessId}';
      insert into public.bookkeeping_posting_jobs(business_id,state) values('${businessId}','scheduled');`);
    assert.equal(sql('select is_active from public.quickbooks_tokens'),'f');
    assert.equal(sql("select count(*) from public.bookkeeping_posting_jobs where state='scheduled'"),'0');
  } catch (error) {
    const logs = spawnSync('docker',['logs','--tail','12',auth],{encoding:'utf8'});
    throw new Error(`${error.message}\n${logs.stdout}\n${logs.stderr}`, {cause:error});
  } finally {
    for (const proxy of proxies) await proxy.close();
    for(const name of [rest,auth,pg]) spawnSync('docker',['rm','-f',name],{stdio:'ignore'});
    spawnSync('docker',['network','rm',network],{stdio:'ignore'});
  }
});

/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

test('fresh identity can finish onboarding with optional fields blank while historical business is retained', {
  skip: process.env.RUN_ONBOARDING_DB_TEST !== '1', timeout: 60000,
}, async () => {
  const name = `bizzi-onboarding-${process.pid}-${Date.now()}`;
  const docker = (args, input, allowFailure = false) => {
    const result = spawnSync('docker', args, { input, encoding: 'utf8', timeout: 30000 });
    if (!allowFailure) assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const sql = (text, allowFailure) => docker(['exec', '-i', name, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt'], text, allowFailure);
  const oldId = '11111111-1111-4111-8111-111111111111';
  const newId = '22222222-2222-4222-8222-222222222222';
  try {
    docker(['run', '--pull=never', '-d', '--name', name, '--network', 'none', '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17']);
    for (let i = 0; i < 100; i++) {
      if (docker(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], undefined, true).status === 0) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    sql(`CREATE TABLE user_profiles(id uuid CONSTRAINT users_pkey PRIMARY KEY, email text NOT NULL, role text);
      CREATE TABLE business_profiles(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES user_profiles,
        business_name text NOT NULL, industry text NOT NULL, team_size integer NOT NULL, state text NOT NULL,
        services_offered text NOT NULL, annual_revenue text, billing_model text, founded_year integer, top_challenge text);
      CREATE TABLE user_business_link(user_id uuid REFERENCES user_profiles, business_id uuid REFERENCES business_profiles, role text);
      INSERT INTO user_profiles VALUES('${oldId}','returning@example.com','owner'),('${newId}','returning@example.com','owner');
      INSERT INTO business_profiles(user_id,business_name,industry,team_size,state,services_offered)
        VALUES('${oldId}','Retained history','Home Services',3,'NC','Landscaping');`);
    // Install the actual onboarding authority, without unrelated tax triggers.
    const authority = readFileSync('supabase/migrations/20260927_decouple_onboarding_tax_estimate_readiness.sql', 'utf8');
    sql(authority.slice(authority.indexOf('ALTER TABLE'), authority.indexOf('REVOKE ALL')));
    const create = `SELECT id FROM create_initial_business_for_user('${newId}','returning@example.com','Fresh business','Home Services',NULL,'LA',NULL);`;
    const failed = sql(create, true);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /null value in column "team_size".*not-null constraint/);
    sql(readFileSync('supabase/migrations/20261208220000_optional_onboarding_team_size.sql', 'utf8'));
    assert.ok(sql(create).stdout.trim());
    assert.equal(sql(`SELECT count(*) FROM business_profiles WHERE user_id='${newId}' AND team_size IS NULL AND services_offered IS NULL;`).stdout.trim(), '1');
    assert.equal(sql(`SELECT count(*) FROM user_business_link WHERE user_id='${newId}' AND role='owner';`).stdout.trim(), '1');
    assert.equal(sql(`SELECT count(*) FROM business_profiles WHERE user_id='${oldId}' AND business_name='Retained history' AND team_size=3;`).stdout.trim(), '1');
    const duplicate = sql(create, true);
    assert.match(duplicate.stderr, /INITIAL_BUSINESS_ALREADY_EXISTS/);
  } finally {
    docker(['rm', '-f', name], undefined, true);
  }
});

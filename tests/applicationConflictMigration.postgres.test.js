/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const container = process.env.TEST_POSTGRES_CONTAINER;
test('conflict migration preserves guards, success, permissions and real serialization errors', { skip: !container }, () => {
  const db = `conflict_repair_${Date.now()}`;
  const role = `${db}_caller`;
  const exec = (args, input) => execFileSync('docker', ['exec', '-i', container, ...args], { input, encoding: 'utf8' });
  exec(['createdb', '-U', 'postgres', db]);
  try {
    const sql = source => exec(['psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1'], source);
    const setup = readFileSync('tests/fixtures/applicationConflictRepair.setup.sql', 'utf8').replaceAll('bizzi_conflict_test_caller', role);
    sql(setup);
    const migration = readFileSync('supabase/migrations/20261210195000_bound_application_conflicts.sql', 'utf8');
    sql(migration);
    sql(migration);
    assert.match(sql(readFileSync('tests/fixtures/applicationConflictRepair.assert.sql', 'utf8').replaceAll('bizzi_conflict_test_caller', role)), /DO/);
  } finally {
    exec(['dropdb', '-U', 'postgres', db]);
    exec(['psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `drop role if exists ${role}`]);
  }
});

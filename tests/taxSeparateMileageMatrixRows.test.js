import test from 'node:test';
import assert from 'node:assert/strict';
import { separateMileageMatrixRows } from '../src/pages/Tax/separateMileageMatrixRows.js';

test('mileage displays separately without moving purchases or doubling deductions', () => {
  const category = { categoryKey: 'vehicle_expense', categoryLabel: 'Vehicle Expense', transactionCount: 2,
    identityManifest: ['gas1', 'gas2'], mileageAnnualDeductionAmount: 1450, mileageUnallocatedDeductionAmount: 725,
    months: { '2026-01': { transactionCount: 2, deductibleAmount: 0, needsInputGrossExpense: 50,
      reviewedTransactionCount: 1, mileageDeductionAmount: 725, mileageBusinessMiles: 1000 } } };
  const original = structuredClone(category);
  const [expenses, mileage] = separateMileageMatrixRows([category]);
  assert.deepEqual(category, original);
  assert.deepEqual(expenses.identityManifest, ['gas1', 'gas2']);
  assert.equal(expenses.months['2026-01'].needsInputGrossExpense, 50);
  assert.equal(expenses.months['2026-01'].reviewedTransactionCount, 1);
  assert.equal(expenses.months['2026-01'].mileageDeductionAmount, undefined);
  assert.equal(expenses.mileageAnnualDeductionAmount, 0);
  assert.equal(mileage.transactionCount, 0);
  assert.equal(mileage.months['2026-01'].transactionCount, undefined);
  assert.equal(mileage.months['2026-01'].mileageDeductionAmount, 725);
  assert.equal(mileage.mileageAnnualDeductionAmount, 1450);
  assert.equal(mileage.mileageUnallocatedDeductionAmount, 725);
});
test('ordinary categories are untouched and mileage-only records have no empty expense row', () => {
  const ordinary = { categoryKey: 'supplies', transactionCount: 1 };
  assert.equal(separateMileageMatrixRows([ordinary])[0], ordinary);
  const rows = separateMileageMatrixRows([{ categoryKey: 'vehicle_expense', transactionCount: 0, mileageAnnualDeductionAmount: 100, months: {} }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mileageOnly, true);
});

test('standard mileage hides gas review statuses, including before miles are entered', () => {
  const gas = { categoryKey: 'vehicle_expense', transactionCount: 40, months: { '2026-01': { transactionCount: 40, needsInputGrossExpense: 720, deductibleAmount: 0 } } };
  const rows = separateMileageMatrixRows([gas], [{ election: { method: 'standard_mileage' } }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mileageOnly, true);
  assert.equal(rows[0].transactionCount, 0);
  assert.equal(rows[0].months['2026-01'].needsInputGrossExpense, undefined);
  assert.equal(gas.months['2026-01'].needsInputGrossExpense, 720);
});

test('actual expenses shows expense deduction without mileage, and mixed vehicles keep both sources', () => {
  const category = { categoryKey: 'vehicle_expense', transactionCount: 1, mileageAnnualDeductionAmount: 725,
    months: { '2026-01': { transactionCount: 1, deductibleAmount: 80, mileageDeductionAmount: 725 } } };
  const actual = { election: { method: 'actual_expenses' } };
  const standard = { election: { method: 'standard_mileage' } };
  const rows = separateMileageMatrixRows([category], [actual]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].months['2026-01'].deductibleAmount, 80);
  assert.equal(rows[0].mileageAnnualDeductionAmount, 0);
  assert.equal(separateMileageMatrixRows([category], [actual, standard]).length, 2);
  assert.equal(separateMileageMatrixRows([category], [standard]).length, 2, 'preserve genuine counted expense decisions');
});

import test from "node:test";
import assert from "node:assert/strict";
import { buildMockTaxFixture } from "../src/services/demo/mockTaxFixture.js";
import { buildMockDeductionsWorkspace, mockDeductionPreview } from "../src/services/demo/mockDeductionsWorkspace.js";
import { mapDeductionTransactionRow } from "../src/components/Tax/Deductions/deductionsWorkspaceViewModel.js";

test("mock deductions cover twelve months in date order with usable question previews", () => {
  for (const year of [2026, 2027]) {
    const { rows } = buildMockTaxFixture({ year }).deductionTransactions;
    assert.equal(rows.length, 288);
    assert.equal(new Set(rows.map(row => row.transactionId)).size, rows.length);
    assert.equal(new Set(rows.map(row => row.date.slice(0, 7))).size, 12);
    assert(rows.every((row, index) => row.date.startsWith(String(year)) && (!index || rows[index - 1].date >= row.date)));
    const workspace = buildMockDeductionsWorkspace(rows, year);
    assert.equal(workspace.questionGroups.length, 2);
    assert.equal(workspace.questionCoveredUniqueCount, 6);
    assert.equal(Object.values(workspace.treatmentCounts).reduce((sum, count) => sum + count, 0), rows.length);
    for (const group of workspace.questionGroups) {
      const preview = mockDeductionPreview(group);
      assert(preview.previewId);
      assert.equal(preview.transactions.length, preview.actionableCount);
      assert(preview.transactions.map(mapDeductionTransactionRow).every(row => row.id));
    }
    const resolved = rows.map(row => row.taxCategory === "unclassified"
      ? { ...row, taxCategory: "tools", requiresReview: false, classificationStatus: "user_confirmed" }
      : row);
    assert.equal(buildMockDeductionsWorkspace(resolved, year).questionGroups.length, 0);
  }
});

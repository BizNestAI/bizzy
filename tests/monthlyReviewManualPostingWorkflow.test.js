import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/* global process */

const read = (path) => readFileSync(join(process.cwd(), path), "utf8");

test("Monthly Review exposes first-attempt and retry manual posting through the shared workflow", () => {
  const page = read("src/pages/Admin/MonthlyReviewConsole.jsx");
  const table = read("src/components/Accounting/BookkeepingTransactionMirrorTable.jsx");
  const workflow = read("src/components/Accounting/ManualQuickBooksPostingWorkflow.jsx");
  const menu = read("src/components/Accounting/BookkeepingActionMenu.jsx");

  assert.match(page, /ManualQuickBooksPostingWorkflow/);
  assert.match(page, /openManualPostingWorkflow\(permittedAction === "confirm_type" \? "confirm_type" : "post", row\)/);
  assert.match(page, /openManualPostingWorkflow\("retry", row\)/);
  assert.match(page, /postRequest=\{monthlyReviewManualPostRequest\}/);
  assert.match(menu, /All actions/);
  assert.match(table, /postingAction\.permitted_action/);
  assert.match(table, /onPost\?\.\(row, postingAction\.permitted_action\)/);
  assert.match(workflow, /activeIds\.current\.has\(source\.id\)/);
  assert.match(workflow, /Posting…/);
});

test("Confirm Type opens the shared resolution UI without posting or compiling a premature preview", () => {
  const page = read("src/pages/Admin/MonthlyReviewConsole.jsx");
  const workflow = read("src/components/Accounting/ManualQuickBooksPostingWorkflow.jsx");
  const books = read("src/pages/accounting/BookkeepingCleanup.jsx");

  assert.match(page, /if \(intent === "confirm_type"\) \{\s*setManualPostingRequest\(\{ intent, transaction: row \}\);\s*return;/);
  assert.match(workflow, /confirmTypeIntent \? "result" : "confirm"/);
  assert.match(workflow, /await finish\(\{ type: "resolution_saved", resolution, response, transaction: txn \}\)/);
  assert.doesNotMatch(workflow.slice(workflow.indexOf("const chooseCreditType"), workflow.indexOf("const linkCandidate")), /await post\(/);
  assert.match(books, /if \(permittedAction === "confirm_type"\)/);
});

test("Monthly Review manual posting preserves duplicate and credit-type decisions", () => {
  const workflow = read("src/components/Accounting/ManualQuickBooksPostingWorkflow.jsx");
  const route = read("src/api/admin/monthlyReview.routes.js");

  assert.match(workflow, /possible_qbo_match/);
  assert.match(workflow, /Already in QuickBooks — link transaction/);
  assert.match(workflow, /Different transaction — post anyway/);
  assert.match(workflow, /Confirm duplicate risk and post/);
  assert.match(workflow, /credit_card_inflow_resolution_required/);
  assert.match(workflow, /merchant_refund/);
  assert.match(workflow, /match_credit_card_payment/);
  assert.match(workflow, /credit_card_statement_credit/);
  assert.match(route, /requestInteractiveTransactionPosting/);
  assert.match(route, /runInteractivePostingCommandWorkerOnce/);
  assert.match(route, /getInteractivePostingCommandStatus/);
});

test("every Monthly Review Handled row renders the shared eligibility action", () => {
  const table = read("src/components/Accounting/BookkeepingTransactionMirrorTable.jsx");
  assert.match(table, /getProtectedWorkflowReason\(row\)/);
  assert.match(table, /row\.posting_action \|\| deriveBookkeepingPostingAction\(row\)/);
  assert.match(table, /BookkeepingActionMenu/);
  assert.match(table, /matrix=\{actionMatrix\}/);
  assert.match(table, /\{genericActionsBlocked && !isPending \? \(/);
  assert.match(table, /row\.bookkeeping_action_matrix/);
});

test("Handled action matrix keeps completion or resolution controls visible", () => {
  const eligibility = read("src/services/bookkeeping/bookkeepingPostingActionEligibility.js");
  for (const action of ["confirm_type", "edit_resolution", "retry_duplicate_check", "recover_posting_state", "preview_and_post", "wait_for_posting", "reconcile_provider_outcome", "view_blocker"]) {
    assert.match(eligibility, new RegExp(action), `${action} must be represented`);
  }
});

test("All Actions is a controlled viewport-safe portal that closes predictably", () => {
  const menu = read("src/components/Accounting/BookkeepingActionMenu.jsx");
  assert.match(menu, /createPortal/);
  assert.match(menu, /document\.addEventListener\("pointerdown"/);
  assert.match(menu, /event\.key !== "Escape"/);
  assert.match(menu, /triggerRef\.current\?\.focus/);
  assert.match(menu, /window\.addEventListener\("scroll", update, true\)/);
  assert.match(menu, /aria-haspopup="menu"/);
  assert.doesNotMatch(menu, /<details/);
});

test("Monthly Review exposes bounded local recovery without a QuickBooks call", () => {
  const table = read("src/components/Accounting/BookkeepingTransactionMirrorTable.jsx");
  const route = read("src/api/admin/monthlyReview.routes.js");
  const recoveryClient = read("src/services/bookkeeping/monthlyReviewRecoveryClient.js");

  assert.match(table, /recover_posting_state/);
  assert.match(table, /onRecover\?\./);
  assert.match(recoveryClient, /recover-handled-posting-dispositions/);
  assert.match(recoveryClient, /transaction_ids: \[transactionId\]/);
  assert.match(recoveryClient, /business_id: businessId/);
  assert.match(route, /transactionIds\.length !== 1/);
  assert.match(route, /no QuickBooks calls were made/i);
});

test("Monthly Review never mounts transaction modal content for a null selection", () => {
  const page = read("src/pages/Admin/MonthlyReviewConsole.jsx");
  const workflow = read("src/components/Accounting/ManualQuickBooksPostingWorkflow.jsx");

  assert.match(page, /\{manualPostingRequest\?\.transaction \? \(/);
  assert.match(page, /transaction=\{manualPostingRequest\.transaction\}/);
  assert.match(workflow, /const summary = txn \? summaryFor\(txn\) : null/);
  assert.match(workflow, /if \(!transaction \|\| typeof document === "undefined"\) return null/);
  assert.match(workflow, /manual_post_transaction_required/);
});

test("Monthly Review closes manual posting safely on cancel, month changes, and stale refetch rows", () => {
  const page = read("src/pages/Admin/MonthlyReviewConsole.jsx");
  const workflow = read("src/components/Accounting/ManualQuickBooksPostingWorkflow.jsx");

  assert.match(page, /onClose=\{\(\) => setManualPostingRequest\(null\)\}/);
  assert.match(page, /const selectMonth = useCallback[\s\S]*?setManualPostingRequest\(null\)/);
  assert.match(page, /const selectBusiness = useCallback[\s\S]*?setManualPostingRequest\(null\)/);
  assert.match(page, /const stillPresent = \(handled\.rows \|\| \[\]\)\.some/);
  assert.match(page, /if \(!stillPresent && !requestBusy\)/);
  assert.match(workflow, /onClose\?\.\(\);\s*await onComplete\?\.\(\{ \.\.\.outcome, intent \}\)/);
});

test("Monthly Review posting workflow contains malformed rows and active-request unmounts", () => {
  const page = read("src/pages/Admin/MonthlyReviewConsole.jsx");
  const workflow = read("src/components/Accounting/ManualQuickBooksPostingWorkflow.jsx");

  assert.match(page, /class MonthlyReviewActionsBoundary extends React\.Component/);
  assert.match(page, /Monthly Review could not be displayed\./);
  assert.match(page, /\[monthly-review\.actions\.render\]/);
  assert.match(page, /component_stack/);
  assert.doesNotMatch(page, /transaction[_ ]?(id|date|amount).*component_stack/i);
  assert.match(workflow, /mountedRef\.current = false/);
  assert.match(workflow, /activeRequests\.clear\(\)/);
});

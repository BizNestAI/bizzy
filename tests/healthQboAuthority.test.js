/* global process */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const read = (path) => readFileSync(join(root, path), "utf8");

const dashboard = read("src/pages/accounting/AccountingDashboard.jsx");
const kpis = read("src/components/Accounting/FinancialKPICards.jsx");
const revenueChart = read("src/components/Accounting/RevenueChart.jsx");
const profitChart = read("src/components/Accounting/NetProfitChart.jsx");
const expenseChart = read("src/components/Accounting/ExpenseBreakdownChart.jsx");
const apiBase = read("src/utils/apiBase.js");
const metricsRoute = read("src/api/accounting/metrics.js");
const healthRoute = read("src/api/accounting/health.routes.js");
const healthService = read("src/services/accounting/healthMonthlySnapshotService.js");
const server = read("src/server.js");
const qboAuth = read("src/api/auth/quickbooksAuth.js");
const qboSync = read("src/api/accounting/qbo-sync.js");
const financialCron = read("src/cron/qboFinancialHealth.cron.js");
const qboBackfillRunner = read("src/services/qboBackfillRunner.js");

test("apiFetch attaches Supabase bearer auth for protected accounting endpoints", () => {
  assert.match(apiBase, /supabase\.auth\.getSession\(\)/);
  assert.match(apiBase, /headers\.set\("Authorization", `Bearer \$\{token\}`\)/);
});

test("Health normal reads use persisted financial state instead of live-only QBO fetches", () => {
  for (const source of [dashboard, kpis, revenueChart, profitChart, expenseChart]) {
    assert.doesNotMatch(source, /live_only=true/);
  }
  assert.match(dashboard, /\/api\/accounting\/health\/monthly-summary/);
  assert.match(kpis, /\/api\/accounting\/health\/monthly-summary/);
  assert.match(revenueChart, /\/api\/accounting\/health\/series/);
  assert.match(profitChart, /\/api\/accounting\/health\/series/);
  assert.match(expenseChart, /\/api\/accounting\/health\/monthly-summary/);
  assert.match(healthRoute, /getMonthlyHealthSummary/);
  assert.match(healthService, /monthly_review_qbo_pnl_snapshots/);
  assert.match(metricsRoute, /const persistedOnly = String\(req\.query\?\.persisted_only/);
  assert.match(metricsRoute, /persisted_only: true/);
  assert.match(metricsRoute, /source: "cache_miss"/);
});

test("Health QBO authority is Cash basis only", () => {
  assert.match(healthService, /export const HEALTH_ACCOUNTING_METHOD = "Cash"/);
  assert.doesNotMatch(healthService, /export const HEALTH_ACCOUNTING_METHOD = "Accrual"/);
  assert.match(healthService, /assertHealthCashBasis\(accountingMethod\)/);
  assert.match(healthService, /\.eq\("accounting_method", HEALTH_ACCOUNTING_METHOD\)/);
  assert.match(healthService, /accountingMethod: HEALTH_ACCOUNTING_METHOD/);
});

test("Health accounting validation uses signed account rows while expense display is positive-only", () => {
  const signedSumBody = healthService.match(/function sumSignedAccountAmounts\(rows = \[\], type\) \{[\s\S]*?\n\}/)?.[0] || "";

  assert.match(healthService, /function sumSignedAccountAmounts/);
  assert.match(healthService, /expenses: sumSignedAccountAmounts\(summary\.account_rows, "Expense"\)/);
  assert.doesNotMatch(healthService, /function sumAccounts\(rows = \[\], type\)/);
  assert.doesNotMatch(signedSumBody, /Math\.abs/);
  assert.match(healthService, /function buildExpenseBreakdown/);
  assert.match(healthService, /const amount = Number\(account\.total_amount \?\? account\.balance \?\? 0\)/);
  assert.match(healthService, /if \(!\(amount > 0\)\) continue/);
  assert.match(healthService, /function buildExpenseAdjustments/);
  assert.match(healthService, /if \(!\(amount < 0\)\) continue/);
});

test("Health widgets no longer read QBO financial tables directly from the browser", () => {
  for (const source of [revenueChart, profitChart, expenseChart]) {
    assert.doesNotMatch(source, /services\/supabaseClient/);
    assert.doesNotMatch(source, /\.from\("financial_metrics"\)/);
    assert.doesNotMatch(source, /\.from\("expense_totals_monthly"\)/);
  }
});

test("manual Health refresh is bounded to the selected month QBO sync", () => {
  assert.match(dashboard, /\/api\/accounting\/health\/refresh\?\$\{params\.toString\(\)\}/);
  assert.match(dashboard, /body: \{ business_id: businessId, year, month \}/);
  assert.match(dashboard, /const startSelectedWindowImport = async \(\) =>/);
  assert.match(dashboard, /\/api\/qbo\/backfill\/start/);
  assert.match(dashboard, /anchor_year: historyYear/);
  assert.match(dashboard, /anchor_month: historyMonth/);
  assert.match(dashboard, /force: false/);
  assert.match(dashboard, /Import from QuickBooks|Refresh/);
});

test("QuickBooks connection bootstraps initial persisted Health history idempotently", () => {
  assert.match(qboAuth, /createTrackedQboHealthBackfill/);
  assert.match(qboAuth, /runQboBackfill/);
  assert.doesNotMatch(qboAuth, /shouldSkipBackfill/);
  assert.doesNotMatch(qboAuth, /backfillLast12Months/);
  assert.match(qboAuth, /setImmediate\(\(\) =>/);
});

test("QBO financial Health refresh runs in background without user session", () => {
  assert.match(financialCron, /from\("quickbooks_tokens"\)/);
  assert.match(financialCron, /refreshMonthlyQboFinancialSnapshot/);
  assert.match(financialCron, /setInterval\(\(\) =>/);
  assert.match(server, /startBackgroundWorkers\(\{ workers: \[[\s\S]*startQboFinancialHealthCron,/);
  assert.match(qboSync, /refreshMonthlyQboFinancialSnapshot/);
  assert.doesNotMatch(financialCron, /requireAuth|req\.auth|user_id/);
});

test("Health trailing-12 backfill is Cash basis and current-month anchored by default", () => {
  assert.match(qboBackfillRunner, /accounting_method = HEALTH_ACCOUNTING_METHOD/);
  assert.match(qboBackfillRunner, /accountingMethod: accounting_method/);
  assert.match(qboBackfillRunner, /const now = new Date\(\)/);
  assert.match(qboBackfillRunner, /month: now\.getMonth\(\) \+ 1/);
  assert.match(qboBackfillRunner, /trailingMonthWindow\(\{ anchorYear: anchorParts\.year, anchorMonth: anchorParts\.month, count: months_total \}\)/);
  assert.doesNotMatch(qboBackfillRunner, /lastFullMonthParts/);
});

test("existing Books Review private mounts remain unchanged", () => {
  assert.match(server, /app\.use\("\/api\/bookkeeping", \.\.\.requireCustomerOrAdminView, bookkeepingPlaidRouter\)/);
  assert.match(server, /app\.use\("\/api\/accounting\/metrics", \.\.\.requireCustomerOrAdminView, financialMetricsRoute\)/);
});

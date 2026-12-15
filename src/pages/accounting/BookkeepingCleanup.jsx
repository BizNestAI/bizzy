import { useFinancialConnectionAccess } from '../../context/FinancialConnectionAccess.jsx';
import { useBookkeepingChartOfAccounts } from "../../hooks/bookkeeping/useBookkeepingChartOfAccounts.js";
import { splitUndoReviewState } from "../../services/bookkeeping/splitUndoReviewState.js";
import { admissionNotice, shouldRefreshAdmission, admissionRefreshDelay, ADMISSION_REFRESH_LIMIT } from "../../utils/autoPostAdmissionView.js";
import useProcessingRunProgress from '../../hooks/useProcessingRunProgress.js';
import ProcessingProgressNotice from '../../components/Accounting/ProcessingProgressNotice.jsx';
import { refreshProcessingFeed } from '../../utils/processingProgressView.js';
import { confirmedMatchToastDescription } from "../../services/bookkeeping/incomingDepositMatchOutcome.js";
import { plaidStatusView, postingLabel } from '../../utils/plaidStatusView.js';
import { pendingResolutionRequestKey } from "../../services/bookkeeping/pendingResolutionRequest.js";
import { invalidatePendingResolutionCaches } from "../../services/bookkeeping/pendingResolutionFeedRefresh.js";
import { safeFetch, apiUrl } from "../../utils/safeFetch";
import { moduleSessionIdentity, moduleCacheVersion, readModuleSnapshot, writeModuleSnapshot } from '../../services/modules/moduleSessionCache.js';
import { resolveModuleDataState, unsafeModuleError } from '../../services/modules/moduleDataState.js';
import ModuleDataStatus from '../../components/UI/ModuleDataStatus.jsx';
/* global process */
import React, { useMemo, useState, useEffect, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { CalendarDays, CheckCircle2, CircleAlert, GripVertical, Link2, UploadCloud } from "lucide-react";
import { getDemoData, shouldUseDemoData } from "../../services/demo/demoClient.js";
import { useBusiness } from "../../context/BusinessContext.jsx";
import { useAdminView } from "../../context/AdminViewContext.jsx";
import BookkeepingFeed, { CoaDropdown } from "../../components/Accounting/BookkeepingFeed.jsx";
import ModuleHeader from "../../components/layout/ModuleHeader/ModuleHeader.jsx";
import { AnimatePresence, motion } from "framer-motion";
import BillingGate, { getBillingAccess, resolveStatusValue } from "../../components/Billing/BillingGate.jsx";
import {
  getAccounts as fetchAccounts,
  getTransactions as fetchTransactions,
  getTransactionCounts as fetchTransactionCounts,
  getQboCoa as fetchQboCoa,
  getQboAccountTypes as fetchQboAccountTypes,
  createQboAccount,
  approveTransactions,
  undoTransaction,
  rejectCreditCardPayment,
  markCreditCardPayment,
  confirmCreditCardPaymentMatch,
  discoverCreditCardPaymentMatch,
  confirmSplitTransaction,
  confirmLoanPaymentSplit,
  treatLoanPaymentAsRegularTransaction,
  updateHandledTransaction,
  excludeTransaction,
  restoreExcludedTransaction,
  getMappingStatus,
  getAccountMappings,
  getClarificationRequests,
  postTransactionToQuickBooks,
  linkExistingQuickBooksTransaction,
  inspectIncomingDepositMatch,
  refreshIncomingDepositMatch,
  confirmIncomingDepositMatch,
  rejectIncomingDepositMatch,
  undoIncomingDepositMatch,
  recordIncomingDepositAsNewIncome,
  saveTransactionResolution,
  saveCreditCardInflowResolution,
  getAutoPostStatus,
  updateAutoPostStatus,
  previewAutoPostAdmissionScope,
} from "../../services/bookkeeping/bookkeepingClient.js";
import { buildPaymentAccountDestinationOptions } from "../../services/bookkeeping/creditCardPaymentAccountOptions.js";
import { hasStrongCreditCardPaymentMemo, isCreditCardPaymentWorkflow } from "../../services/bookkeeping/creditCardPaymentStatus.js";
import { isExpenseRefundSelection } from "../../services/bookkeeping/expenseRefundTreatment.js";
import useOnboardingStatus from "../../hooks/useOnboardingStatus.js";
import useBillingStatus from "../../hooks/useBillingStatus.js";
import { ClarificationModal } from "../../components/Bizzy/OperatorRequestsPanel.jsx";
import {
  reloadCurrentBookkeepingView,
  suppressUndoneRowsFromLifecyclePage,
  buildOptimisticallyExcludedRow,
  patchFeedCacheForExclusion,
  buildLocallyPatchedBookkeepingRow,
} from "../../services/bookkeeping/bookkeepingFeedMirrorLocalState.js";
import { classifyBookkeepingLifecycle } from "../../services/bookkeeping/bookkeepingLifecycleClassifier.js";
import { bulkActionForFeed, isBulkActionEligible, summarizeBulkPost } from "../../services/bookkeeping/bookkeepingBulkActions.js";
import {
  getAccountCardOrderKey,
  moveAccountCard,
  orderAccountCards,
} from "../../services/bookkeeping/accountCardOrderPreference.js";
import { sortPlaidAccountsByConnectionState } from "../../services/plaid/plaidAccountConnectionState.js";
const __motionUsageForLint = motion;

async function mapWithConcurrency(items, limit, worker, onSettled = null) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runWorker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
      onSettled?.(results[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

const MOCK_ACCOUNTS = [
  { id: "acct-cc-1234", name: "Credit Card 1234", type: "Credit Card", balance: -1820.45 },
  { id: "acct-ch-5678", name: "Checking 5678", type: "Checking", balance: 8240.12 },
  { id: "acct-sv-9012", name: "Savings 9012", type: "Savings", balance: 15250.88 },
];
const CHART_OF_ACCOUNTS = [
  // Revenue
  { id: "coa-income-sales", name: "Income - Sales", type: "income" },
  { id: "coa-income-services", name: "Income - Services", type: "income" },
  { id: "coa-income-reimburse", name: "Income - Reimbursements", type: "income" },
  // Expenses
  { id: "coa-supplies", name: "Supplies", type: "expense" },
  { id: "coa-fuel", name: "Fuel", type: "expense" },
  { id: "coa-tools", name: "Tools & Equipment", type: "expense" },
  { id: "coa-advertising", name: "Advertising", type: "expense" },
  { id: "coa-meals", name: "Meals & Entertainment", type: "expense" },
  { id: "coa-prof-services", name: "Professional Services", type: "expense" },
  { id: "coa-software", name: "Software", type: "expense" },
  { id: "coa-travel", name: "Travel", type: "expense" },
  { id: "coa-rent", name: "Rent", type: "expense" },
  { id: "coa-other", name: "Other Expenses", type: "expense" },
  // Equity
  { id: "coa-equity-draws", name: "Owner Draws", type: "equity" },
  { id: "coa-equity-retained", name: "Retained Earnings", type: "equity" },
];

const DEMO_BOOKKEEPING = getDemoData()?.bookkeeping || {};
const DEMO_ACCOUNTS = Array.isArray(DEMO_BOOKKEEPING.accounts) && DEMO_BOOKKEEPING.accounts.length ? DEMO_BOOKKEEPING.accounts : MOCK_ACCOUNTS;
const DEMO_TRANSACTIONS = Array.isArray(DEMO_BOOKKEEPING.transactions) && DEMO_BOOKKEEPING.transactions.length ? DEMO_BOOKKEEPING.transactions : [];

const MOCK_TRANSACTIONS = DEMO_TRANSACTIONS.length ? DEMO_TRANSACTIONS : [
  {
    id: "txn-1",
    accountId: "acct-cc-1234",
    date: "2026-01-12",
    vendor: "Shell Fuel",
    location: "Anytown",
    description: "SHELL 2458 ANYTOWN",
    amount: -54.23,
    currentAccount: "Credit Card 1234",
    suggestedCategory: "Fuel",
    reason: "Recurring gas station charges.",
    confidence: "high",
    status: "needs_review",
    flagged: false,
  },
  {
    id: "txn-2",
    accountId: "acct-cc-1234",
    date: "2026-01-11",
    vendor: "Home Depot",
    location: "Cleveland",
    description: "HOMEDPOT #445",
    amount: -182.5,
    currentAccount: "Credit Card 1234",
    suggestedCategory: "Materials",
    reason: "Home improvement store similar to past materials purchases.",
    confidence: "medium",
    status: "needs_review",
    flagged: true,
  },
  {
    id: "txn-3",
    accountId: "acct-ch-5678",
    date: "2026-01-10",
    vendor: "QuickGas",
    location: "Akron",
    description: "QUICKGAS 8841",
    amount: -36.9,
    currentAccount: "Checking 5678",
    suggestedCategory: "Fuel",
    reason: "Looks like prior fuel transactions.",
    confidence: "high",
    status: "approved",
    flagged: false,
  },
  {
    id: "txn-4",
    accountId: "acct-ch-5678",
    date: "2025-12-22",
    vendor: "Roofing Supply Co",
    location: "Cincinnati",
    description: "ROOFING SUPPLY 3391",
    amount: -482.75,
    currentAccount: "Checking 5678",
    suggestedCategory: "Materials",
    reason: "Matches prior roofing material purchases.",
    confidence: "medium",
    status: "needs_review",
    flagged: false,
  },
  {
    id: "txn-5",
    accountId: "acct-sv-9012",
    date: "2025-12-18",
    vendor: "American Express",
    location: "Online",
    description: "AMEX PAYMENT",
    amount: 1250.0,
    currentAccount: "Savings 9012",
    suggestedCategory: "Transfer",
    reason: "Transfer between internal accounts.",
    confidence: "low",
    status: "uncategorized",
    flagged: true,
  },
  {
    id: "txn-6",
    accountId: "acct-cc-1234",
    date: "2025-12-15",
    vendor: "United Rentals",
    location: "Toledo",
    description: "UNITED RENTALS 9912",
    amount: -210.0,
    currentAccount: "Credit Card 1234",
    suggestedCategory: "Tools",
    reason: "Equipment rental similar to past jobs.",
    confidence: "high",
    status: "needs_review",
    flagged: false,
  },
];

const TABS = [
  { key: "needs_review", label: "Needs Review", icon: CircleAlert },
  { key: "handled", label: "Handled", icon: CheckCircle2 },
  { key: "posted", label: "Posted", icon: UploadCloud },
  { key: "matched", label: "Matched", icon: Link2 },
  { key: "pending", label: "Pending", icon: CircleAlert },
  { key: "excluded", label: "Excluded", icon: CircleAlert },
];

const DEMO_ACCOUNT_OPTIONS = [{ value: "all", label: "All Accounts" }, ...DEMO_ACCOUNTS.map((a) => ({ value: a.id, label: a.name }))];
const DEMO_ACCOUNT_LIST = DEMO_ACCOUNTS;
const TXN_DATA = MOCK_TRANSACTIONS;

const PAGE_SIZE_OPTIONS = [
  { value: 25, label: "25 per page" },
  { value: 50, label: "50 per page" },
  { value: 100, label: "100 per page" },
];

const PANEL_BG = "#151717";
const PANEL_BORDER = "rgba(255,255,255,0.06)";
const BOOKS_ACCOUNT_CACHE_PREFIX = "bizzi:books-review:accounts:";
const BOOKS_TXN_CACHE_PREFIX = "bizzi:books-review:transactions:";

const APPROVAL_LEDGER_CONFIRMATION_GRACE_MS = 5_000;

function localIsoDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addCalendarDaysIso(value, days = 1) {
  const [year, month, day] = String(value || "").split("-").map(Number);
  if (!year || !month || !day) return null;
  return localIsoDate(new Date(year, month - 1, day + days, 12));
}

function monthDateFilter(year, monthIndex) {
  const start = new Date(year, monthIndex, 1, 12);
  const endExclusive = new Date(year, monthIndex + 1, 1, 12);
  return {
    value: `month:${localIsoDate(start).slice(0, 7)}`,
    label: start.toLocaleDateString(undefined, { month: "long", year: "numeric" }),
    range: "custom",
    rangeStart: localIsoDate(start),
    rangeEnd: localIsoDate(endExclusive),
  };
}

function resolveBookkeepingDateFilter(value = "all") {
  if (["this_month", "last_30", "last_90", "all"].includes(value)) {
    return { value, range: value, rangeStart: null, rangeEnd: null };
  }
  if (String(value).startsWith("month:")) {
    const [year, month] = String(value).slice(6).split("-").map(Number);
    if (year && month >= 1 && month <= 12) return monthDateFilter(year, month - 1);
  }
  if (String(value).startsWith("custom:")) {
    const [, start, endInclusive] = String(value).split(":");
    if (/^\d{4}-\d{2}-\d{2}$/.test(start || "") && /^\d{4}-\d{2}-\d{2}$/.test(endInclusive || "") && start <= endInclusive) {
      return {
        value,
        label: `${new Date(`${start}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })} – ${new Date(`${endInclusive}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`,
        range: "custom",
        rangeStart: start,
        rangeEnd: addCalendarDaysIso(endInclusive),
      };
    }
  }
  return { value: "all", range: "all", rangeStart: null, rangeEnd: null };
}

function DateRangeFilter({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");
  const ref = useRef(null);
  const [months] = useState(() => {
    const now = new Date();
    return Array.from({ length: 12 }, (_, index) => monthDateFilter(now.getFullYear(), now.getMonth() - index));
  });
  const resolved = resolveBookkeepingDateFilter(value);
  const presetLabels = { all: "All dates", this_month: "This month", last_30: "Last 30 days", last_90: "Last 90 days" };

  useEffect(() => {
    const close = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  return (
    <div className="relative" ref={ref}>
      <button type="button" onClick={() => setOpen((current) => !current)} aria-expanded={open} className="flex max-w-[280px] items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-medium text-slate-100 transition-colors" style={{ background: PANEL_BG, borderColor: open ? "rgba(16,185,129,0.55)" : PANEL_BORDER, boxShadow: "0 10px 26px rgba(0,0,0,0.35)" }}>
        <CalendarDays className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
        <span className="truncate">{resolved.label || presetLabels[resolved.value] || "All dates"}</span>
        <span className="text-sm text-slate-300">▾</span>
      </button>
      {open ? (
        <div className="absolute left-0 z-30 mt-2 w-[min(92vw,420px)] rounded-2xl border p-3 text-sm shadow-[0_22px_55px_rgba(0,0,0,0.58)]" style={{ background: "rgba(21,23,23,0.99)", borderColor: PANEL_BORDER }}>
          <div className="grid grid-cols-2 gap-1.5">
            {[{ value: "all", label: "All dates" }, { value: "this_month", label: "This month" }, { value: "last_30", label: "Last 30 days" }, { value: "last_90", label: "Last 90 days" }].map((option) => (
              <button key={option.value} type="button" onClick={() => { onChange(option.value); setOpen(false); }} className={`rounded-lg px-3 py-2 text-left text-xs transition ${value === option.value ? "bg-emerald-400/12 text-emerald-200" : "bg-white/[0.035] text-slate-200 hover:bg-white/[0.07]"}`}>{option.label}</button>
            ))}
          </div>
          <div className="my-3 border-t border-white/8" />
          <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">Choose a month</div>
          <div className="grid max-h-36 grid-cols-2 gap-1 overflow-y-auto pr-1">
            {months.map((month) => (
              <button key={month.value} type="button" onClick={() => { onChange(month.value); setOpen(false); }} className={`rounded-lg px-3 py-2 text-left text-xs transition ${value === month.value ? "bg-emerald-400/12 text-emerald-200" : "text-slate-200 hover:bg-white/[0.06]"}`}>{month.label}</button>
            ))}
          </div>
          <div className="my-3 border-t border-white/8" />
          <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">Custom range</div>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-[10px] text-slate-400">Start<input aria-label="Start date" type="date" value={customStart} max={customEnd || undefined} onChange={(event) => setCustomStart(event.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-2 text-xs text-slate-100 [color-scheme:dark]" /></label>
            <label className="text-[10px] text-slate-400">End<input aria-label="End date" type="date" value={customEnd} min={customStart || undefined} onChange={(event) => setCustomEnd(event.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-2 text-xs text-slate-100 [color-scheme:dark]" /></label>
          </div>
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" onClick={() => { setCustomStart(""); setCustomEnd(""); onChange("all"); setOpen(false); }} className="mr-auto rounded-lg border border-white/10 px-3 py-2 text-xs font-medium text-slate-300 hover:border-white/20 hover:bg-white/[0.05] hover:text-white">Clear dates</button>
            <button type="button" onClick={() => setOpen(false)} className="rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/[0.05]">Cancel</button>
            <button type="button" disabled={!customStart || !customEnd || customStart > customEnd} onClick={() => { onChange(`custom:${customStart}:${customEnd}`); setOpen(false); }} className="rounded-lg border border-emerald-300/30 bg-emerald-400/12 px-3 py-2 text-xs font-semibold text-emerald-100 disabled:cursor-not-allowed disabled:opacity-40">Apply dates</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function buildAccountCacheKey(businessId) {
  if (!businessId) return null;
  return `${BOOKS_ACCOUNT_CACHE_PREFIX}${encodeURIComponent(String(businessId))}`;
}

function readAccountCardCache(businessId) {
  const cacheKey = buildAccountCacheKey(businessId);
  if (!cacheKey || typeof window === "undefined" || !window.sessionStorage) return [];
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(cacheKey) || "null");
    return parsed?.sessionIdentity === moduleSessionIdentity() && Array.isArray(parsed?.accounts) ? parsed.accounts : [];
  } catch {
    return [];
  }
}

function writeAccountCardCache(businessId, accounts) {
  const cacheKey = buildAccountCacheKey(businessId);
  if (!cacheKey || !Array.isArray(accounts) || typeof window === "undefined" || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(cacheKey, JSON.stringify({ accounts, sessionIdentity: moduleSessionIdentity(), cachedAt: Date.now() }));
  } catch {
    // Account-card cache failures must never block Books Review.
  }
}

function buildTransactionCacheKey({ businessId, accountFilter, activeTab, dateRange, page, rowsPerPage }) {
  if (!businessId || !accountFilter) return null;
  return `${BOOKS_TXN_CACHE_PREFIX}${[businessId, accountFilter, activeTab, dateRange, page, rowsPerPage]
    .map((part) => encodeURIComponent(String(part || "")))
    .join(":")}`;
}

function readTransactionPageCache(cacheKey) {
  if (!cacheKey || typeof window === "undefined" || !window.sessionStorage) return null;
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(cacheKey) || "null");
    const businessId = decodeURIComponent(cacheKey.slice(BOOKS_TXN_CACHE_PREFIX.length).split(':')[0]);
    if (!parsed || parsed.sessionIdentity !== moduleSessionIdentity() || parsed.cacheVersion !== moduleCacheVersion('financials', businessId)) return null;
    if (isInconsistentEmptyTransactionPage(parsed)) {
      window.sessionStorage.removeItem(cacheKey);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeTransactionPageCache(cacheKey, payload) {
  if (!cacheKey || typeof window === "undefined" || !window.sessionStorage) return;
  if (isInconsistentEmptyTransactionPage(payload)) return;
  try {
    window.sessionStorage.setItem(cacheKey, JSON.stringify({ ...payload, sessionIdentity: moduleSessionIdentity(), cacheVersion: moduleCacheVersion('financials', decodeURIComponent(cacheKey.slice(BOOKS_TXN_CACHE_PREFIX.length).split(':')[0])), cachedAt: Date.now() }));
  } catch {
    // Cache failures should never block bookkeeping.
  }
}

function updateCachedCreditCardPaymentFeeds({ businessId, transactionIds, plaidAccountIds, buildMatchedRow, fallbackRows = [] }) {
  if (!businessId || typeof window === "undefined" || !window.sessionStorage) return () => {};
  const ids = new Set((transactionIds || []).filter(Boolean).map(String));
  const accounts = new Set((plaidAccountIds || []).filter(Boolean).map(String));
  const prefix = `${BOOKS_TXN_CACHE_PREFIX}${encodeURIComponent(String(businessId))}:`;
  const snapshots = new Map();
  const rowsById = new Map((fallbackRows || []).filter(Boolean).map((row) => [String(row.id || row.transaction_id), row]));
  const keys = Array.from({ length: window.sessionStorage.length }, (_, index) => window.sessionStorage.key(index))
    .filter((key) => key?.startsWith(prefix));

  for (const key of keys) {
    const cached = readTransactionPageCache(key);
    cached?.rows?.forEach((row) => {
      if (ids.has(String(row.id))) rowsById.set(String(row.id), row);
    });
  }
  for (const key of keys) {
    const encodedParts = key.slice(BOOKS_TXN_CACHE_PREFIX.length).split(":");
    const [, encodedAccount, encodedTab, , encodedPage] = encodedParts;
    const cachedAccount = decodeURIComponent(encodedAccount || "");
    const cachedTab = decodeURIComponent(encodedTab || "");
    const cachedPage = Number(decodeURIComponent(encodedPage || "1"));
    if (!accounts.has(cachedAccount) || !["needs_review", "matched"].includes(cachedTab)) continue;
    const raw = window.sessionStorage.getItem(key);
    const cached = readTransactionPageCache(key);
    if (!raw || !cached?.rows) continue;
    snapshots.set(key, raw);
    const relevantRows = Array.from(rowsById.values()).filter((row) => {
      const rowAccount = row.accountId || row.plaid_account_id || row.account_id;
      return rowAccount && String(rowAccount) === cachedAccount;
    });
    const removed = cached.rows.filter((row) => ids.has(String(row.id))).length;
    let rows = cached.rows.filter((row) => !ids.has(String(row.id)));
    let totalCount = Math.max(0, Number(cached.totalCount ?? cached.rows.length) - removed);
    if (cachedTab === "matched" && cachedPage === 1) {
      const matchedRows = relevantRows.map(buildMatchedRow);
      rows = [...matchedRows, ...rows].filter((row, index, list) =>
        list.findIndex((candidate) => String(candidate.id) === String(row.id)) === index);
      totalCount += matchedRows.filter((row) => !cached.rows.some((existing) => String(existing.id) === String(row.id))).length;
    }
    writeTransactionPageCache(key, { ...cached, rows, totalCount });
  }
  return () => snapshots.forEach((value, key) => window.sessionStorage.setItem(key, value));
}

function updateAccountScopedExclusionCaches({ businessId, accountId, sourceTab, transaction, serverResult = {} }) {
  if (!businessId || !accountId || !transaction?.id || typeof window === "undefined" || !window.sessionStorage) return () => {};
  const prefix = `${BOOKS_TXN_CACHE_PREFIX}${encodeURIComponent(String(businessId))}:`;
  const snapshots = new Map();
  const keys = Array.from({ length: window.sessionStorage.length }, (_, index) => window.sessionStorage.key(index))
    .filter((key) => key?.startsWith(prefix));
  const excludedRow = buildOptimisticallyExcludedRow(transaction, serverResult);

  keys.forEach((key) => {
    const parts = key.slice(BOOKS_TXN_CACHE_PREFIX.length).split(":");
    const cachedAccount = decodeURIComponent(parts[1] || "");
    const cachedTab = decodeURIComponent(parts[2] || "");
    const cachedPage = Number(decodeURIComponent(parts[4] || "1"));
    const cachedPageSize = Number(decodeURIComponent(parts[5] || "25"));
    if (cachedAccount !== String(accountId) || ![sourceTab, "excluded"].includes(cachedTab)) return;
    const raw = window.sessionStorage.getItem(key);
    const cached = readTransactionPageCache(key);
    if (!raw || !cached) return;
    snapshots.set(key, raw);
    writeTransactionPageCache(key, patchFeedCacheForExclusion(cached, {
      transaction: excludedRow,
      sourceTab,
      targetTab: cachedTab,
      page: cachedPage,
      pageSize: cachedPageSize,
    }));
  });
  return () => snapshots.forEach((value, key) => window.sessionStorage.setItem(key, value));
}

function isInconsistentEmptyTransactionPage(payload = {}) {
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  const total =
    (typeof payload.totalCount === "number" ? payload.totalCount : null) ??
    (typeof payload.total_count === "number" ? payload.total_count : null) ??
    (typeof payload.meta?.total_count === "number" ? payload.meta.total_count : null) ??
    null;
  return rows.length === 0 && Number(total || 0) > 0;
}


function SummaryCard({ value, label, subtext }) {
  return (
    <div
      className="rounded-xl px-4 py-3 flex flex-col gap-1 border"
      style={{ background: PANEL_BG, borderColor: PANEL_BORDER }}
    >
      <div className="h-[2px] w-full bg-emerald-400 mb-2" />
      <div className="text-xl font-semibold text-slate-50">{value}</div>
      <div className="text-xs text-slate-300">{label}</div>
      {subtext ? <div className="text-[11px] text-slate-500">{subtext}</div> : null}
    </div>
  );
}

function formatShortDate(dateStr) {
  if (!dateStr) return null;
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}-${d.getFullYear()}`;
}

function formatPostingAmount(txn = {}) {
  const amount = Number(txn.signed_amount ?? txn.signedAmount ?? txn.amount ?? 0) || 0;
  return `${amount < 0 ? "-" : "+"}$${Math.abs(amount).toFixed(2)}`;
}

function duplicateEntityNoun(result = {}) {
  const type = String(result?.candidates?.[0]?.qbo_txn_type || result?.postingSummary?.qbo_txn_type || "").toLowerCase();
  const amount = Number(result?.transaction?.amount ?? result?.postingSummary?.amount ?? 0);
  if (type.includes("deposit") || amount > 0) return "deposits";
  if (type.includes("purchase") || type.includes("expense") || type.includes("creditcardcharge") || amount < 0) return "expenses";
  return "transactions";
}

function getManualPostSummary(txn = {}) {
  const splitLines = Array.isArray(txn.split_lines)
    ? txn.split_lines
    : Array.isArray(txn.split_transaction?.lines)
      ? txn.split_transaction.lines
      : [];
  const isSplit = txn.meta?.taxonomy_type === "split_transaction" && splitLines.length >= 2;
  const preflight = txn.provider_free_preflight || null;
  return {
    date: txn.date || "Unknown",
    description: txn.description || txn.vendor || txn.payee || "Unknown",
    amount: formatPostingAmount(txn),
    account: isSplit
      ? "Transaction Split"
      : txn.glAccountName || txn.final_qbo_account_name || txn.suggestedAccountName || txn.currentAccount || "Unselected",
    isSplit,
    splitLines,
    preview: preflight?.preview_ready === true ? preflight : null,
  };
}

function buildManualPostError(err) {
  const body = err?.body && typeof err.body === "object" ? err.body : {};
  const rawMessage = String(
    err?.message ||
      err?.error ||
      body?.message ||
      body?.error ||
      body?.reason ||
      err ||
      "QuickBooks rejected the transaction."
  );
  const normalized = [
    rawMessage,
    body?.error,
    body?.provider_code,
    body?.provider_detail,
  ].filter(Boolean).join(" ").toLowerCase();
  const referenceId = body?.reference_id || body?.qbo_request_id || err?.qbo_request_id || null;
  const withReference = (detail) => referenceId ? `${detail} Reference: ${referenceId}.` : detail;
  if (normalized.includes("qbo_duplicate_found") || normalized.includes("possible_qbo_duplicate")) {
    return {
      type: "fuzzy_duplicate",
      title: "Possible duplicate",
      message: "QuickBooks already has a similar transaction.",
      candidates: body?.duplicate_check?.candidates || [],
    };
  }
  if (normalized.includes("qbo_transaction_rejected")) {
    return {
      type: "error",
      title: "QuickBooks rejected this transaction",
      message: body?.message || "QuickBooks could not accept this transaction.",
      detail: withReference(body?.provider_detail || "Review the selected account and transaction details, then try again"),
      primaryLabel: "Close",
    };
  }
  if (normalized.includes("existing_qbo_match_found")) {
    return {
      type: "error",
      title: "Existing QuickBooks match found",
      message: "Bizzi found an existing QuickBooks transaction that matches this item and did not create a duplicate.",
      detail: withReference("The transaction remains in Handled. Open its matching workflow to review and link the existing record"),
      primaryLabel: "Close",
    };
  }
  if (normalized.includes("match_check_unavailable") || normalized.includes("could_not_check_qbo") || normalized.includes("duplicate_preflight")) {
    return {
      type: "duplicate_check_unavailable",
      title: "QuickBooks duplicate check unavailable",
      message: "Bizzi could not verify whether this transaction already exists in QuickBooks. Posting anyway could create a duplicate. You can correct any duplicate during reconciliation.",
      detail: withReference("The transaction remains in Handled and nothing was sent to QuickBooks"),
      duplicateCheck: body?.duplicate_check || null,
      overrideToken: body?.duplicate_check_override_token || null,
    };
  }
  if (normalized.includes("split_transaction") || normalized.includes("missing_final_qbo_account")) {
    return {
      type: "error",
      title: "QuickBooks could not post this split transaction",
      message: "Your split was preserved and nothing was marked Posted.",
      detail: withReference("Please try again. If the issue continues, Bizzi support can use the posting operation details to investigate"),
      primaryLabel: "Close",
    };
  }
  if (normalized.includes("missing_qbo_account_mapping")) {
    return {
      type: "mapping",
      title: "Map this account before posting",
      message:
        "Bizzi needs to know which QuickBooks bank or credit-card account matches this connected account before it can post.",
      detail:
        "Go to Settings > Integrations, open QuickBooks, and map the Plaid account to its matching QuickBooks account. This keeps the transaction in the correct QuickBooks register and prevents posting to the wrong account.",
      primaryLabel: "Go to Integrations",
    };
  }
  if (normalized.includes("vendor_qbo_auth_required")) {
    return {
      type: "error",
      title: "Reconnect QuickBooks",
      message: "QuickBooks needs to be reconnected before Bizzi can post this transaction.",
      detail: "Nothing was marked Posted. Reconnect QuickBooks, then try posting again.",
      primaryLabel: "Close",
    };
  }
  if (normalized.includes("vendor_qbo_lookup_failed") || normalized.includes("vendor_qbo_rate_limited") || normalized.includes("vendor_qbo_timeout")) {
    return {
      type: "error",
      title: "QuickBooks Vendor check failed",
      message: "Bizzi couldn't verify the Vendor in QuickBooks. Please try again shortly.",
      detail: "Nothing was marked Posted. Bizzi will not post merchant expenses without a verified Vendor.",
      primaryLabel: "Close",
    };
  }
  if (normalized.includes("vendor_qbo_name_conflict")) {
    return {
      type: "error",
      title: "Review Vendor mapping",
      message: "QuickBooks reported a Vendor name conflict. Review the Vendor mapping before posting.",
      detail: "Nothing was marked Posted. This prevents Bizzi from creating or using the wrong Vendor.",
      primaryLabel: "Close",
    };
  }
  if (normalized.includes("vendor_qbo_validation_failed")) {
    return {
      type: "error",
      title: "Vendor needs review",
      message: "QuickBooks rejected the Vendor information for this transaction.",
      detail: "Nothing was marked Posted. Review the Vendor mapping, then try again.",
      primaryLabel: "Close",
    };
  }
  if (normalized.includes("vendor_qbo_create_unknown")) {
    return {
      type: "error",
      title: "QuickBooks Vendor status unknown",
      message: "Bizzi couldn't confirm whether QuickBooks created the Vendor. Please try again shortly.",
      detail: "Nothing was marked Posted. Bizzi will re-check QuickBooks before any retry creates a Vendor.",
      primaryLabel: "Close",
    };
  }
  return {
    type: "error",
    title: "QuickBooks did not post this transaction",
    message: rawMessage,
    detail: withReference("Nothing was marked Posted. You can try again after fixing the issue"),
    primaryLabel: "Close",
  };
}

function buildFuzzyDuplicateChallenge(result, transaction) {
  return {
    type: "fuzzy_duplicate",
    title: "Possible duplicate",
    transaction,
    postingSummary: result?.transaction || null,
    candidates: result?.candidates || (result?.candidate ? [result.candidate] : []),
    challengeId: result?.challenge_id || null,
  };
}

function AccountCard({
  account,
  selected,
  onClick,
  autoPostStatus = null,
  dragging = false,
  dragTarget = false,
  onDragStart,
  onDragEnter,
  onDragOver,
  onDrop,
  onDragEnd,
  onConnectionAction,
}) {
  const firstImported = formatShortDate(account.firstImportedTransactionDate);
  const latestImported = formatShortDate(account.latestImportedTransactionDate);
  const importRange =
    firstImported && latestImported
      ? firstImported === latestImported
        ? `Imported range: ${firstImported}`
        : `Imported range: ${firstImported} to ${latestImported}`
      : null;
  const activeRange = postingLabel(account, autoPostStatus);
  const connectionState = account.connection_state || "connected";
  const disconnected = connectionState === "disconnected";
  const attentionRequired = connectionState === "attention_required";
  const syncTemporarilyUnavailable = account.sync_availability === "temporarily_unavailable";
  const closedHistorical = connectionState === "closed_historical";
  const connectionLabel = plaidStatusView(account).label;

  return (
    <div
      draggable
      onDragStart={onDragStart}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      aria-grabbed={dragging}
      title="Drag left or right to reorder"
      className={`relative z-0 flex min-w-[220px] cursor-grab flex-col rounded-xl border text-left transition hover:scale-[1.015] hover:z-10 focus-within:z-10 active:cursor-grabbing ${dragging ? "opacity-50 scale-[0.98]" : ""}`}
      style={{
        background: disconnected || closedHistorical ? "rgba(255,255,255,0.022)" : PANEL_BG,
        borderColor: dragTarget || selected
          ? "rgba(16,185,129,0.6)"
          : attentionRequired || syncTemporarilyUnavailable
            ? "rgba(251,191,36,0.4)"
            : PANEL_BORDER,
        boxShadow: selected ? "0 10px 30px rgba(0,0,0,0.35)" : "none",
      }}
    >
      <button
        type="button"
        onClick={onClick}
        aria-label={`${account.name}. Select account. Drag left or right to reorder account cards.`}
        className="flex w-full flex-1 flex-col gap-1 px-5 py-2 text-left focus:outline-none"
      >
      <div className="flex w-full items-center justify-between text-[11px] uppercase tracking-wide text-slate-300">
        <span>{account.type}</span>
        <span className="flex items-center gap-1.5">
          {Number(account.toReview || 0) > 0 ? (
            <span className="text-emerald-300">{account.toReview} to review</span>
          ) : null}
          <GripVertical size={14} className="text-slate-500" aria-hidden="true" />
        </span>
      </div>
      <div className="break-words text-base font-semibold text-slate-50">{account.name}</div>
      <div className={`text-[11px] font-semibold ${attentionRequired || syncTemporarilyUnavailable ? "text-amber-300" : disconnected || closedHistorical ? "text-slate-400" : "text-emerald-300"}`}>
        {connectionLabel}
      </div>
      {disconnected && account.disconnected_at ? <div className="text-[11px] text-slate-500">Sync stopped {new Date(account.disconnected_at).toLocaleString()}</div> : null}
      {latestImported && (disconnected || closedHistorical)
        ? <div className="text-[11px] text-slate-400">Imported through {latestImported}</div>
        : importRange ? <div className="text-[11px] text-slate-400">{importRange}</div> : null}
      {attentionRequired ? <div className="text-[11px] text-slate-400">Plaid requires this institution to be reconnected before new transactions can sync.</div> : null}
      {disconnected ? <div className="text-[11px] text-slate-400">Historical transactions remain available.</div> : null}
      {!disconnected && !closedHistorical ? <div className="text-[11px] text-slate-500">{activeRange}</div> : null}
      </button>
      {(disconnected || attentionRequired) ? (
        <button type="button" onClick={onConnectionAction}
          className={`mx-5 mb-2 self-start text-[11px] font-semibold ${attentionRequired ? "text-amber-200" : "text-emerald-300"} hover:underline`}>
          Reconnect in Settings
        </button>
      ) : null}
    </div>
  );
}

function getAcctKey(a) {
  return a?.plaid_account_id || a?.plaidAccountId || a?.id || null;
}

function getTxnAccountKey(txn = {}) {
  return txn.plaid_account_id || txn.plaidAccountId || txn.accountId || txn.account_id || null;
}

function matchesBooksTab(txn = {}, tabKey = "needs_review") {
  const status = txn.status || "needs_review";
  if (tabKey === "all") return true;
  const lifecycle = classifyBookkeepingLifecycle(txn).bucket;
  if (["needs_review", "handled", "posted", "matched", "pending", "excluded"].includes(tabKey)) {
    return lifecycle === tabKey;
  }
  if (tabKey === "uncategorized") {
    return status === "uncategorized" || txn.currentAccount === "Uncategorized" || txn.currentAccount === "Ask My Accountant";
  }
  if (tabKey === "reconciled") return lifecycle === "matched";
  if (tabKey === "flagged") return Boolean(txn.flagged);
  return false;
}

function hasIncomingDepositMatchWorkflow(txn = {}) {
  const meta = txn.meta || {};
  const status = txn.incoming_deposit_match_status || meta.incoming_deposit_match_status || null;
  const blockReason = meta.post_block_reason || txn.post_error || null;
  return (
    txn.status === "matched_existing_qbo" ||
    txn.matched_existing_qbo === true ||
    ["needs_confirmation", "ambiguous", "match_check_unavailable", "confirmed"].includes(String(status || "")) ||
    ["possible_existing_qbo_match", "incoming_deposit_needs_match", "match_check_unavailable", "incoming_deposit_bank_account_mapping_unverified", "incoming_deposit_match_rejected_review_required"].includes(String(blockReason || ""))
  );
}

function isWithinBookkeepingDateRange(dateStr, dateRange, { ignoreRange = false, now = new Date() } = {}) {
  if (ignoreRange) return true;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return true;
  const diffDays = (now - d) / (1000 * 60 * 60 * 24);
  if (dateRange === "this_month") {
    return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
  }
  if (dateRange === "last_30") return diffDays <= 30;
  if (dateRange === "last_90") return diffDays <= 90;
  const resolved = resolveBookkeepingDateFilter(dateRange);
  if (resolved.range === "custom") {
    const date = localIsoDate(d);
    return (!resolved.rangeStart || date >= resolved.rangeStart) && (!resolved.rangeEnd || date < resolved.rangeEnd);
  }
  return true;
}

function adjustCount(value, delta) {
  if (value === null || value === undefined || !Number.isFinite(delta) || delta === 0) return value;
  return Math.max(0, Number(value || 0) + delta);
}

function isNeedsReviewTransaction(txn = {}) {
  return matchesBooksTab(txn, "needs_review");
}

function transitionDelay(ms = 450) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function BookkeepingCleanup() {
  const { currentBusiness } = useBusiness?.() || {};
  const adminView = useAdminView();
  const { readOnly: connectionReadOnly } = useFinancialConnectionAccess();
  const usingDemo = shouldUseDemoData(currentBusiness);
  const rulesButtonDisabled = false;
  const businessId = adminView.active ? adminView.businessId : (currentBusiness?.id || localStorage.getItem("currentBusinessId"));
  const userId = adminView.active ? "admin_view" : localStorage.getItem("user_id");
  const { status: billingStatus, loading: loadingBillingStatus } = useBillingStatus(businessId, userId);
  const billingAccess = getBillingAccess(resolveStatusValue(billingStatus));
  const canRunAI = connectionReadOnly || adminView.active ? false : (usingDemo ? true : billingAccess.canRunAI);
  const canBookkeepingWrite = !connectionReadOnly && (adminView.bookkeepingAccess === true || canRunAI);
  const [accounts, setAccounts] = useState(() =>
    usingDemo ? DEMO_ACCOUNT_LIST : readAccountCardCache(businessId)
  );
  const accountCacheBusinessIdRef = useRef(businessId);
  const { accounts: chartAccounts, setAccounts: setChartAccounts, ready: coaReady,
    error: coaError, reload: reloadCoa } = useBookkeepingChartOfAccounts({
    businessId, accessScope: adminView.active ? `admin:${adminView.businessId}:${adminView.expiresAt}` : "customer",
    demo: usingDemo, demoAccounts: CHART_OF_ACCOUNTS, load: fetchQboCoa,
  });
  const [qboAccountTypes, setQboAccountTypes] = useState([]);
  const rawTransactions = React.useMemo(() => (usingDemo ? TXN_DATA : []), [usingDemo]);
  const savedView = readModuleSnapshot("financials-view", { businessId })?.data;
  const [activeTab, setActiveTab] = useState(() => savedView?.activeTab || "needs_review");
  const [dateRange, setDateRange] = useState(() => savedView?.dateRange || "all");
  const [accountFilter, setAccountFilter] = useState(() => { const cached = readAccountCardCache(businessId); const account = cached.find(item => item.connection_state === "connected") || cached[0]; return usingDemo ? getAcctKey(DEMO_ACCOUNT_LIST[0]) : savedView?.accountFilter || (account ? getAcctKey(account) : null); });
  const [rowsPerPage, setRowsPerPage] = useState(() => savedView?.rowsPerPage || 25);
  const [page, setPage] = useState(() => savedView?.page || 1);
  const booksProgressScopeRef = useRef({ businessId, accountFilter });
  booksProgressScopeRef.current = { businessId, accountFilter };
  const initialPage = usingDemo ? null : readTransactionPageCache(buildTransactionCacheKey({ businessId, accountFilter, activeTab, dateRange, page, rowsPerPage }));
  const [transactionDataKey, setTransactionDataKey] = useState([businessId || "", accountFilter || "", activeTab, dateRange, page, rowsPerPage].join("|"));
  const [transactions, setTransactions] = useState(() => initialPage?.rows || []);
  const [totalCount, setTotalCount] = useState(() => initialPage?.totalCount ?? null);
  // Mutation invalidation expires reusable caches, not the currently mounted
  // business/account/feed. Keep its rendered page available during revalidation.
  const visibleTransactionPageRef = useRef(null);
  visibleTransactionPageRef.current = { viewKey: transactionDataKey, rows: transactions, totalCount };
  const [lastSyncAt, setLastSyncAt] = useState(null);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [loadingTxns, setLoadingTxns] = useState(false);
  const [backgroundRefreshingTxns, setBackgroundRefreshingTxns] = useState(false);
  const [transactionLoadError, setTransactionLoadError] = useState(null);
  const [categorizationStatus, setCategorizationStatus] = useState(null);
  const [tabCounts, setTabCounts] = useState({ needs_review: null, handled: null, posted: null, matched: null, pending: null, excluded: null });
  const [countsRefreshKey, setCountsRefreshKey] = useState(0);
  const countsRequestSeqRef = useRef(0);
  const lastSuccessfulTransactionPagesRef = useRef(new Map());
  const approvalMutationLedgerRef = useRef(new Map());
  const transactionReloadSeqRef = useRef(0);
  const transactionViewKeyRef = useRef("");
  const transactionRequestAbortRef = useRef(null);
  const reloadTransactionsRef = useRef(null);
  const handlePendingResolution = useCallback(async (row, action, payload = {}) => {
    const base = `/api/bookkeeping/transactions/${encodeURIComponent(row.id)}/pending-resolution`;
    const headers = { "x-business-id": businessId };
    if (action === "load") return safeFetch(apiUrl(base), { method: "GET", headers });
    const result = await safeFetch(apiUrl(`${base}/confirm-settled`), { method: "POST", headers,
      body: { ...payload, idempotency_key: pendingResolutionRequestKey({ businessId, transactionId: row.id, action, payload }) } });
    // Invalidate every cached feed for this business, not just the visible tab.
    invalidatePendingResolutionCaches(businessId, window.sessionStorage);
    lastSuccessfulTransactionPagesRef.current.clear();
    await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false, refreshCounts: true });
    return result;
  }, [businessId]);
  const [approvalLedgerVersion, setApprovalLedgerVersion] = useState(0);
  const accountOverrides = useRef(new Map());
  const accountScrollRef = useRef(null);
  const [showAccountScrollLeft, setShowAccountScrollLeft] = useState(false);
  const [showAccountScrollRight, setShowAccountScrollRight] = useState(false);
  const accountOrderKey = useMemo(
    () => getAccountCardOrderKey({ businessId, userId }),
    [businessId, userId]
  );
  const [accountCardOrder, setAccountCardOrder] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(getAccountCardOrderKey({ businessId, userId })) || "[]");
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  });
  const [draggedAccountKey, setDraggedAccountKey] = useState(null);
  const [dragTargetAccountKey, setDragTargetAccountKey] = useState(null);
  const ignoreAccountClickUntilRef = useRef(0);

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(accountOrderKey) || "[]");
      setAccountCardOrder(Array.isArray(saved) ? saved : []);
    } catch {
      setAccountCardOrder([]);
    }
  }, [accountOrderKey]);

  const { plaidConnected } = useOnboardingStatus({ currentBusiness });
  const hasLiveAccounts = useMemo(
    () => !usingDemo && Array.isArray(accounts) && accounts.length > 0,
    [accounts, usingDemo]
  );
  const effectivePlaidConnected = useMemo(
    () => plaidConnected || hasLiveAccounts,
    [plaidConnected, hasLiveAccounts]
  );
  const hasPlaidHistory = useMemo(() => {
    if (usingDemo) return false;
    if (hasLiveAccounts) return true;
    if (lastSyncAt) return true;
    if (typeof totalCount === "number" && totalCount > 0) return true;
    if (Array.isArray(transactions) && transactions.length > 0) return true;
    return false;
  }, [usingDemo, hasLiveAccounts, lastSyncAt, totalCount, transactions]);

  const plaidDisconnected = useMemo(() => {
    if (usingDemo) return false;
    if (loadingAccounts || loadingTxns) return false;
    return !effectivePlaidConnected && hasPlaidHistory;
  }, [usingDemo, loadingAccounts, loadingTxns, effectivePlaidConnected, hasPlaidHistory]);

  const plaidNeverConnected = useMemo(() => {
    if (usingDemo) return false;
    if (loadingAccounts || loadingTxns) return false;
    return !plaidConnected && !hasPlaidHistory;
  }, [usingDemo, loadingAccounts, loadingTxns, plaidConnected, hasPlaidHistory]);

  const updateAccountScrollButtons = useCallback(() => {
    const el = accountScrollRef.current;
    if (!el) return;
    setShowAccountScrollLeft(el.scrollLeft > 4);
    setShowAccountScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  const scrollAccountsBy = useCallback((delta) => {
    const el = accountScrollRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: "smooth" });
  }, []);

  useEffect(() => {
    updateAccountScrollButtons();
    const el = accountScrollRef.current;
    if (!el) return undefined;
    const onScroll = () => updateAccountScrollButtons();
    window.addEventListener("resize", updateAccountScrollButtons);
    el.addEventListener("scroll", onScroll);
    return () => {
      window.removeEventListener("resize", updateAccountScrollButtons);
      el.removeEventListener("scroll", onScroll);
    };
  }, [updateAccountScrollButtons]);

  const guessAccountId = React.useCallback((txn) => {
    const text = `${txn.description || ""} ${txn.vendor || ""}`.toLowerCase();
    const keywordMap = [
      { id: "coa-fuel", keys: ["fuel", "gas", "shell", "quickgas"] },
      { id: "coa-tools", keys: ["home depot", "roof", "tool", "rental", "supply"] },
      { id: "coa-prof-services", keys: ["accountant", "legal", "consult", "express"] },
      { id: "coa-advertising", keys: ["ads", "advert", "marketing"] },
      { id: "coa-software", keys: ["software", "saas", "subscription"] },
      { id: "coa-meals", keys: ["restaurant", "cafe", "food", "meal"] },
      { id: "coa-travel", keys: ["hotel", "air", "uber", "lyft"] },
      { id: "coa-income-sales", keys: ["invoice", "payment", "deposit", "sale", "received", "income"] },
    ];
    for (const entry of keywordMap) {
      if (entry.keys.some((k) => text.includes(k))) return entry.id;
    }
    return txn.amount > 0 ? "coa-income-sales" : "coa-other";
  }, []);

  useEffect(() => {
    if (usingDemo) {
      const mapped = rawTransactions.map((t) => {
        const suggestedAccountId = t.suggestedAccountId || guessAccountId(t);
        return {
          ...t,
          suggestedAccountId,
          glAccountId: t.glAccountId || suggestedAccountId,
        };
      });
      setTransactions(mapped);
    }
  }, [rawTransactions, guessAccountId, usingDemo]);

  const dateFilter = useMemo(() => resolveBookkeepingDateFilter(dateRange), [dateRange]);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [bulkAccountId, setBulkAccountId] = useState("");
  const [showCategorized] = useState(false);

  useEffect(() => {
    if (usingDemo || accountCacheBusinessIdRef.current === businessId) return;
    accountCacheBusinessIdRef.current = businessId;
    const cachedAccounts = readAccountCardCache(businessId);
    setAccounts(cachedAccounts);
    const defaultAccount = cachedAccounts.find((account) => account.connection_state === "connected") || cachedAccounts[0];
    setAccountFilter(defaultAccount ? getAcctKey(defaultAccount) : null);
  }, [businessId, usingDemo]);

  const transactionViewKey = useMemo(
    () => [businessId || "", accountFilter || "", activeTab || "", dateRange || "", page, rowsPerPage].join("|"),
    [activeTab, accountFilter, businessId, dateRange, page, rowsPerPage]
  );
  useEffect(() => {
    if (!usingDemo && businessId && accountFilter) writeModuleSnapshot('financials-view', { businessId }, { accountFilter, activeTab, dateRange, page, rowsPerPage });
  }, [usingDemo, businessId, accountFilter, activeTab, dateRange, page, rowsPerPage]);
  transactionViewKeyRef.current = transactionViewKey;
  const showPostedToast = () => window.alert("Already posted to QuickBooks.");
  const [mappingStatus, setMappingStatus] = useState(null);
  const [loadingMappingStatus, setLoadingMappingStatus] = useState(false);
  const [ccPaymentAccounts, setCcPaymentAccounts] = useState([]);
  const [ccPaymentAccountsLoaded, setCcPaymentAccountsLoaded] = useState(false);
  const [loadingCcPaymentAccounts, setLoadingCcPaymentAccounts] = useState(false);
  const [ccPaymentAccountsError, setCcPaymentAccountsError] = useState("");
  const ccPaymentAccountsRequestRef = useRef(0);
  const [rawAutoPostStatus, setAutoPostStatus] = useState(null);
  const autoPostStatus = connectionReadOnly ? { ...rawAutoPostStatus, auto_post_to_quickbooks: false } : rawAutoPostStatus;
  const [loadingAutoPost, setLoadingAutoPost] = useState(false);
  const [autoPostReadError, setAutoPostReadError] = useState(null);
  const autoPostReadSequence = useRef(0);
  const autoPostReadScope = `${businessId}:${adminView.active}:${adminView.expiresAt || ""}`;
  const autoPostReadScopeRef = useRef(autoPostReadScope);
  autoPostReadScopeRef.current = autoPostReadScope;
  const [savingAutoPost, setSavingAutoPost] = useState(false);
  const [autoPostConfirmOpen, setAutoPostConfirmOpen] = useState(false);
  const [autoPostScopeDate, setAutoPostScopeDate] = useState("");
  const [autoPostAdmissionPreview, setAutoPostAdmissionPreview] = useState(null);
  const [loadingAdmissionPreview, setLoadingAdmissionPreview] = useState(false);
  const [admissionPreviewError, setAdmissionPreviewError] = useState("");
  const [postingTransactionIds, setPostingTransactionIds] = useState(() => new Set());
  const [undoingTransactionIds, setUndoingTransactionIds] = useState(() => new Set());
  const [excludingTransactionIds, setExcludingTransactionIds] = useState(() => new Set());
  const exclusionInFlightRef = useRef(new Set());
  const excludedTransactionIdsRef = useRef(new Set());
  const undoSuppressedIdsRef = useRef(new Set());
  const [incomingDepositMatchActionState, setIncomingDepositMatchActionState] = useState({});
  const [ccPaymentActionState, setCcPaymentActionState] = useState({});
  const incomingDepositActionInFlightRef = useRef(new Set());
  const incomingDepositMatchedSuppressRef = useRef(new Set());
  const ccDiscoverySeqRef = useRef(new Map());
  const ccDiscoveryAbortRef = useRef(new Map());
  const ccConfirmInFlightRef = useRef(new Set());
  const mountedRef = useRef(true);
  const [incomingDepositUndoTxn, setIncomingDepositUndoTxn] = useState(null);
  const [manualPostTxn, setManualPostTxn] = useState(null);
  const [manualPostResult, setManualPostResult] = useState(null);
  const [bulkPostDialog, setBulkPostDialog] = useState(null);
  const [bulkPosting, setBulkPosting] = useState(false);
  const manualPostTriggerRef = useRef(null);
  const manualPostDialogRef = useRef(null);
  const activeManualPostRequestsRef = useRef(new Set());
  const [clarRequests, setClarRequests] = useState([]);
  const [clarOpen, setClarOpen] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    mountedRef.current = true;
    const discoveryRequests = ccDiscoveryAbortRef.current;
    return () => {
    mountedRef.current = false;
    transactionRequestAbortRef.current?.abort();
    discoveryRequests.forEach((controller) => controller?.abort?.());
    discoveryRequests.clear();
    };
  }, []);

  useEffect(() => {
    transactionViewKeyRef.current = transactionViewKey;
  }, [transactionViewKey]);

  const bumpApprovalLedgerVersion = useCallback(() => {
    setApprovalLedgerVersion((value) => value + 1);
  }, []);

  const setApprovalLedgerEntry = useCallback((transactionId, patch) => {
    if (!transactionId) return null;
    const key = String(transactionId);
    const current = approvalMutationLedgerRef.current.get(key) || {};
    const next = {
      ...current,
      ...patch,
      transactionId: key,
    };
    approvalMutationLedgerRef.current.set(key, next);
    bumpApprovalLedgerVersion();
    return next;
  }, [bumpApprovalLedgerVersion]);

  const removeApprovalLedgerEntry = useCallback((transactionId) => {
    if (!transactionId) return;
    if (approvalMutationLedgerRef.current.delete(String(transactionId))) {
      bumpApprovalLedgerVersion();
    }
  }, [bumpApprovalLedgerVersion]);

  const approvalLedgerEntries = useMemo(
    () => {
      void approvalLedgerVersion;
      return Array.from(approvalMutationLedgerRef.current.values());
    },
    [approvalLedgerVersion]
  );

  // A confirmed optimistic mutation is only allowed to mask an older read for a
  // short propagation window. After that, the canonical feed wins: if the
  // backend returns the transaction to Needs Review, it must be visible and
  // actionable instead of being hidden forever by browser-local state.
  const isApprovalLedgerEntryActive = useCallback((entry = {}, now = Date.now()) => {
    if (entry.status === "pending") return true;
    if (entry.status !== "confirmed") return false;
    const confirmedAt = Number(entry.confirmedAt || 0);
    return confirmedAt > 0 && now - confirmedAt < APPROVAL_LEDGER_CONFIRMATION_GRACE_MS;
  }, []);

  const pendingApprovalIds = useMemo(
    () => new Set(
      approvalLedgerEntries
        .filter((entry) => isApprovalLedgerEntryActive(entry))
        .map((entry) => String(entry.transactionId))
    ),
    [approvalLedgerEntries, isApprovalLedgerEntryActive]
  );

  const suppressLedgerRowsFromNeedsReview = useCallback((rows = [], totalValue = null) => {
    const ledger = approvalMutationLedgerRef.current;
    if (!ledger.size) {
      return { rows, totalCount: totalValue, staleApprovalIds: new Set() };
    }
    const staleApprovalIds = new Set();
    let removed = 0;
    const now = Date.now();
    const nextRows = (rows || []).filter((txn) => {
      const entry = ledger.get(String(txn?.id || ""));
      if (!entry) return true;
      if (!isNeedsReviewTransaction(txn) || entry.status === "pending") return true;
      if (!isApprovalLedgerEntryActive(entry, now)) return true;
      staleApprovalIds.add(String(txn.id));
      removed += 1;
      return false;
    });
    const totalCount = typeof totalValue === "number" ? Math.max(0, totalValue - removed) : totalValue;
    return { rows: nextRows, totalCount, staleApprovalIds };
  }, [isApprovalLedgerEntryActive]);

  const reconcileApprovalLedgerAfterRows = useCallback((staleApprovalIds = new Set()) => {
    const ledger = approvalMutationLedgerRef.current;
    if (!ledger.size) return;
    let changed = false;
    for (const [id, entry] of ledger.entries()) {
      if (entry.status !== "confirmed") continue;
      if (staleApprovalIds.has(id)) continue;
      // A confirmed entry outside the bounded grace window must never override
      // an authoritative Needs Review row. Removing it also prevents the same
      // stale ledger entry from suppressing the row on later refetches.
      ledger.delete(id);
      changed = true;
    }
    if (changed) bumpApprovalLedgerVersion();
  }, [bumpApprovalLedgerVersion]);

  const overlayPendingApprovalCounts = useCallback((counts = {}) => {
    return {
      needs_review: Number(counts?.needs_review || 0),
      handled: Number(counts?.handled || 0),
      posted: Number(counts?.posted || 0),
      matched: Number(counts?.matched || 0),
      pending: Number(counts?.pending || 0),
      excluded: Number(counts?.excluded || 0),
    };
  }, []);

  const loadMappingStatus = useCallback(async () => {
    if (!businessId || usingDemo) return;
    setLoadingMappingStatus(true);
    try {
      const res = await getMappingStatus(businessId);
      setMappingStatus(res || null);
    } catch (e) {
      console.warn("[bookkeeping] mapping status fetch failed", e?.message || e);
    } finally {
      setLoadingMappingStatus(false);
    }
  }, [businessId, usingDemo]);

  const loadCreditCardPaymentAccounts = useCallback(async () => {
    const requestId = ccPaymentAccountsRequestRef.current + 1;
    ccPaymentAccountsRequestRef.current = requestId;
    if (!businessId || usingDemo) {
      setCcPaymentAccounts([]);
      setCcPaymentAccountsLoaded(usingDemo);
      setCcPaymentAccountsError("");
      return;
    }
    setLoadingCcPaymentAccounts(true);
    setCcPaymentAccountsError("");
    try {
      const res = await getAccountMappings(businessId);
      if (ccPaymentAccountsRequestRef.current !== requestId) return;
      const options = buildPaymentAccountDestinationOptions(res?.accounts || [], businessId);
      setCcPaymentAccounts(options);
      setCcPaymentAccountsLoaded(true);
    } catch (e) {
      if (ccPaymentAccountsRequestRef.current !== requestId) return;
      console.warn("[bookkeeping] credit card payment accounts load failed", e?.message || e);
      setCcPaymentAccountsError("Couldn’t load credit-card accounts");
      setCcPaymentAccountsLoaded(false);
    } finally {
      if (ccPaymentAccountsRequestRef.current === requestId) setLoadingCcPaymentAccounts(false);
    }
  }, [businessId, usingDemo]);

  const loadAutoPostStatus = useCallback(async () => {
    if (!businessId || usingDemo) return;
    const sequence = ++autoPostReadSequence.current;
    const isCurrent = () => autoPostReadScopeRef.current === autoPostReadScope && autoPostReadSequence.current === sequence;
    setLoadingAutoPost(true);
    setAutoPostReadError(null);
    try {
      const res = await getAutoPostStatus(businessId,{handledAdmissionVersion:2});
      if (isCurrent()) setAutoPostStatus(res || null);
    } catch (e) {
      if (!isCurrent()) return;
      console.warn("[bookkeeping] auto-post status fetch failed", e?.message || e);
      setAutoPostReadError({ scope: autoPostReadScope });
    } finally {
      if (isCurrent()) setLoadingAutoPost(false);
    }
  }, [businessId, usingDemo, autoPostReadScope]);

  const updateAutoPost = useCallback(async ({
    enabled,
    confirmBacklog = false,
    scopeMode = "new_activity_only",
    effectiveDate = null,
    previewAcknowledged = false,
    admissionPreview = null,
  }) => {
    if (connectionReadOnly || !businessId || usingDemo || savingAutoPost) return;
    setSavingAutoPost(true);
    try {
      let res;
      try {
        res = await updateAutoPostStatus(businessId, {
          enabled,
          confirmBacklog,
          scopeMode,
          effectiveDate,
          previewAcknowledged,
          previewFingerprint: null,
          handledAdmissionVersion: 2,
          admissionPreview,
        });
      } catch (err) {
        if (enabled && err?.requiresConfirmation) {
          setAutoPostStatus((prev) => ({
            ...(prev || {}),
            handled_backlog_count: Number(err.handledBacklogCount || prev?.handled_backlog_count || 0),
          }));
          setAutoPostConfirmOpen(true);
          return;
        } else {
          throw err;
        }
      }
      setAutoPostStatus(res || { auto_post_to_quickbooks: null, state: "retry" });
      if(res?.state==="terminal" && res?.error==="stale_or_changed_admission_preview") {
        setAutoPostAdmissionPreview(null);
        setAdmissionPreviewError("This preview changed or expired. Preview again before confirming.");
      } else setAutoPostConfirmOpen(false);
      setCountsRefreshKey((v) => v + 1);
      window.dispatchEvent(new CustomEvent("bizzy:plaid-account-state-updated", { detail:{businessId} }));
      await reloadCurrentBookkeepingView(reloadTransactionsRef,{showBackgroundRefresh:false,refreshProcessingStatus:false,refreshCounts:true});
    } catch (e) {
      console.warn("[bookkeeping] auto-post update failed", e?.message || e);
      window.dispatchEvent(new CustomEvent("bizzy:toast", {
        detail: {
          severity: "error",
          title: "Auto-post couldn't be updated",
          body:
            e?.code === "preview_changed" || e?.code === "preview_required"
              ? "Refresh the scope preview and save again."
              : e?.message || "Please try again.",
        },
      }));
    } finally {
      setSavingAutoPost(false);
    }
  }, [businessId, connectionReadOnly, savingAutoPost, usingDemo]);

  const handleToggleAutoPost = useCallback(async () => {
    if (connectionReadOnly || !businessId || usingDemo || savingAutoPost) return;
    const nextEnabled = autoPostStatus?.auto_post_to_quickbooks !== true;
    if (nextEnabled) {
      setAutoPostScopeDate("");setAutoPostAdmissionPreview(null);setAdmissionPreviewError("");
      setAutoPostConfirmOpen(true);
      return;
    }
    await updateAutoPost({ enabled: false, confirmBacklog: false });
  }, [
    autoPostStatus?.auto_post_to_quickbooks,
    businessId,
    connectionReadOnly,
    savingAutoPost,
    updateAutoPost,
    usingDemo,
  ]);

  const confirmEnableAutoPost = useCallback(async () => {
    await updateAutoPost({
      enabled: true,
      confirmBacklog: true,
      scopeMode: autoPostScopeDate ? "effective_date" : "new_activity_only",
      effectiveDate: autoPostScopeDate || null,
      previewAcknowledged: Boolean(autoPostAdmissionPreview),
      admissionPreview: autoPostAdmissionPreview ? {preview_hash:autoPostAdmissionPreview.preview_hash,preview_at:autoPostAdmissionPreview.preview_at,transaction_ids:null} : null,
    });
  }, [updateAutoPost,autoPostScopeDate,autoPostAdmissionPreview]);

  const previewAdmissionScope=async()=>{
    setLoadingAdmissionPreview(true);setAdmissionPreviewError("");
    try {
      const preview=await previewAutoPostAdmissionScope(businessId,{effectiveDate:autoPostScopeDate});
      if(!preview?.ok || preview.state!=="preview")throw new Error("Scheduling preview is unavailable. Please try again.");
      setAutoPostAdmissionPreview(preview);
    }catch(error){setAutoPostAdmissionPreview(null);setAdmissionPreviewError(error.message||"Scheduling preview is unavailable.");}
    finally{setLoadingAdmissionPreview(false);}
  };

  useEffect(() => {
    const modalOpen = autoPostConfirmOpen || Boolean(manualPostTxn) || Boolean(manualPostResult) || Boolean(incomingDepositUndoTxn);
    if (!modalOpen || typeof document === "undefined") return undefined;
    const html = document.documentElement;
    const body = document.body;
    const appShell = document.querySelector(".bizzy-app-shell");
    const previous = {
      htmlOverflow: html.style.overflow,
      bodyOverflow: body.style.overflow,
      appOverflow: appShell?.style?.overflow || "",
    };
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    if (appShell) appShell.style.overflow = "hidden";

    const onKeyDown = (event) => {
      if (event.key === "Escape" && !savingAutoPost) {
        setAutoPostConfirmOpen(false);
        setIncomingDepositUndoTxn(null);
        setManualPostTxn(null);
        setManualPostResult(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      html.style.overflow = previous.htmlOverflow;
      body.style.overflow = previous.bodyOverflow;
      if (appShell) appShell.style.overflow = previous.appOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [autoPostConfirmOpen, incomingDepositUndoTxn, manualPostTxn, manualPostResult, savingAutoPost]);

  const loadTabCounts = useCallback(async () => {
    if (usingDemo) return;
    const requestSeq = ++countsRequestSeqRef.current;
    if (!businessId || !accountFilter) {
      setTabCounts({ needs_review: null, handled: null, posted: null, matched: null, pending: null, excluded: null });
      return;
    }
    try {
      const counts = await fetchTransactionCounts(businessId, {
        account_id: accountFilter,
        range: dateFilter.range,
        range_start: dateFilter.rangeStart,
        range_end: dateFilter.rangeEnd,
      });
      if (countsRequestSeqRef.current !== requestSeq || booksProgressScopeRef.current.businessId !== businessId || booksProgressScopeRef.current.accountFilter !== accountFilter) return false;
      setTabCounts(overlayPendingApprovalCounts(counts));
      return true;
    } catch (e) {
      if (countsRequestSeqRef.current !== requestSeq || booksProgressScopeRef.current.businessId !== businessId || booksProgressScopeRef.current.accountFilter !== accountFilter) return false;
      console.warn("[bookkeeping] transaction counts fetch failed", e?.message || e);
      if (unsafeModuleError(e)) setTabCounts({ needs_review: null, handled: null, posted: null, matched: null, pending: null, excluded: null });
      return false;
    }
  }, [accountFilter, businessId, dateFilter, usingDemo, overlayPendingApprovalCounts]);

  useEffect(() => {
    loadTabCounts();
  }, [loadTabCounts, countsRefreshKey]);

  const loadClarifications = useCallback(async () => {
    if (!businessId || usingDemo) return;
    try {
      const res = await getClarificationRequests(businessId, { limit: 200 });
      const rows = Array.isArray(res?.rows) ? res.rows : Array.isArray(res) ? res : [];
      setClarRequests(rows);
    } catch {
      setClarRequests([]);
    }
  }, [businessId, usingDemo]);

  useEffect(() => {
    if (usingDemo) setAccountFilter((current) => current || getAcctKey(DEMO_ACCOUNT_LIST[0]));
  }, [usingDemo]);

  useEffect(() => {
    loadClarifications();
  }, [loadClarifications]);

  const runProgress = useProcessingRunProgress(businessId, accountFilter, !usingDemo);

  const accountCards = useMemo(() => {
    let cards;
    if (!usingDemo) {
      cards = accounts.map((a) => {
        const key = getAcctKey(a);
        return { ...a, toReview: Number(a.toReview || 0), _key: key };
      });
    } else {
      const counts = transactions.reduce((acc, txn) => {
        const key = getTxnAccountKey(txn);
        if (matchesBooksTab(txn, "needs_review")) {
          acc[key] = (acc[key] || 0) + 1;
        }
        return acc;
      }, {});
      cards = accounts.map((a) => {
        const key = getAcctKey(a);
        return { ...a, toReview: counts[key] || a.toReview || 0, _key: key };
      });
    }
    return sortPlaidAccountsByConnectionState(orderAccountCards(cards, accountCardOrder));
  }, [accountCardOrder, accounts, transactions, usingDemo]);

  const finishAccountCardDrag = useCallback(() => {
    ignoreAccountClickUntilRef.current = Date.now() + 250;
    setDraggedAccountKey(null);
    setDragTargetAccountKey(null);
  }, []);

  const dropAccountCard = useCallback((targetKey) => {
    if (!draggedAccountKey || !targetKey) return;
    const nextOrder = moveAccountCard(accountCards, draggedAccountKey, targetKey);
    setAccountCardOrder(nextOrder);
    try {
      localStorage.setItem(accountOrderKey, JSON.stringify(nextOrder));
    } catch {
      // Reordering remains available for this session when browser storage is unavailable.
    }
    finishAccountCardDrag();
  }, [accountCards, accountOrderKey, draggedAccountKey, finishAccountCardDrag]);
  const selectedAccount = useMemo(
    () => accountCards.find((account) => String(getAcctKey(account)) === String(accountFilter)) || null,
    [accountCards, accountFilter]
  );
  const selectedTransactions = useMemo(
    () => transactions.filter((t) => selectedIds.has(t.id)),
    [transactions, selectedIds]
  );
  const selectedVendorLabel = useMemo(() => {
    if (!selectedTransactions.length) return "No transactions selected";
    const vendorNames = selectedTransactions
      .map((txn) => txn.vendor || txn.payee || txn.merchantName || txn.counterpartyName || null)
      .filter(Boolean);
    const uniqueNames = [...new Set(vendorNames.map((name) => String(name).trim()).filter(Boolean))];
    if (selectedTransactions.length === 1) return uniqueNames[0] || "No vendor assigned";
    if (uniqueNames.length === 1) return uniqueNames[0];
    return `${uniqueNames.length || selectedTransactions.length} vendors selected`;
  }, [selectedTransactions]);
  const selectedAccountId = useMemo(() => {
    const accountIds = selectedTransactions
      .map((txn) => txn.glAccountId || txn.final_qbo_account_id || txn.suggestedAccountId || null)
      .filter(Boolean);
    const uniqueIds = [...new Set(accountIds.map((id) => String(id)))];
    return uniqueIds.length === 1 ? uniqueIds[0] : "";
  }, [selectedTransactions]);
  const selectedSignature = useMemo(() => Array.from(selectedIds).sort().join("|"), [selectedIds]);

  useEffect(() => {
    setBulkAccountId(selectedSignature ? selectedAccountId : "");
  }, [selectedAccountId, selectedSignature]);

  const groupedChartAccounts = useMemo(() => {
    const byType = { income: [], expense: [], equity: [], other: [] };
    chartAccounts.forEach((a) => {
      if (byType[a.type]) byType[a.type].push(a);
      else byType.other.push(a);
    });
    return [...byType.income, ...byType.expense, ...byType.equity, ...byType.other];
  }, [chartAccounts]);

  const injectChartAccount = useCallback((account) => {
    if (!account?.id) return;
    const nextAccount = {
      id: String(account.id),
      name: account.fullyQualifiedName || account.name || "Unnamed account",
      shortName: account.shortName || account.name || "Unnamed account",
      fullyQualifiedName: account.fullyQualifiedName || account.name || "Unnamed account",
      type: account.type || account.accountType || account.account_type || "other",
      subType: account.subType || account.accountSubType || account.account_subtype || null,
      active: account.active !== false,
      subAccount: account.subAccount === true,
      parentRef: account.parentRef || null,
      depth: Number(account.depth || 0),
      postable: account.postable !== false,
      searchText: account.searchText || "",
    };
    setChartAccounts((current) => {
      const next = [...(current || []).filter((item) => String(item.id) !== String(nextAccount.id)), nextAccount];
      return next.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
    });
  }, [setChartAccounts]);

  function Select({ value, onChange, options, className = "" }) {
    const [open, setOpen] = useState(false);
    const ref = useRef(null);

    useEffect(() => {
      function onClick(e) {
        if (!ref.current) return;
        if (!ref.current.contains(e.target)) setOpen(false);
      }
      document.addEventListener("mousedown", onClick);
      return () => document.removeEventListener("mousedown", onClick);
    }, []);

    const current = options.find((o) => String(o.value) === String(value));

    return (
      <div className={`relative ${className}`} ref={ref}>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-medium text-slate-100 transition-colors"
          style={{
            background: PANEL_BG,
            borderColor: open ? "rgba(16,185,129,0.55)" : PANEL_BORDER,
            boxShadow: "0 10px 26px rgba(0,0,0,0.35)",
          }}
        >
          <span>{current?.label || current?.value || value}</span>
          <span className="text-slate-300 text-sm">▾</span>
        </button>
        {open && (
          <div
            className="absolute left-0 z-20 mt-1 w-full min-w-[170px] overflow-hidden rounded-2xl border text-sm shadow-[0_18px_40px_rgba(0,0,0,0.45)]"
            style={{ background: PANEL_BG, borderColor: PANEL_BORDER }}
          >
            {options.map((opt) => {
              const active = String(opt.value) === String(value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`flex w-full items-center justify-between px-3.5 py-2 text-left transition ${
                    active ? "text-emerald-300 bg-white/5" : "text-slate-100 hover:bg-white/5"
                  }`}
                >
                  <span>{opt.label}</span>
                  {active ? <span className="text-emerald-300">✓</span> : null}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  const filteredTransactions = useMemo(() => {
    if (!usingDemo && transactionDataKey !== transactionViewKey) return [];
    // Live pages have already been classified, filtered, and paginated by the
    // bounded server RPC. Reapplying lifecycle membership here can only make a
    // page shorter than its authoritative total (and was the Handled regression
    // when failed rows were omitted by this client's narrower status list).
    if (!usingDemo) return transactions;

    const now = new Date();
    const accountFilterNormalized = accountFilter === "all" ? null : accountFilter;

    const base = transactions.filter((txn) => {
      const matchesTab = matchesBooksTab(txn, activeTab);
      const txnAcct = getTxnAccountKey(txn);
      const matchesAccount = !accountFilterNormalized || txnAcct === accountFilterNormalized;
      const matchesRange = isWithinBookkeepingDateRange(txn.date, dateRange, { now });
      return matchesTab && matchesAccount && matchesRange;
    });

    return base;
  }, [accountFilter, activeTab, dateRange, transactions, usingDemo, transactionDataKey, transactionViewKey]);

  const displayedTabCounts = useMemo(() => {
    if (!usingDemo) return tabCounts;
    const now = new Date();
    const accountFilterNormalized = accountFilter === "all" ? null : accountFilter;
    return transactions.reduce(
      (acc, txn) => {
        const txnAcct = getTxnAccountKey(txn);
        if (accountFilterNormalized && txnAcct !== accountFilterNormalized) return acc;
        if (!isWithinBookkeepingDateRange(txn.date, dateRange, { now })) return acc;
        if (matchesBooksTab(txn, "needs_review")) acc.needs_review += 1;
        if (matchesBooksTab(txn, "handled")) acc.handled += 1;
        if (matchesBooksTab(txn, "posted")) acc.posted += 1;
        if (matchesBooksTab(txn, "matched")) acc.matched += 1;
        return acc;
      },
      { needs_review: 0, handled: 0, posted: 0, matched: 0, pending: 0, excluded: 0 }
    );
  }, [accountFilter, dateRange, tabCounts, transactions, usingDemo]);

  const applyOptimisticCountTransition = useCallback(
    (beforeTxn, afterTxn) => {
      if (usingDemo || !beforeTxn || !afterTxn) return;
      // Account cards always count all dates, independently of the selected
      // feed's account and month filters.
      setAccounts((prev) => prev.map((account) => {
        const key = getAcctKey(account);
        const beforeMatches = getTxnAccountKey(beforeTxn) === key && matchesBooksTab(beforeTxn, "needs_review");
        const afterMatches = getTxnAccountKey(afterTxn) === key && matchesBooksTab(afterTxn, "needs_review");
        const delta = Number(afterMatches) - Number(beforeMatches);
        return delta ? { ...account, toReview: adjustCount(account.toReview, delta) } : account;
      }));
      const now = new Date();
      const accountFilterNormalized = accountFilter === "all" ? null : accountFilter;
      const isInCurrentCountScope = (txn) => {
        const txnAcct = getTxnAccountKey(txn);
        const matchesAccount = !accountFilterNormalized || txnAcct === accountFilterNormalized;
        const matchesRange = isWithinBookkeepingDateRange(txn.date, dateRange, { now });
        return matchesAccount && matchesRange;
      };

      setTabCounts((prev) => {
        if (!prev) return prev;
        const next = { ...prev };
        TABS.forEach(({ key }) => {
          const beforeMatches = isInCurrentCountScope(beforeTxn) && matchesBooksTab(beforeTxn, key);
          const afterMatches = isInCurrentCountScope(afterTxn) && matchesBooksTab(afterTxn, key);
          next[key] = adjustCount(next[key], Number(afterMatches) - Number(beforeMatches));
        });
        return next;
      });
    },
    [accountFilter, dateRange, usingDemo]
  );

  const start = (page - 1) * rowsPerPage;
  const tableTransactions = usingDemo ? filteredTransactions.slice(start, start + rowsPerPage) : filteredTransactions;
  const categorizedTransactions = useMemo(
    () => transactions.filter((t) => ["approved", "auto_approved", "posted"].includes(t.status)),
    [transactions]
  );
  const feedRows = showCategorized
    ? usingDemo
      ? categorizedTransactions.slice(start, start + rowsPerPage)
      : categorizedTransactions
    : tableTransactions;
  const bulkAction = bulkActionForFeed(activeTab);
  const selectableRows = feedRows.filter((t) => !pendingApprovalIds.has(String(t?.id || "")) && isBulkActionEligible(t, activeTab) && !hasIncomingDepositMatchWorkflow(t));
  const selectableIds = selectableRows.map((t) => t.id);
  const selectableIdsSignature = selectableIds.join("|");
  const selectableIdSet = useMemo(() => new Set(selectableIdsSignature ? selectableIdsSignature.split("|") : []), [selectableIdsSignature]);
  const allVisibleSelected = selectableRows.length > 0 && selectableRows.every((txn) => selectedIds.has(txn.id));
  const pageCount = Math.max(
    1,
    Math.ceil(
      (usingDemo
        ? showCategorized
          ? categorizedTransactions.length
          : filteredTransactions.length
        : typeof totalCount === "number"
        ? totalCount
        : filteredTransactions.length) / rowsPerPage
    )
  );
  const isHandledTab = activeTab === "handled";
  const isMatchedTab = activeTab === "matched";
  const isExcludedTab = activeTab === "excluded";
  const isPreparingCategories = Boolean(categorizationStatus);
  const isEmpty = !loadingTxns && !isPreparingCategories && feedRows.length === 0;
  const moduleState = resolveModuleDataState({
    hasData: usingDemo || (transactionDataKey === transactionViewKey && typeof totalCount === 'number'),
    fetching: backgroundRefreshingTxns || loadingTxns,
    error: transactionLoadError,
    scopeMatches: transactionDataKey === transactionViewKey,
  });
  const showLoadingState = !plaidNeverConnected && ['initial_loading', 'scope_changing'].includes(moduleState);
  const categorizationMessage = useMemo(() => {
    if (!categorizationStatus) return null;
    if (categorizationStatus.phase === "enriching") {
      return "Updating payee details for current transactions.";
    }
    if (categorizationStatus.phase === "suggesting") {
      if (categorizationStatus.initial) {
        return `Preparing category suggestions for ${categorizationStatus.count} imported transactions. You can keep working while this finishes.`;
      }
      return "Checking for new category suggestions in the background.";
    }
    return null;
  }, [categorizationStatus]);
  const manualPostSummary = manualPostTxn ? getManualPostSummary(manualPostTxn) : null;
  const bulkPostSummary = bulkPostDialog?.type === "confirm"
    ? summarizeBulkPost(bulkPostDialog.transactions, new Map(chartAccounts.map((account) => [String(account.id), account.name])))
    : null;
  const bulkPostResults = bulkPostDialog?.type === "results" ? bulkPostDialog.results || [] : [];
  const pendingCount = useMemo(() => {
    return transactions.filter(
      (t) => t.status === "needs_review" || t.status === "uncategorized" || !t.status
    ).length;
  }, [transactions]);
  const hasAnyPending = useMemo(() => {
    const total = typeof totalCount === "number" ? totalCount : null;
    const effectivePending = pendingCount || filteredTransactions.length;
    return total !== null ? total > 0 : effectivePending > 0;
  }, [totalCount, pendingCount, filteredTransactions.length]);

  const toggleRow = (id) => {
    if (!canBookkeepingWrite || !selectableIdSet.has(id)) return;
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
  };

  const toggleSelectAll = () => {
    if (!canBookkeepingWrite) return;
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(selectableIds));
    }
  };

  const applyApprovedTransactionsToVisiblePage = (entries, account, approvalViewKey) => {
    if (transactionViewKeyRef.current !== approvalViewKey) return false;
    const removedIds = new Set();
    const retainedRows = new Map();
    for (const { txn, serverRow } of entries) {
      const afterTxn = buildLocallyPatchedBookkeepingRow(txn, {
        targetAccount: account, categorization: serverRow || {}, status: serverRow?.status || "approved",
      });
      applyOptimisticCountTransition(txn, afterTxn);
      if (matchesBooksTab(afterTxn, "needs_review")) {
        retainedRows.set(String(txn.id), afterTxn);
        removeApprovalLedgerEntry(txn.id);
      } else removedIds.add(String(txn.id));
    }
    countsRequestSeqRef.current += 1;
    const current = visibleTransactionPageRef.current;
    const rows = current.rows.filter((row) => !removedIds.has(String(row.id)))
      .map((row) => retainedRows.get(String(row.id)) || row);
    const removed = current.rows.length - rows.length;
    const nextTotal = typeof current.totalCount === "number" ? Math.max(0, current.totalCount - removed) : rows.length;
    const nextPage = Math.min(page, Math.max(1, Math.ceil(nextTotal / rowsPerPage)));
    const nextViewKey = [businessId || "", accountFilter || "", activeTab || "", dateRange || "", nextPage, rowsPerPage].join("|");
    // A second approval/refetch can start before React commits these updates.
    visibleTransactionPageRef.current = { viewKey: nextViewKey, rows, totalCount: nextTotal };
    setTransactions(rows);
    setTotalCount(nextTotal);
    setTransactionDataKey(nextViewKey);
    if (nextPage !== page) setPage(nextPage);
    return nextPage !== page;
  };

  const revalidateAfterApproval = (pageChanged) => {
    if (!mountedRef.current) return;
    // A refresh failure cannot undo a committed approval or re-enable it.
    void Promise.allSettled([
      reloadAccounts(),
      // A page change triggers the scoped fetch effect after the new render.
      ...(!pageChanged ? [reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: true, refreshCounts: true })] : []),
      loadMappingStatus(),
    ]);
    runProgress.refresh();
  };

  const handleApprove = async (id, newAccountId = null) => {
    if (!canBookkeepingWrite || !coaReady) return;
    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                status: "approved",
                glAccountId: newAccountId ?? t.glAccountId,
                glAccountName:
                  chartAccounts.find((a) => a.id === (newAccountId ?? t.glAccountId))?.name ||
                  t.glAccountName,
              }
            : t
        )
      );
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      return;
    }
    const txn = transactions.find((t) => t.id === id);
    if (!txn || !businessId) return;
    if (approvalMutationLedgerRef.current.has(String(id))) return;
    if (txn.status === "posted") {
      showPostedToast();
      return;
    }
    const glAccountId = newAccountId || txn.glAccountId || txn.suggestedAccountId || null;
    const glAccount = chartAccounts.find((a) => String(a.id) === String(glAccountId)) || null;
    if (!glAccount) return;
    const glAccountName =
      glAccount?.name || glAccountId || null;
    const approvalViewKey = transactionViewKey;
    const expenseRefund = isExpenseRefundSelection(txn, glAccount);
    setApprovalLedgerEntry(id, {
      status: "pending",
      originalTxn: txn,
      startedAt: Date.now(),
      businessId,
      accountFilter,
      dateRange,
    });
    let approvalResult;
    try {
      approvalResult = await approveTransactions(businessId, [
        { txnId: id, resolution: "categorize_new", newAccountId: glAccountId, newAccountName: glAccountName, newAccountType: glAccount?.type || null,
          ...(expenseRefund ? { expense_refund_confirmed: true, only_this_transaction: true, learn_reusable_rule: false } : {}) },
      ]);
    } catch (e) {
      console.warn("[bookkeeping] approve failed", e?.message || e);
      removeApprovalLedgerEntry(id);
      window.dispatchEvent(new CustomEvent("bizzy:toast", {
        detail: { severity: "error", title: "Approval failed",
          body: e?.body?.message || e?.message || "The transaction remains in Needs Review. Please try again." },
      }));
      return;
    }
    const serverRow = Array.isArray(approvalResult?.rows)
      ? approvalResult.rows.find((row) => String(row.transaction_id || row.id || "") === String(id))
      : null;
    const ruleFailure = (approvalResult?.vendor_rule_results || []).find((result) => result?.ok === false);
    if (ruleFailure) {
      window.dispatchEvent(new CustomEvent("bizzy:toast", {
        detail: {
          severity: "warning",
          title: "Approved; merchant learning will retry",
          body: ruleFailure.queued
            ? "This transaction is approved. Bizzi queued the reusable merchant rule for retry."
            : "This transaction is approved, but the reusable merchant rule could not be saved. Try confirming the rule again later.",
        },
      }));
    }
    setApprovalLedgerEntry(id, {
      status: "confirmed",
      serverRow,
      confirmedAt: Date.now(),
    });
    const pageChanged = applyApprovedTransactionsToVisiblePage([{ txn, serverRow }], glAccount, approvalViewKey);
    revalidateAfterApproval(pageChanged);
  };

  const handleUndo = async (id) => {
    if (!canBookkeepingWrite) return;
    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((t) => {
          if (t.id !== id) return t;
          const suggestedId = t.suggestedAccountId || guessAccountId(t);
          const suggestedName = chartAccounts.find((a) => a.id === suggestedId)?.name || suggestedId;
          return {
            ...t,
            status: "needs_review",
            glAccountId: suggestedId,
            glAccountName: suggestedName,
            accountId: suggestedId,
          };
        })
      );
      return;
    }
    if (!businessId) return;
    const txn = transactions.find((t) => t.id === id);
    if (!txn) return;
    const undoKey = String(id);
    if (undoingTransactionIds.has(undoKey)) return;
    if (txn.status === "posted") {
      showPostedToast();
      return;
    }
    const needsReviewTxn = splitUndoReviewState(txn);
    const pairId = txn.cc_payment_pair_id || txn.meta?.cc_payment_pair_id || null;
    const pairedTxnIds = pairId
      ? transactions
          .filter((t) => String(t.cc_payment_pair_id || t.meta?.cc_payment_pair_id || "") === String(pairId))
          .map((t) => String(t.id))
      : [undoKey];
    const optimisticTxnIds = new Set(pairedTxnIds.length ? pairedTxnIds : [undoKey]);
    optimisticTxnIds.forEach((txnId) => undoSuppressedIdsRef.current.add(txnId));
    setUndoingTransactionIds((prev) => {
      const next = new Set(prev);
      optimisticTxnIds.forEach((txnId) => next.add(txnId));
      return next;
    });
    applyOptimisticCountTransition(txn, needsReviewTxn);
    setTransactions((prev) =>
      prev
        .map((t) => (t.id === id ? needsReviewTxn : t))
        .filter((t) => !optimisticTxnIds.has(String(t.id)) || activeTab === "needs_review")
    );
    try {
      const undoResult = await undoTransaction(businessId, id);
      const affectedIds = new Set(
        (undoResult?.transaction_ids || undoResult?.transactionIds || [])
          .map((txnId) => String(txnId))
          .filter(Boolean)
      );
      optimisticTxnIds.forEach((txnId) => affectedIds.add(txnId));
      affectedIds.forEach((txnId) => undoSuppressedIdsRef.current.add(txnId));
      setTransactions((prev) => prev.filter((t) => !affectedIds.has(String(t.id)) || activeTab === "needs_review"));
      await reloadAccounts();
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: true, refreshProcessingStatus: false });
      await loadMappingStatus();
    } catch (e) {
      console.warn("[bookkeeping] undo failed", e?.message || e);
      optimisticTxnIds.forEach((txnId) => undoSuppressedIdsRef.current.delete(txnId));
      applyOptimisticCountTransition(needsReviewTxn, txn);
      setTransactions((prev) =>
        prev.map((t) => (t.id === id ? txn : t))
      );
    } finally {
      setUndoingTransactionIds((prev) => {
        const next = new Set(prev);
        optimisticTxnIds.forEach((txnId) => next.delete(txnId));
        return next;
      });
    }
  };

  const handleExclude = async (id, { expectedFeed = null } = {}) => {
    if (!businessId || !canBookkeepingWrite) return;
    const exclusionKey = String(id || "");
    if (!exclusionKey || exclusionInFlightRef.current.has(exclusionKey)) return false;
    const txn = transactions.find((row) => String(row.id) === String(id));
    if (!txn) return false;
    const sourceIndex = transactions.findIndex((row) => String(row.id) === exclusionKey);
    const previousTotal = totalCount;
    const previousCounts = tabCounts;
    exclusionInFlightRef.current.add(exclusionKey);
    excludedTransactionIdsRef.current.add(exclusionKey);
    setExcludingTransactionIds((current) => new Set(current).add(exclusionKey));
    setTransactions((rows) => rows.filter((row) => String(row.id) !== exclusionKey));
    setTotalCount((value) => typeof value === "number" ? Math.max(0, value - 1) : value);
    setTabCounts((counts) => counts ? {
      ...counts,
      [activeTab]: Math.max(0, Number(counts[activeTab] || 0) - 1),
      excluded: Number(counts.excluded || 0) + 1,
    } : counts);
    const rollbackCaches = updateAccountScopedExclusionCaches({
      businessId,
      accountId: accountFilter,
      sourceTab: activeTab,
      transaction: txn,
    });
    try {
      const result = await excludeTransaction(businessId, id, expectedFeed === "handled" ? "operator_confirmed_already_posted" : null, accountFilter, { expectedFeed });
      updateAccountScopedExclusionCaches({ businessId, accountId: accountFilter, sourceTab: activeTab, transaction: txn, serverResult: result });
      window.dispatchEvent(new CustomEvent("bizzy:toast", { detail: {
        severity: "success",
        title: "Transaction excluded",
        action: { label: "Undo", onClick: () => handleRestoreExcluded(id) },
      } }));
      void Promise.allSettled([
        reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: true, refreshProcessingStatus: false }),
        loadTabCounts(),
      ]);
      return true;
    } catch (err) {
      excludedTransactionIdsRef.current.delete(exclusionKey);
      rollbackCaches();
      setTransactions((rows) => {
        if (rows.some((row) => String(row.id) === exclusionKey)) return rows;
        const next = [...rows];
        next.splice(Math.min(Math.max(sourceIndex, 0), next.length), 0, txn);
        return next;
      });
      setTotalCount(previousTotal);
      setTabCounts(previousCounts);
      const code = err?.body?.error?.code || err?.body?.code || err?.body?.error || err?.code || "TRANSACTION_EXCLUSION_FAILED";
      const correlationId = err?.body?.error?.correlationId || err?.body?.correlationId || err?.requestId || null;
      console.warn("[bookkeeping][exclude] failed", { code, correlation_id: correlationId, transaction_id: exclusionKey });
      window.dispatchEvent(new CustomEvent("bizzy:toast", { detail: { severity: "error", title: "Could not exclude transaction", body: code === "POSTING_IN_PROGRESS" || code === "posting_in_progress" ? "Posting is currently in progress. Wait for it to finish before excluding this transaction." : "Refresh and try again." } }));
      return false;
    } finally {
      exclusionInFlightRef.current.delete(exclusionKey);
      setExcludingTransactionIds((current) => {
        const next = new Set(current);
        next.delete(exclusionKey);
        return next;
      });
    }
  };

  const handleRestoreExcluded = async (id) => {
    if (!businessId || !canBookkeepingWrite) return;
    try {
      await restoreExcludedTransaction(businessId, id);
      excludedTransactionIdsRef.current.delete(String(id));
      setTransactions((rows) => rows.filter((row) => String(row.id) !== String(id)));
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: true, refreshProcessingStatus: false });
      await loadTabCounts();
    } catch {
      window.dispatchEvent(new CustomEvent("bizzy:toast", { detail: { severity: "error", title: "Could not restore transaction", body: "Refresh and try again." } }));
    }
  };

  const handleRejectCreditCardPayment = async (id) => {
    if (!canBookkeepingWrite) return;
    const discoveryKey = String(id || "");
    ccDiscoveryAbortRef.current.get(discoveryKey)?.abort?.();
    ccDiscoveryAbortRef.current.delete(discoveryKey);
    ccDiscoverySeqRef.current.set(discoveryKey, (ccDiscoverySeqRef.current.get(discoveryKey) || 0) + 1);
    setCcPaymentActionState((prev) => {
      const next = { ...prev };
      delete next[discoveryKey];
      return next;
    });
    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                taxonomy_type: null,
                cc_payment_pair_id: null,
                cc_payment_pair_status: null,
                cc_payment_rejected: true,
                glAccountId: null,
                glAccountName: null,
                suggestedAccountId: null,
                suggestedAccountName: null,
                meta: {
                  ...(t.meta || {}),
                  cc_payment_rejected: true,
                  taxonomy_override: "not_cc_payment",
                },
              }
            : t
        )
      );
      return;
    }
    if (!businessId) return;
    try {
      await rejectCreditCardPayment(businessId, id);
      accountOverrides.current?.delete?.(id);
      await reloadAccounts();
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
      await loadMappingStatus();
    } catch (e) {
      console.warn("[bookkeeping] cc payment reject failed", e?.message || e);
      setCcPaymentActionState((prev) => ({
        ...prev,
        [id]: { loading: false, error: e?.message || "Could not switch this row back to regular account review." },
      }));
      throw e;
    }
  };

  const handleMarkCreditCardPayment = async (id) => {
    if (!canBookkeepingWrite) return;
    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                status: t.status || "needs_review",
                taxonomy_type: "cc_payment",
                cc_payment_pair_id: null,
                cc_payment_pair_status: null,
                cc_payment_rejected: false,
                glAccountId: null,
                glAccountName: null,
                suggestedAccountId: null,
                suggestedAccountName: null,
                meta: {
                  ...(t.meta || {}),
                  taxonomy_type: "cc_payment",
                  taxonomy_override: "cc_payment",
                  cc_payment_rejected: false,
                },
              }
            : t
        )
      );
      return;
    }
    if (!businessId) return;
    try {
      await markCreditCardPayment(businessId, id);
      accountOverrides.current?.delete?.(id);
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
      setCountsRefreshKey((value) => value + 1);
      await loadMappingStatus();
    } catch (e) {
      console.warn("[bookkeeping] cc payment mark failed", e?.message || e);
      window.alert(e?.message || "Could not mark this as a credit card payment.");
    }
  };

  const isCreditCardPaymentWorkflowTxn = useCallback((txn = {}) => {
    const meta = txn.meta || {};
    const explicitResolution = String(meta.user_selected_resolution || txn.resolution || "").toLowerCase();
    const hasDurablePair = Boolean(txn.cc_payment_pair_id || meta.cc_payment_pair_id);
    if (explicitResolution && explicitResolution !== "match_credit_card_payment" && !hasDurablePair && !hasStrongCreditCardPaymentMemo(txn)) return false;
    return (
      explicitResolution === "match_credit_card_payment" ||
      isCreditCardPaymentWorkflow(txn) ||
      String(txn.taxonomy_type || meta.taxonomy_type || "").toLowerCase() === "cc_payment" ||
      hasDurablePair ||
      String(txn.cc_payment_pair_status || meta.cc_payment_pair_status || "").length > 0 ||
      String(txn.post_error || meta.post_block_reason || "").startsWith("cc_payment_")
    );
  }, []);

  const clearCreditCardPaymentDiscovery = useCallback((txnId) => {
    const key = String(txnId || "");
    const controller = ccDiscoveryAbortRef.current.get(key);
    controller?.abort?.();
    ccDiscoveryAbortRef.current.delete(key);
    ccDiscoverySeqRef.current.set(key, (ccDiscoverySeqRef.current.get(key) || 0) + 1);
    setCcPaymentActionState((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const startCreditCardPaymentDiscovery = useCallback(async (txnId, targetQboAccountId) => {
    if (!canBookkeepingWrite || usingDemo || !businessId || !txnId || !targetQboAccountId) {
      clearCreditCardPaymentDiscovery(txnId);
      return;
    }
    const key = String(txnId);
    const nextSeq = (ccDiscoverySeqRef.current.get(key) || 0) + 1;
    ccDiscoverySeqRef.current.set(key, nextSeq);
    ccDiscoveryAbortRef.current.get(key)?.abort?.();
    const controller = new AbortController();
    ccDiscoveryAbortRef.current.set(key, controller);
    const startedAt = Date.now();
    setCcPaymentActionState((prev) => ({
      ...prev,
      [key]: {
        ...(prev[key] || {}),
        selectedAccountId: targetQboAccountId,
        discovering: true,
        matching: false,
        error: "",
        candidate: null,
        candidates: [],
        targetTransactionId: null,
        frontend_selection_started_at: startedAt,
      },
    }));
    try {
      const result = await discoverCreditCardPaymentMatch(businessId, txnId, targetQboAccountId, {
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted || ccDiscoverySeqRef.current.get(key) !== nextSeq) return;
      const candidate = result?.candidate || (Array.isArray(result?.candidates) && result.candidates.length === 1 ? result.candidates[0] : null);
      setCcPaymentActionState((prev) => {
        const current = prev[key] || {};
        if (String(current.selectedAccountId || "") !== String(targetQboAccountId || "")) return prev;
        return {
          ...prev,
          [key]: {
            ...current,
            discovering: false,
            matching: false,
            candidate,
            candidates: result?.candidates || (candidate ? [candidate] : []),
            targetTransactionId: result?.target_transaction_id || candidate?.transaction_id || null,
            error: result?.candidate_found === false ? (result?.message || "No matching opposite-side payment was found yet.") : "",
            timings_ms: {
              ...(result?.timings_ms || {}),
              frontend_state_update_ms: Date.now() - startedAt,
            },
          },
        };
      });
    } catch (e) {
      if (!mountedRef.current || controller.signal.aborted || ccDiscoverySeqRef.current.get(key) !== nextSeq) return;
      setCcPaymentActionState((prev) => ({
        ...prev,
        [key]: {
          ...(prev[key] || {}),
          discovering: false,
          matching: false,
          error: e?.body?.message || e?.message || "Could not find a matching payment yet.",
        },
      }));
    } finally {
      if (ccDiscoverySeqRef.current.get(key) === nextSeq) {
        ccDiscoveryAbortRef.current.delete(key);
      }
    }
  }, [businessId, canBookkeepingWrite, clearCreditCardPaymentDiscovery, usingDemo]);

  const buildMatchedCreditCardPaymentTxn = useCallback((txn = {}, pair = {}) => {
    const txnId = String(txn.id || "");
    const isCheckingSide = String(pair.checking_transaction_id || "") === txnId;
    const counterpartId = isCheckingSide ? pair.credit_card_transaction_id : pair.checking_transaction_id;
    const targetAccountId = isCheckingSide ? pair.credit_card_qbo_account_id : pair.checking_qbo_account_id;
    const targetAccountName = isCheckingSide ? pair.credit_card_qbo_account_name : pair.checking_qbo_account_name;
    const counterpartAmount = isCheckingSide ? Math.abs(Number(pair.amount || 0)) : -Math.abs(Number(pair.amount || 0));
    const counterpartDate = isCheckingSide ? pair.matched_date || pair.payment_date || null : pair.payment_date || pair.matched_date || null;
    const meta = {
      ...(txn.meta || {}),
      taxonomy_type: "cc_payment",
      cc_payment_pair_id: pair.id || null,
      cc_payment_pair_role: isCheckingSide ? "checking" : "credit_card",
      cc_payment_pair_txn_id: counterpartId || null,
      cc_payment_pair_status: pair.status || "confirmed",
      cc_payment_transfer_target_qbo_account_id: targetAccountId || null,
      cc_payment_transfer_target_qbo_account_name: targetAccountName || null,
      cc_payment_pair_counterpart_amount: counterpartAmount,
      cc_payment_pair_counterpart_date: counterpartDate,
      cc_payment_pair_confirmed_at: pair.updated_at || new Date().toISOString(),
      cc_payment_pair_confirmed_by: "user",
      cc_payment_pair_confirmation_source: "books_review",
      match_type: "credit_card_payment_pair",
      safe_to_auto_handle: false,
      safe_to_auto_post: false,
    };
    return {
      ...txn,
      status: "matched",
      taxonomy_type: "cc_payment",
      cc_payment_pair_id: pair.id || null,
      cc_payment_pair_role: meta.cc_payment_pair_role,
      cc_payment_pair_txn_id: counterpartId || null,
      cc_payment_pair_status: pair.status || "confirmed",
      glAccountId: null,
      glAccountName: null,
      suggestedAccountId: null,
      suggestedAccountName: null,
      final_qbo_account_id: null,
      final_qbo_account_name: null,
      cc_payment_match_error: null,
      post_error: null,
      post_after: null,
      match_type: "credit_card_payment_pair",
      meta,
    };
  }, []);

  const handleConfirmCreditCardPaymentMatch = async (id, targetQboAccountId, targetTransactionIdArg = null) => {
    const clickStartedAt = performance.now();
    if (!canBookkeepingWrite || !businessId || !id || !targetQboAccountId) return;
    const key = String(id);
    if (ccConfirmInFlightRef.current.has(key)) return;
    const ccAction = ccPaymentActionState[key] || {};
    const targetTransactionId = targetTransactionIdArg || ccAction.targetTransactionId || ccAction.candidate?.transaction_id || null;
    const initiatingTxn = transactions.find((txn) => String(txn.id) === key) || null;
    const correlationId = globalThis.crypto?.randomUUID?.() || `cc-match-${Date.now()}`;
    const idempotencyKey = `cc-match:${businessId}:${key}:${targetTransactionId || "selected"}:${ccAction.candidate?.row_version || "current"}`;
    ccConfirmInFlightRef.current.add(key);
    setCcPaymentActionState((prev) => ({
      ...prev,
      [key]: {
        ...(prev[key] || {}),
        selectedAccountId: targetQboAccountId,
        matching: true,
        error: "",
      },
    }));
    // Keep the row visible until the server confirms that the pair was
    // atomically persisted. The action state supplies the inline loading UI.
    try {
      const requestDispatchMs = performance.now() - clickStartedAt;
      const result = await confirmCreditCardPaymentMatch(businessId, id, targetQboAccountId, targetTransactionId, {
        expectedCandidateVersion: ccAction.candidate?.row_version || null,
        idempotencyKey,
        correlationId,
      });
      const responseReceivedAt = performance.now();
      const pair = result?.pair || null;
      const affectedIds = new Set([id, pair?.checking_transaction_id, pair?.credit_card_transaction_id].filter(Boolean).map(String));
      if (pair?.id) {
        updateCachedCreditCardPaymentFeeds({
          businessId,
          transactionIds: Array.from(affectedIds),
          plaidAccountIds: [pair.checking_plaid_account_id, pair.credit_card_plaid_account_id],
          fallbackRows: [initiatingTxn, ccAction.candidate],
          buildMatchedRow: (row) => buildMatchedCreditCardPaymentTxn(row, pair),
        });
        transactions.forEach((txn) => {
          if (!affectedIds.has(String(txn.id))) return;
          applyOptimisticCountTransition(txn, buildMatchedCreditCardPaymentTxn(txn, pair));
        });
        setTransactions((prev) => {
          return prev
            .map((txn) => affectedIds.has(String(txn.id)) ? buildMatchedCreditCardPaymentTxn(txn, pair) : txn)
            .filter((txn) => activeTab === "matched" || !affectedIds.has(String(txn.id)));
        });
      }
      accountOverrides.current?.delete?.(id);
      setCcPaymentActionState((prev) => {
        const next = { ...prev };
        affectedIds.forEach((txnId) => delete next[txnId]);
        return next;
      });
      const visibleFeedUpdateMs = performance.now() - responseReceivedAt;
      window.dispatchEvent(new CustomEvent("bizzy:credit-card-payment-match-confirmed", {
        detail: {
          businessId,
          correlationId: result?.correlation_id || correlationId,
          pair,
          transactionIds: Array.from(affectedIds),
          plaidAccountIds: [pair?.checking_plaid_account_id, pair?.credit_card_plaid_account_id].filter(Boolean),
          timings_ms: {
            ...(result?.timings_ms || {}),
            click_to_request_dispatch_ms: requestDispatchMs,
            client_response_to_visible_feed_ms: visibleFeedUpdateMs,
          },
        },
      }));
      // Reconciliation is deliberately non-blocking and scoped to the current
      // view; count refresh runs independently after visible success.
      queueMicrotask(() => {
        const backgroundStartedAt = performance.now();
        void reloadCurrentBookkeepingView(reloadTransactionsRef, {
          showBackgroundRefresh: false,
          refreshProcessingStatus: false,
          refreshCounts: false,
        }).finally(() => console.info("[bookkeeping][cc-payment-match] background-revalidation", {
          correlation_id: result?.correlation_id || correlationId,
          affected_plaid_account_ids: [pair?.checking_plaid_account_id, pair?.credit_card_plaid_account_id].filter(Boolean),
          background_account_feed_revalidation_ms: performance.now() - backgroundStartedAt,
        }));
        const countRefreshStartedAt = performance.now();
        setCountsRefreshKey((value) => value + 1);
        // A payment match also changes the opposite account, whose row may
        // not be loaded in this feed. Refresh the authoritative card totals.
        void reloadAccounts();
        console.info("[bookkeeping][cc-payment-match] count-refresh-dispatched", {
          correlation_id: result?.correlation_id || correlationId,
          count_refresh_dispatch_ms: performance.now() - countRefreshStartedAt,
        });
      });
    } catch (e) {
      const message = e?.body?.message || e?.message || "No matching opposite-side payment was found yet.";
      setCcPaymentActionState((prev) => ({
        ...prev,
        [key]: {
          ...(prev[key] || {}),
          matching: false,
          error: message,
        },
      }));
    } finally {
      ccConfirmInFlightRef.current.delete(key);
    }
  };

  const handleConfirmLoanPaymentSplit = async (id, split) => {
    if (!canBookkeepingWrite || !coaReady || !businessId || !id || !split) return;
    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                status: "needs_review",
                taxonomy_type: "loan_payment",
                meta: {
                  ...(t.meta || {}),
                  taxonomy_type: "loan_payment",
                  loan_payment_split_status: "confirmed",
                },
              }
            : t
        )
      );
      return;
    }
    try {
      await confirmLoanPaymentSplit(businessId, id, split);
      accountOverrides.current?.delete?.(id);
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
      setCountsRefreshKey((value) => value + 1);
      await loadMappingStatus();
    } catch (e) {
      const message = e?.body?.message || e?.message || "Could not save this loan split.";
      console.warn("[bookkeeping] loan payment split failed", message);
      window.alert(message);
    }
  };

  const handleConfirmSplitTransaction = async (id, split) => {
    if (!canBookkeepingWrite || !coaReady || !businessId || !id || !split) return;
    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                status: "needs_review",
                taxonomy_type: "split_transaction",
                meta: {
                  ...(t.meta || {}),
                  taxonomy_type: "split_transaction",
                  split_transaction_status: "confirmed",
                },
              }
            : t
        )
      );
      return;
    }
    try {
      await confirmSplitTransaction(businessId, id, split);
      accountOverrides.current?.delete?.(id);
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
      setCountsRefreshKey((value) => value + 1);
      await loadMappingStatus();
    } catch (e) {
      console.warn("[bookkeeping] split transaction failed", {
        error: e?.body?.error || e?.code || "split_transaction_failed",
        correlation_id: e?.body?.correlation_id || null,
      });
      window.dispatchEvent(new CustomEvent("bizzy:toast", {
        detail: {
          severity: "error",
          title: "Could not save this split",
          body: "Your transaction was not changed. Please try again.",
        },
      }));
      throw e;
    }
  };

  const handleTreatLoanPaymentAsRegular = async (id) => {
    if (!canRunAI || !businessId || !id) return;
    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                taxonomy_type: null,
                meta: {
                  ...(t.meta || {}),
                  taxonomy_override: "not_loan_payment",
                  loan_payment_rejected: true,
                },
              }
            : t
        )
      );
      return;
    }
    try {
      await treatLoanPaymentAsRegularTransaction(businessId, id);
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
      setCountsRefreshKey((value) => value + 1);
      await loadMappingStatus();
    } catch (e) {
      const message = e?.body?.message || e?.message || "Could not switch this back to regular review.";
      console.warn("[bookkeeping] loan payment regular override failed", message);
      window.alert(message);
    }
  };

  const withIncomingDepositMatchAction = async (id, action) => {
    if (!canBookkeepingWrite || !businessId || !id || usingDemo) return;
    const key = String(id);
    if (incomingDepositActionInFlightRef.current.has(key)) return;
    incomingDepositActionInFlightRef.current.add(key);
    setIncomingDepositMatchActionState((prev) => ({ ...prev, [id]: { status: "matching", loading: true, error: "" } }));
    try {
      const result = await action();
      const patch = result?.transaction_patch || result?.result?.transaction_patch || null;
      const countDelta = result?.count_delta || result?.result?.count_delta || null;
      const resultStatus = result?.status || result?.result?.status || null;
      if (patch?.status === "matched_existing_qbo") {
        const matchedTransaction = transactions.find((transaction) => String(transaction.id) === key) || {};
        const matchedAmount = Math.abs(Number(matchedTransaction.signed_amount ?? matchedTransaction.signedAmount ?? matchedTransaction.amount ?? 0));
        const formattedMatchedAmount = matchedAmount.toLocaleString(undefined, { style: "currency", currency: matchedTransaction.currency || "USD" });
        if (countDelta) {
          setTabCounts((prev) => ({
            ...prev,
            needs_review: adjustCount(prev.needs_review, countDelta.needs_review),
            matched: adjustCount(prev.matched, countDelta.matched),
            handled: adjustCount(prev.handled, countDelta.handled),
            posted: adjustCount(prev.posted, countDelta.posted),
            pending: adjustCount(prev.pending, countDelta.pending),
          }));
        }
        window.dispatchEvent(new CustomEvent("bizzy:toast", {
          detail: {
            severity: "success",
            title: "Match confirmed",
            description: confirmedMatchToastDescription(matchedTransaction, patch, formattedMatchedAmount),
            transactionId: id,
            accountId: matchedTransaction.plaid_account_id || matchedTransaction.plaidAccountId || matchedTransaction.accountId || matchedTransaction.account_id || accountFilter || null,
            operationId: `incoming-qbo-match:${id}:${patch.reconciled_at || patch.updated_at || "confirmed"}`,
            dedupeKey: `incoming-qbo-match:${id}:${patch.reconciled_at || patch.updated_at || "confirmed"}`,
            action: {
              label: "View matched",
              // Replaces the legacy non-interactive “View in Matched” toast copy.
              onClick: () => {
                setPage(1);
                setActiveTab("matched");
              },
            },
          },
        }));
        setIncomingDepositMatchActionState((prev) => ({
          ...prev,
          [id]: { status: "success", loading: false, error: "", matchedAt: patch.reconciled_at || new Date().toISOString() },
        }));
        await transitionDelay(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? 0 : 450);
        if (!mountedRef.current) return;
        incomingDepositMatchedSuppressRef.current.add(key);
        setTransactions((prev) => (
          activeTab === "matched"
            ? prev.map((txn) => (txn.id === id ? { ...txn, ...patch, meta: { ...(txn.meta || {}), ...(patch.meta || {}) } } : txn))
            : prev.filter((txn) => txn.id !== id)
        ));
      } else {
        if (resultStatus === "superseded" || resultStatus === "rejected") {
          incomingDepositMatchedSuppressRef.current.delete(key);
        }
        setIncomingDepositMatchActionState((prev) => ({ ...prev, [id]: { status: "idle", loading: false, error: "" } }));
      }
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
      if (patch?.status !== "matched_existing_qbo") {
        setCountsRefreshKey((value) => value + 1);
        await loadMappingStatus();
      }
      if (patch?.status === "matched_existing_qbo" && mountedRef.current) {
        setIncomingDepositMatchActionState((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    } catch (e) {
      const code = e?.body?.error || e?.code || e?.message || "";
      const customerSafeErrors = {
        match_not_confirmable: "This QuickBooks match needs a fresh check before it can be confirmed.",
        stale_match_refresh_required: "This QuickBooks match needs a fresh check before it can be confirmed.",
        primary_match_item_missing: "Bizzi found the QuickBooks transaction, but the match details need to be refreshed before you can confirm it.",
        invoice_only_match_not_confirmable: "This deposit needs payment or bank-deposit evidence before it can be matched.",
        match_check_unavailable: "QuickBooks match checking is temporarily unavailable. Try again shortly.",
        qbo_match_details_changed: "QuickBooks returned updated transaction details. Review them before confirming.",
        qbo_entity_already_matched: "This QuickBooks transaction has already been matched to another bank transaction.",
        qbo_match_candidate_missing: "The previous QuickBooks match is no longer available.",
        qbo_match_candidate_invalid_status: "The previous QuickBooks match was voided or is no longer available.",
        duplicate_override_confirmation_required: "Confirm that this income is not already recorded in QuickBooks before posting it as new income.",
        confirmed_qbo_duplicate_requires_match: "QuickBooks already contains a matching transaction. Match it instead of recording new income.",
        invalid_income_account: "Choose an active QuickBooks income account before posting this deposit.",
        create_new_income_requires_inflow: "Only incoming deposits can be recorded as new income from this review.",
        create_new_income_failed: "QuickBooks could not record this deposit as new income. Your selection has been preserved so you can try again.",
      };
      const message = customerSafeErrors[code] || e?.body?.message || e?.message || "Could not update this QuickBooks match.";
      setIncomingDepositMatchActionState((prev) => ({ ...prev, [id]: { status: "error", loading: false, error: message, reason: code, refreshedCandidate: e?.body?.details?.refreshed_candidate || null } }));
    } finally {
      incomingDepositActionInFlightRef.current.delete(key);
    }
  };

  const handleInspectIncomingDepositMatch = async (id) => {
    const txn = transactions.find((row) => String(row.id) === String(id));
    const unavailable = txn?.incoming_deposit_match_status === "match_check_unavailable" || txn?.processor_fee?.matchState === "qbo_match_check_unavailable";
    await withIncomingDepositMatchAction(id, () => unavailable
      ? refreshIncomingDepositMatch(businessId, id)
      : inspectIncomingDepositMatch(businessId, id, { persist: true }));
  };

  const handleConfirmIncomingDepositMatch = async (id, matchId, txn = {}, selection = {}) => {
    await withIncomingDepositMatchAction(id, () =>
      confirmIncomingDepositMatch(businessId, id, matchId, {
        expectedBankUpdatedAt: txn.updated_at || txn.updatedAt || null,
        qboEntityId: selection.qboEntityId || null,
        qboEntityType: selection.qboEntityType || null,
        qboEntities: selection.qboEntities || [],
      })
    );
  };

  const handleRejectIncomingDepositMatch = async (id, matchId) => {
    await withIncomingDepositMatchAction(id, () => rejectIncomingDepositMatch(businessId, id, matchId));
  };

  const handleRecordIncomingDepositAsNewIncome = async (id, options = {}) => {
    if (!canBookkeepingWrite || !coaReady || !chartAccounts.some(account => String(account.id) === String(options.selectedQboAccountId))) return;
    const idempotencyKey = `create-new-income:${businessId}:${id}`;
    await withIncomingDepositMatchAction(id, () => recordIncomingDepositAsNewIncome(businessId, id, {
      selectedQboAccountId: options.selectedQboAccountId,
      duplicateOverrideConfirmed: options.duplicateOverrideConfirmed === true,
      idempotencyKey,
    }));
    setCountsRefreshKey((value) => value + 1);
    window.dispatchEvent(new CustomEvent("bizzy:books-data-changed", { detail: { businessId, transactionId: id, resolution: "create_new_income" } }));
  };

  const handleResolutionChange = async (id, resolution, systemSuggestedResolution) => {
    if (!canBookkeepingWrite || !businessId || !id) return;
    const selectedAt = new Date().toISOString();
    const applySelection = (savedMeta = null) => setTransactions((rows) => rows.map((row) => row.id === id ? {
      ...row,
      requires_split_decision_reset: savedMeta ? false : row.requires_split_decision_reset,
      meta: {
        ...(savedMeta || row.meta || {}),
        system_suggested_resolution: row.meta?.system_suggested_resolution || systemSuggestedResolution,
        user_selected_resolution: resolution,
        resolution_selected_at: selectedAt,
      },
    } : row));
    if (usingDemo) { applySelection(); return; }
    const transaction = transactions.find((row) => row.id === id);
    const creditCardInflowResolutions = new Set(["merchant_refund", "match_credit_card_payment", "credit_card_statement_credit", "credit_card_credit_other"]);
    const result = creditCardInflowResolutions.has(resolution)
      ? await saveCreditCardInflowResolution(businessId, id, resolution, {
          selectedQboAccountId: transaction?.glAccountId || transaction?.final_qbo_account_id || transaction?.suggestedAccountId || null,
          selectedQboAccountName: transaction?.glAccountName || transaction?.final_qbo_account_name || transaction?.suggestedAccountName || null,
        })
      : await saveTransactionResolution(businessId, id, resolution);
    const savedMeta = result?.row?.meta;
    applySelection(savedMeta);
  };

  const confirmUndoIncomingDepositMatch = async () => {
    const pendingUndo = incomingDepositUndoTxn;
    if (!pendingUndo?.id || !pendingUndo?.matchId) return;
    setIncomingDepositUndoTxn(null);
    await withIncomingDepositMatchAction(pendingUndo.id, () =>
      undoIncomingDepositMatch(businessId, pendingUndo.id, pendingUndo.matchId, { expectedBankUpdatedAt: pendingUndo.updatedAt || null })
    );
  };

  const handleUndoIncomingDepositMatch = async (id, matchId, txn = {}) => {
    setIncomingDepositUndoTxn({
      id,
      matchId,
      updatedAt: txn.updated_at || txn.updatedAt || null,
      description: txn.description || txn.vendor || txn.payee || "this transaction",
      amount: formatPostingAmount(txn),
      date: txn.date || "Unknown",
    });
  };

  const handleBulkApprove = async () => {
    if (!canBookkeepingWrite || !coaReady || !selectedTransactions.length || !bulkAccountId) return;
    const account = chartAccounts.find((a) => String(a.id) === String(bulkAccountId));
    if (!account) return;
    const accountName = account.name;
    const selectedTxnIds = selectedTransactions
      .filter((txn) => isBulkActionEligible(txn, "needs_review") && !hasIncomingDepositMatchWorkflow(txn))
      .map((txn) => txn.id)
      .filter((txnId) => !approvalMutationLedgerRef.current.has(String(txnId)));
    const selectedBulkTransactions = selectedTransactions.filter((txn) => selectedTxnIds.includes(txn.id));
    if (!selectedTxnIds.length) return;

    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((txn) =>
          selectedTxnIds.includes(txn.id)
            ? {
                ...txn,
                status: "approved",
                glAccountId: bulkAccountId,
                glAccountName: accountName,
              }
            : txn
        )
      );
      setSelectedIds(new Set());
      return;
    }

    if (!businessId) return;
    const approvalViewKey = transactionViewKey;
    const selectedTxnById = new Map(selectedBulkTransactions.map((txn) => [txn.id, txn]));
    selectedTxnById.forEach((originalTxn, txnId) => {
      setApprovalLedgerEntry(txnId, {
        status: "pending",
        originalTxn,
        startedAt: Date.now(),
        businessId,
        accountFilter,
        dateRange,
      });
    });
    setSelectedIds(new Set());
    try {
      const approvalResult = await approveTransactions(
        businessId,
        selectedTxnIds.map((txnId) => ({
          txnId,
          resolution: "categorize_new",
          newAccountId: bulkAccountId,
          newAccountName: accountName,
          newAccountType: account?.type || null,
        }))
      );
      const serverRows = Array.isArray(approvalResult?.rows) ? approvalResult.rows : [];
      const ruleFailures = (approvalResult?.vendor_rule_results || []).filter((result) => result?.ok === false);
      if (ruleFailures.length) {
        window.dispatchEvent(new CustomEvent("bizzy:toast", {
          detail: {
            severity: "warning",
            title: "Approved; some merchant rules will retry",
            body: `${ruleFailures.length} reusable merchant rule${ruleFailures.length === 1 ? " was" : "s were"} queued for retry.`,
          },
        }));
      }
      selectedTxnIds.forEach((txnId) => {
        setApprovalLedgerEntry(txnId, {
          status: "confirmed",
          serverRow: serverRows.find((row) => String(row.transaction_id || row.id || "") === String(txnId)) || null,
          confirmedAt: Date.now(),
        });
      });
      const pageChanged = applyApprovedTransactionsToVisiblePage(selectedBulkTransactions.map((txn) => ({
        txn, serverRow: serverRows.find((row) => String(row.transaction_id || row.id || "") === String(txn.id)),
      })), account, approvalViewKey);
      revalidateAfterApproval(pageChanged);
    } catch (e) {
      console.warn("[bookkeeping] bulk approve failed", e?.message || e);
      selectedTxnById.forEach((_originalTxn, txnId) => {
        removeApprovalLedgerEntry(txnId);
      });
      setSelectedIds(new Set(selectedTxnIds));
      window.dispatchEvent(new CustomEvent("bizzy:toast", {
        detail: {
          severity: "error",
          title: "Selected transactions were not approved",
          body: "Refresh the feed and confirm the selected transactions still need review.",
        },
      }));
    }
  };

  const openBulkPostConfirmation = () => {
    if (!canRunAI || activeTab !== "handled") return;
    const eligible = selectedTransactions.filter((txn) => isBulkActionEligible(txn, "handled") && !hasIncomingDepositMatchWorkflow(txn));
    if (!eligible.length) return;
    setBulkPostDialog({ type: "confirm", transactions: eligible });
  };

  const runBulkPost = async () => {
    const batch = bulkPostDialog?.transactions || [];
    if (!businessId || usingDemo || !batch.length || bulkPosting) return;
    setBulkPosting(true);
    setBulkPostDialog({ type: "progress", transactions: batch, progressItems: batch.map((transaction) => ({ transaction, stage: "Checking local history", complete: false })) });
    const operationId = globalThis.crypto?.randomUUID?.() || `bulk-${Date.now()}`;
    const frontendStartedAt = performance.now();
    const results = await mapWithConcurrency(batch, 3, async (txn) => {
      const childOperationId = `${operationId}:${txn.id}`;
      setBulkPostDialog((current) => current?.type === "progress" ? {
        ...current,
        progressItems: current.progressItems.map((item) => item.transaction.id === txn.id ? { ...item, stage: "Checking QuickBooks" } : item),
      } : current);
      if (!isBulkActionEligible(txn, "handled") || hasIncomingDepositMatchWorkflow(txn)) {
        return { status: "failed", transaction: txn, error: { title: "No longer eligible", message: "Refresh the Handled feed and review this transaction." } };
      }
      setPostingTransactionIds((current) => new Set(current).add(txn.id));
      try {
        const result = await postTransactionToQuickBooks(businessId, txn.id, { operationId, childOperationId });
        if (result?.outcome === "confirmation_required" && result?.reason === "possible_qbo_match") {
          return { status: "duplicate", transaction: txn, challenge: buildFuzzyDuplicateChallenge(result, txn), operationId, childOperationId };
        }
        return { status: result?.already_posted ? "already_posted" : "posted", transaction: txn, receipt: result, operationId, childOperationId };
      } catch (error) {
        console.warn("[bookkeeping] bulk post transaction failed", { transactionId: txn.id, message: error?.message || error });
        return { status: "failed", transaction: txn, error: buildManualPostError(error) };
      } finally {
        setPostingTransactionIds((current) => { const next = new Set(current); next.delete(txn.id); return next; });
      }
    }, (result) => {
      const stage = result.status === "duplicate" ? "Possible match" : result.status === "failed" ? "Could not complete check" : "Ready to post";
      setBulkPostDialog((current) => current?.type === "progress" ? {
        ...current,
        progressItems: current.progressItems.map((item) => item.transaction.id === result.transaction.id ? { ...item, stage, complete: true } : item),
      } : current);
    });
    console.info("[bookkeeping] bulk post frontend timing", { operationId, transactionCount: batch.length, elapsedMs: Math.round(performance.now() - frontendStartedAt) });
    setBulkPosting(false);
    setSelectedIds(new Set());
    const hasDuplicateReview = results.some((entry) => entry.status === "duplicate");
    const requiresReview = results.some((entry) => ["duplicate", "failed"].includes(entry.status));
    if (requiresReview) {
      setBulkPostDialog({ type: "results", results });
    }
    if (!hasDuplicateReview) {
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false, refreshCounts: true });
      setCountsRefreshKey((value) => value + 1);
      await loadMappingStatus();
    }
  };

  const resolveBulkDuplicateEntries = async (entries, decision) => {
    if (!businessId || bulkPosting || !entries.length) return;
    const currentResults = bulkPostDialog?.results || [];
    setBulkPosting(true);
    setBulkPostDialog({
      type: "posting",
      transactions: entries.map((entry) => entry.transaction),
      decision,
    });
    const candidateReservations = new Set();
    const resolved = await mapWithConcurrency(entries, 3, async (entry) => {
      const candidate = entry.challenge?.candidates?.[0];
      try {
        if (decision === "link") {
          const candidateKey = `${candidate?.qbo_txn_type || ""}:${candidate?.qbo_txn_id || ""}`;
          if (!candidate?.qbo_txn_id || candidateReservations.has(candidateKey)) {
            return { ...entry, status: "failed", error: { title: "Candidate already selected", message: "A QuickBooks transaction can only be linked to one bank transaction." } };
          }
          candidateReservations.add(candidateKey);
          const receipt = await linkExistingQuickBooksTransaction(businessId, entry.transaction.id, candidate);
          return { ...entry, status: "linked", receipt };
        }
        const receipt = await postTransactionToQuickBooks(businessId, entry.transaction.id, {
          confirmPostAnyway: true,
          duplicateChallengeId: entry.challenge?.challengeId,
          operationId: entry.operationId,
          childOperationId: entry.childOperationId,
        });
        return { ...entry, status: receipt?.already_posted ? "already_posted" : "posted", receipt };
      } catch (error) {
        return { ...entry, status: "failed", error: buildManualPostError(error) };
      }
    });
    const resolvedById = new Map(resolved.map((entry) => [entry.transaction.id, entry]));
    const nextResults = currentResults.map((entry) => resolvedById.get(entry.transaction.id) || entry);
    setBulkPosting(false);
    await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false, refreshCounts: true });
    setCountsRefreshKey((value) => value + 1);
    if (nextResults.some((entry) => ["duplicate", "failed"].includes(entry.status))) {
      setBulkPostDialog({ type: "results", results: nextResults });
    } else {
      setBulkPostDialog(null);
    }
  };

  const reviewBulkFailure = (entry) => {
    setBulkPostDialog(null);
    setManualPostResult({ ...entry.error, transaction: entry.transaction });
  };

  const closeBulkReview = async () => {
    setBulkPostDialog(null);
    await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false, refreshCounts: true });
    setCountsRefreshKey((value) => value + 1);
  };

  const handleManualPostTransaction = (txnId, permittedAction = "post_now") => {
    if (!businessId || usingDemo || !txnId || postingTransactionIds.has(txnId)) return;
    const txn = transactions.find((t) => t.id === txnId);
    if (!txn) return;
    manualPostTriggerRef.current = typeof document !== "undefined" ? document.activeElement : null;
    setManualPostResult(null);
    const needsCreditType = !txn.meta?.credit_card_inflow_resolution &&
      Number(txn.signed_amount ?? txn.amount ?? 0) > 0 &&
      String(txn.plaid_account_type || txn.account_type || "").toLowerCase().includes("credit");
    if (permittedAction === "confirm_type") {
      setManualPostResult({
        type: "credit_card_inflow_resolution",
        title: "What type of credit is this?",
        message: txn.posting_action?.disabled_reason || txn.post_error || "Choose the accounting meaning before posting.",
        transaction: txn,
        resolutionTransaction: txn.posting_preview || txn,
      });
      return;
    }
    if (permittedAction === "resolve_issue" && needsCreditType) {
      setManualPostResult({
        type: "credit_card_inflow_resolution",
        title: "What type of credit is this?",
        message: txn.posting_action?.disabled_reason || txn.post_error || "Choose the accounting meaning before posting.",
        transaction: txn,
        resolutionTransaction: txn.posting_preview || txn,
      });
      return;
    }
    setManualPostTxn(txn);
  };

  useEffect(() => {
    const dialog = manualPostDialogRef.current;
    if (!manualPostResult || !dialog) return undefined;
    const focusable = () => Array.from(dialog.querySelectorAll('button:not([disabled]), summary, [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'));
    focusable()[0]?.focus();
    const trapFocus = (event) => {
      if (event.key !== "Tab") return;
      const elements = focusable();
      if (!elements.length) return;
      const first = elements[0];
      const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener("keydown", trapFocus);
    return () => {
      dialog.removeEventListener("keydown", trapFocus);
      manualPostTriggerRef.current?.focus?.();
    };
  }, [manualPostResult]);

  const runManualPostTransaction = async (txn, options = {}) => {
    const txnId = txn?.id;
    if (!businessId || usingDemo || !txnId || postingTransactionIds.has(txnId) || activeManualPostRequestsRef.current.has(txnId)) return;
    activeManualPostRequestsRef.current.add(txnId);
    setManualPostTxn(null);
    setPostingTransactionIds((prev) => new Set(prev).add(txnId));
    try {
      const result = await postTransactionToQuickBooks(businessId, txnId, options);
      if (result?.outcome === "confirmation_required" && result?.reason === "possible_qbo_match") {
        setManualPostResult(buildFuzzyDuplicateChallenge(result, txn));
        return;
      }
      if (result?.outcome === "confirmation_required" && result?.reason === "credit_card_inflow_resolution_required") {
        setManualPostResult({
          type: "credit_card_inflow_resolution",
          title: "What type of credit is this?",
          message: result.message,
          transaction: txn,
          resolutionTransaction: result.transaction || {},
        });
        return;
      }
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
      setCountsRefreshKey((value) => value + 1);
      await loadMappingStatus();
      window.dispatchEvent(new CustomEvent("bizzy:toast", {
        detail: {
          severity: "success",
          title: "Transaction posted",
          body: "Sent to QuickBooks. It is now available in Posted.",
        },
      }));
    } catch (err) {
      console.warn("[bookkeeping] manual post failed", err?.message || err);
      setManualPostResult({ ...buildManualPostError(err), transaction: txn });
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
    } finally {
      activeManualPostRequestsRef.current.delete(txnId);
      setPostingTransactionIds((prev) => {
        const next = new Set(prev);
        next.delete(txnId);
        return next;
      });
    }
  };

  const confirmManualPostTransaction = async () => {
    const txn = manualPostTxn;
    setManualPostTxn(null);
    await runManualPostTransaction(txn);
  };

  const retryManualDuplicateCheck = async () => {
    const txn = manualPostResult?.transaction;
    setManualPostResult(null);
    await runManualPostTransaction(txn);
  };

  const postWithDuplicateCheckOverride = async () => {
    const txn = manualPostResult?.transaction;
    const duplicateCheckOverrideToken = manualPostResult?.overrideToken;
    if (!duplicateCheckOverrideToken) return;
    setManualPostResult(null);
    await runManualPostTransaction(txn, { duplicateCheckOverrideToken });
  };

  const requestFuzzyPostConfirmation = () => {
    setManualPostResult((current) => current ? { ...current, type: "fuzzy_duplicate_confirmation" } : current);
  };

  const confirmFuzzyPostAnyway = async () => {
    const txn = manualPostResult?.transaction;
    const duplicateChallengeId = manualPostResult?.challengeId;
    setManualPostResult(null);
    await runManualPostTransaction(txn, { confirmPostAnyway: true, duplicateChallengeId });
  };

  const resolveCreditCardInflow = async (resolution) => {
    const txn = manualPostResult?.transaction;
    if (!txn?.id) return;
    const selectedQboAccountId = txn.glAccountId || txn.final_qbo_account_id || txn.suggestedAccountId || null;
    const selectedQboAccountName = txn.glAccountName || txn.final_qbo_account_name || txn.suggestedAccountName || null;
    setManualPostResult(null);
    try {
      const saved = await saveCreditCardInflowResolution(businessId, txn.id, resolution, { selectedQboAccountId, selectedQboAccountName });
      const resolvedTxn = {
        ...txn,
        ...(saved?.row || {}),
        meta: { ...(txn.meta || {}), ...(saved?.row?.meta || {}) },
        glAccountId: saved?.row?.final_qbo_account_id || selectedQboAccountId,
        glAccountName: saved?.row?.final_qbo_account_name || selectedQboAccountName,
      };
      setTransactions((rows) => rows.map((row) => String(row.id) === String(txn.id) ? resolvedTxn : row));
      if (resolution !== "match_credit_card_payment") setManualPostTxn(resolvedTxn);
      window.dispatchEvent(new CustomEvent("bizzy:toast", { detail: {
        severity: "info",
        title: resolution === "match_credit_card_payment" ? "Credit-card payment needs matching" : "Credit type saved",
        body: resolution === "match_credit_card_payment" ? "Use the protected payment-matching workflow in Needs Review." : "Review the compiled QuickBooks preview, then confirm Post now.",
      } }));
    } catch (err) {
      setManualPostResult({ ...buildManualPostError(err), transaction: txn });
    }
  };

  const linkFuzzyDuplicateCandidate = async () => {
    const txn = manualPostResult?.transaction;
    const candidate = manualPostResult?.candidates?.[0];
    if (!txn?.id || !candidate?.qbo_txn_id || !candidate?.qbo_txn_type) return;
    setManualPostResult(null);
    setPostingTransactionIds((prev) => new Set(prev).add(txn.id));
    try {
      await linkExistingQuickBooksTransaction(businessId, txn.id, candidate);
      await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
      setCountsRefreshKey((value) => value + 1);
      window.dispatchEvent(new CustomEvent("bizzy:toast", { detail: { severity: "success", title: "Transaction linked", body: "Linked to the existing QuickBooks transaction without creating a duplicate." } }));
    } catch (err) {
      setManualPostResult({ ...buildManualPostError(err), transaction: txn });
    } finally {
      setPostingTransactionIds((prev) => { const next = new Set(prev); next.delete(txn.id); return next; });
    }
  };

  const handleManualPostResultPrimary = () => {
    const result = manualPostResult;
    setManualPostResult(null);
    if (result?.type === "mapping") {
      navigate("/dashboard/settings?tab=integrations");
    }
  };

  useEffect(() => {
    setSelectedIds(new Set());
    setPage(1);
    setTotalCount(null);
    if (!usingDemo && businessId) {
      loadMappingStatus();
    }
  }, [accountFilter, activeTab, dateRange, showCategorized, loadMappingStatus, usingDemo, businessId]);

  useEffect(() => {
    setSelectedIds(new Set());
  }, [transactionViewKey]);

  const transactionEligibilitySignature = useMemo(
    () => transactions.map((txn) => `${txn.id}:${txn.status || ""}:${txn.updated_at || ""}:${isBulkActionEligible(txn, activeTab) ? 1 : 0}`).join("|"),
    [activeTab, transactions]
  );

  useEffect(() => {
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => selectableIdSet.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [selectableIdSet, transactionEligibilitySignature]);

  useEffect(() => {
    if (usingDemo) {
      setDateRange("last_90");
      setActiveTab("needs_review");
    }
  }, [usingDemo]);

  const handleAccountChange = async (txnId, accountId) => {
    if (!canBookkeepingWrite || !coaReady || (accountId && !chartAccounts.some(account => String(account.id) === String(accountId)))) return;
    const accountName = chartAccounts.find((a) => a.id === accountId)?.name || accountId || null;
    const txn = transactions.find((t) => t.id === txnId);
    if (txn?.status === "posted") {
      showPostedToast();
      return;
    }
    if (usingDemo) {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === txnId
            ? { ...t, glAccountId: accountId, glAccountName: accountName }
            : t
        )
      );
      return;
    }
    const prev = txn;
    accountOverrides.current = new Map(accountOverrides.current).set(txnId, { id: accountId, name: accountName });
    setTransactions((prevState) =>
      prevState.map((t) =>
        t.id === txnId ? { ...t, glAccountId: accountId, glAccountName: accountName } : t
      )
    );
    if (isCreditCardPaymentWorkflowTxn(txn) && txn?.status !== "posted") {
      if (accountId) {
        startCreditCardPaymentDiscovery(txnId, accountId);
      } else {
        clearCreditCardPaymentDiscovery(txnId);
      }
      // The account picker is the first step of the dedicated internal
      // credit-card-payment matching workflow. Some older rows still carry an
      // approved/handled categorization status even though the lifecycle
      // classifier correctly presents them in Needs Review. Never let that
      // legacy status fall through to the ordinary grace-window account edit.
      return;
    }
    try {
      if (txn && ["approved", "auto_approved", "handled"].includes(txn.status)) {
        if (txn.canEdit) {
          await updateHandledTransaction(businessId, txnId, {
            final_qbo_account_id: accountId,
            final_qbo_account_name: accountName,
          });
          await reloadCurrentBookkeepingView(reloadTransactionsRef, { showBackgroundRefresh: false, refreshProcessingStatus: false });
        } else {
          throw new Error("not_in_grace_window");
        }
      }
    } catch (e) {
      console.warn("[bookkeeping] account change failed", e?.message || e);
      setTransactions((prevState) =>
        prevState.map((t) =>
          t.id === txnId
            ? {
                ...t,
                glAccountId: prev?.glAccountId || prev?.suggestedAccountId || null,
                glAccountName:
                  chartAccounts.find((a) => a.id === (prev?.glAccountId || prev?.suggestedAccountId))?.name ||
                  prev?.glAccountId ||
                  prev?.suggestedAccountId ||
                  null,
              }
            : t
        )
      );
    }
  };

  const reloadAccounts = useCallback(async () => {
    if (usingDemo || !businessId) return;
    setLoadingAccounts(true);
    try {
      const res = await fetchAccounts(businessId);
      const loadedAccounts = res?.accounts || [];
      if (booksProgressScopeRef.current.businessId !== businessId) return false;
      setAccounts(loadedAccounts);
      writeAccountCardCache(businessId, loadedAccounts);
      setLastSyncAt(res?.meta?.last_sync_at || null);
      if (!booksProgressScopeRef.current.accountFilter && loadedAccounts.length) {
        const defaultAccount = loadedAccounts.find((account) => account.connection_state === "connected") || loadedAccounts[0];
        const key = getAcctKey(defaultAccount);
        if (key) setAccountFilter(key);
      }
      return true;
    } catch (e) {
      if (booksProgressScopeRef.current.businessId !== businessId) return false;
      if (unsafeModuleError(e)) { setAccounts([]); window.sessionStorage?.removeItem(buildAccountCacheKey(businessId)); }
      console.warn("[bookkeeping] accounts load failed", e?.message || e);
      return false;
    } finally {
      if (booksProgressScopeRef.current.businessId === businessId) setLoadingAccounts(false);
    }
  }, [businessId, usingDemo]);

  const admissionRefreshNeeded=shouldRefreshAdmission(autoPostStatus);
  const admissionHasNotice=Boolean(admissionNotice(autoPostStatus));
  const admissionAttemptsRef=useRef({businessId:null,count:0});
  useEffect(()=>{
    if(admissionAttemptsRef.current.businessId!==businessId)admissionAttemptsRef.current={businessId,count:0};
    if(!admissionRefreshNeeded||usingDemo){if(!admissionHasNotice)admissionAttemptsRef.current.count=0;return undefined;}
    let cancelled=false;let timer;
    const schedule=()=>{
      if(cancelled||document.visibilityState==="hidden"||admissionAttemptsRef.current.count>=ADMISSION_REFRESH_LIMIT)return;
      timer=setTimeout(async()=>{
        admissionAttemptsRef.current.count+=1;
        try {
          await loadAutoPostStatus();if(cancelled)return;
          await reloadAccounts();if(cancelled)return;
          setCountsRefreshKey(value=>value+1);
          await reloadCurrentBookkeepingView(reloadTransactionsRef,{showBackgroundRefresh:false,refreshProcessingStatus:false});
        } catch { /* existing loaders report failures; the refresh budget still applies */ }
        finally {schedule();}
      },admissionRefreshDelay(admissionAttemptsRef.current.count));
    };
    const visibility=()=>{clearTimeout(timer);schedule();};
    document.addEventListener("visibilitychange",visibility);schedule();
    return()=>{cancelled=true;clearTimeout(timer);document.removeEventListener("visibilitychange",visibility);};
  },[admissionRefreshNeeded,admissionHasNotice,businessId,usingDemo,loadAutoPostStatus,reloadAccounts]);

  useEffect(() => {
    const handlePlaidAccountStateUpdate = (event) => {
      if (event?.detail?.businessId && String(event.detail.businessId) !== String(businessId)) return;
      reloadAccounts();
    };
    window.addEventListener("bizzy:plaid-account-state-updated", handlePlaidAccountStateUpdate);
    return () => window.removeEventListener("bizzy:plaid-account-state-updated", handlePlaidAccountStateUpdate);
  }, [businessId, reloadAccounts]);

  const loadQboAccountTypes = useCallback(async () => {
    if (usingDemo || !businessId || adminView.active) return;
    try {
      const res = await fetchQboAccountTypes(businessId);
      setQboAccountTypes(Array.isArray(res?.account_types) ? res.account_types : []);
    } catch (e) {
      console.warn("[bookkeeping] QBO account types load failed", e?.message || e);
    }
  }, [adminView.active, businessId, usingDemo]);

  const handleCreateQboAccount = useCallback(async (payload) => {
    const result = await createQboAccount(businessId, payload);
    if (result?.account) injectChartAccount(result.account);
    return result;
  }, [businessId, injectChartAccount]);

  const handleCreatedAccountSelect = useCallback((txn, account) => {
    if (!txn?.id || !account?.id) return;
    injectChartAccount(account);
    const accountId = String(account.id);
    const accountName = account.name || accountId;
    accountOverrides.current = new Map(accountOverrides.current).set(txn.id, { id: accountId, name: accountName });
    setTransactions((prevState) =>
      prevState.map((t) =>
        t.id === txn.id ? { ...t, glAccountId: accountId, glAccountName: accountName } : t
      )
    );
  }, [injectChartAccount]);

  useEffect(() => {
    loadQboAccountTypes();
  }, [loadQboAccountTypes]);

  const reloadTransactions = useCallback(async ({ showBackgroundRefresh = true, refreshCounts = true, supersededRetry = false } = {}) => {
    if (usingDemo || !businessId) return;
    const requestSeq = transactionReloadSeqRef.current + 1;
    transactionReloadSeqRef.current = requestSeq;
    const requestViewKey = [businessId || "", accountFilter || "", activeTab || "", dateRange || "", page, rowsPerPage].join("|");
    const isLatestRequest = () =>
      mountedRef.current &&
      transactionReloadSeqRef.current === requestSeq &&
      transactionViewKeyRef.current === requestViewKey;
    if (!accountFilter) {
      // Wait until we know which account to show; avoid loading all accounts by default.
      setTransactions([]);
      setTotalCount(0);
      setLoadingTxns(false);
      setBackgroundRefreshingTxns(false);
      setTransactionLoadError(null);
      return;
    }
    transactionRequestAbortRef.current?.abort();
    const requestController = new AbortController();
    transactionRequestAbortRef.current = requestController;
    void showBackgroundRefresh;
    const shouldShowBackgroundRefresh = true;
    const cacheKey = buildTransactionCacheKey({ businessId, accountFilter, activeTab, dateRange, page, rowsPerPage });
    const previous = cacheKey ? lastSuccessfulTransactionPagesRef.current.get(cacheKey) : null;
    const previousPage = previous?.cacheVersion === moduleCacheVersion('financials', businessId) ? previous : null;
    const cachedPage = readTransactionPageCache(cacheKey) || previousPage;
    const livePage = visibleTransactionPageRef.current?.viewKey === requestViewKey &&
      typeof visibleTransactionPageRef.current.totalCount === "number" ? visibleTransactionPageRef.current : null;
    const suppressCachedMatchedTransitions = (rows = [], totalValue = null) => {
      const suppressIds = incomingDepositMatchedSuppressRef.current;
      if (activeTab === "matched" || !suppressIds?.size) return { rows, totalCount: totalValue };
      const filteredRows = rows.filter((txn) => !suppressIds.has(String(txn.id)));
      const removed = rows.length - filteredRows.length;
      return {
        rows: filteredRows,
        totalCount: typeof totalValue === "number" ? Math.max(0, totalValue - removed) : totalValue,
      };
    };
    const suppressCachedUndoTransitions = (rows = [], totalValue = null) =>
      suppressUndoneRowsFromLifecyclePage(rows, totalValue, undoSuppressedIdsRef.current, activeTab);
    if (livePage) {
      setLoadingTxns(false);
      setBackgroundRefreshingTxns(shouldShowBackgroundRefresh);
    } else if (cachedPage && Array.isArray(cachedPage.rows)) {
      const cachedMatched = suppressCachedMatchedTransitions(cachedPage.rows, typeof cachedPage.totalCount === "number" ? cachedPage.totalCount : cachedPage.rows.length);
      const cached = suppressCachedUndoTransitions(cachedMatched.rows, cachedMatched.totalCount);
      const ledgerSuppressed = suppressLedgerRowsFromNeedsReview(cached.rows, typeof cached.totalCount === "number" ? cached.totalCount : cached.rows.length);
      setTransactionDataKey(requestViewKey);
      setTransactions(ledgerSuppressed.rows);
      setTotalCount(typeof ledgerSuppressed.totalCount === "number" ? ledgerSuppressed.totalCount : ledgerSuppressed.rows.length);
      setLoadingTxns(false);
      setBackgroundRefreshingTxns(shouldShowBackgroundRefresh);
    } else {
      setTransactions([]);
      setTotalCount(null);
      setLoadingTxns(true);
      setBackgroundRefreshingTxns(false);
    }
    setCategorizationStatus(null);
    setTransactionLoadError(null);
    const normalizeTxns = (txns = []) =>
      txns.map((t) => {
        const status = t.status || "needs_review";
        const postAfterTs = t.post_after ? Date.parse(t.post_after) : null;
        const inGrace =
          ["approved", "auto_approved"].includes(status) &&
          postAfterTs &&
          postAfterTs > Date.now();

        const suggestedId =
          t.suggestedAccountId ||
          t.suggested_qbo_account_id ||
          t.suggested_qbo_accountId ||
          t.suggested_qbo_account ||
          null;
        const suggestedName =
          t.suggestedAccountName ||
          t.suggested_qbo_account_name ||
          t.suggested_qbo_accountName ||
          null;
        const finalId =
          t.finalQboAccountId ||
          t.final_qbo_account_id ||
          null;
        const finalName =
          t.finalQboAccountName ||
          t.final_qbo_account_name ||
          null;
        const glId = finalId || suggestedId || t.glAccountId || null;
        const glName = finalName || suggestedName || t.glAccountName || null;
        const signed = Number(t.signed_amount ?? t.signedAmount ?? t.amount ?? 0);
        const dirRaw =
          t.direction ||
          (Number.isFinite(signed) ? (signed < 0 ? "outflow" : signed > 0 ? "inflow" : null) : null);
        const direction = typeof dirRaw === "string" ? dirRaw.toLowerCase() : dirRaw;

        return {
          ...t,
          accountId: t.accountId || t.plaid_account_id || t.account_id || null,
          canEdit: inGrace,
          suggestedAccountId: suggestedId,
          suggestedAccountName: suggestedName,
          glAccountId: glId,
          glAccountName: glName,
          signed_amount: Number.isFinite(signed) ? signed : null,
          direction,
        };
      });
    const extractTxns = (res) =>
      Array.isArray(res)
        ? res
        : Array.isArray(res?.rows)
        ? res.rows
        : Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res?.transactions)
        ? res.transactions
        : [];
    const computeTotal = (res, normalizedList) =>
      (typeof res?.totalCount === "number" ? res.totalCount : null) ??
      (typeof res?.total_count === "number" ? res.total_count : null) ??
      (typeof res?.meta?.total_count === "number" ? res.meta.total_count : null) ??
      normalizedList.length;
    const commitTransactionPage = (normalizedList, nextTotalValue, { cache = true } = {}) => {
      // A completed request is authoritative. Local transition ledgers may make
      // an old cached page less jarring, but they must never discard rows from
      // a fresh server page or alter the total returned with that page.
      if (activeTab !== "excluded" && excludedTransactionIdsRef.current.size) {
        const filtered = normalizedList.filter((row) => !excludedTransactionIdsRef.current.has(String(row?.id || "")));
        const staleExcludedCount = normalizedList.length - filtered.length;
        normalizedList = filtered;
        if (typeof nextTotalValue === "number" && staleExcludedCount > 0) {
          nextTotalValue = Math.max(0, nextTotalValue - staleExcludedCount);
        }
      }
      const incomplete = isInconsistentEmptyTransactionPage({ rows: normalizedList, totalCount: nextTotalValue });
      setTotalCount(nextTotalValue);
      if (incomplete) {
        const fallbackPage = cacheKey ? lastSuccessfulTransactionPagesRef.current.get(cacheKey) : null;
        if (fallbackPage?.rows?.length) {
          const fallback = suppressUndoneRowsFromLifecyclePage(
            fallbackPage.rows,
            typeof fallbackPage.totalCount === "number" ? fallbackPage.totalCount : fallbackPage.rows.length,
            undoSuppressedIdsRef.current,
            activeTab
          );
          setTransactions(fallback.rows);
          setTotalCount(typeof fallback.totalCount === "number" ? fallback.totalCount : fallback.rows.length);
        } else if (page > 1) {
          const lastPage = Math.max(1, Math.ceil(Number(nextTotalValue || 0) / rowsPerPage));
          const clampedPage = Math.min(page - 1, lastPage);
          if (clampedPage !== page) setPage(clampedPage);
        }
        setBackgroundRefreshingTxns(false);
        return false;
      }
      setTransactions(normalizedList);
      if (cacheKey) {
        setTransactionDataKey(requestViewKey);
        lastSuccessfulTransactionPagesRef.current.set(cacheKey, {
          cacheVersion: moduleCacheVersion('financials', businessId),
          rows: normalizedList,
          totalCount: nextTotalValue,
        });
      }
      if (cache) {
        writeTransactionPageCache(cacheKey, { rows: normalizedList, totalCount: nextTotalValue });
      }
      reconcileApprovalLedgerAfterRows(new Set());
      return true;
    };

    try {
      if (process.env.NODE_ENV !== "production") {
        console.log("[Books] fetching txns", { accountFilter, activeTab, dateRange, page, rowsPerPage });
      }
      const res = await fetchTransactions(businessId, {
        status: ["handled", "posted", "matched", "pending", "excluded"].includes(activeTab) ? activeTab : "needs_review",
        account_id: accountFilter,
        range: dateFilter.range,
        range_start: dateFilter.rangeStart,
        range_end: dateFilter.rangeEnd,
        page,
        page_size: rowsPerPage,
      }, {
        signal: requestController.signal,
        timeoutMs: 20000,
      });
      if (process.env.NODE_ENV !== "production") {
        console.log("[Books] transactions response", res);
      }
      if (!isLatestRequest()) return;
      setTransactionDataKey(requestViewKey);
      const txns = extractTxns(res);
      let normalized = normalizeTxns(txns);
      if (activeTab === "handled") {
        const returnedIds = new Set(normalized.map((txn) => String(txn.id)));
        undoSuppressedIdsRef.current.forEach((txnId) => {
          if (!returnedIds.has(txnId)) undoSuppressedIdsRef.current.delete(txnId);
        });
      } else if (activeTab === "needs_review") {
        const returnedIds = new Set(normalized.map((txn) => String(txn.id)));
        returnedIds.forEach((txnId) => undoSuppressedIdsRef.current.delete(txnId));
      }
      // Re-apply any local account overrides so UI stays in sync with user selections
      normalized = normalized.map((t) => {
        const override = accountOverrides.current?.get(t.id);
        return override
          ? {
              ...t,
              glAccountId: override.id,
              glAccountName: override.name,
            }
          : t;
      });
      const nextTotal = computeTotal(res, normalized);
      if (process.env.NODE_ENV !== "production") {
        console.log("[Books] transactions loaded", {
          count: normalized.length,
          sample: normalized[0] || null,
        });
      }
      const committedInitialPage = commitTransactionPage(normalized, nextTotal);
      setTransactionLoadError(null);
      setLoadingTxns(false);
      setBackgroundRefreshingTxns(false);
      if (!committedInitialPage) {
        return;
      }

      await loadMappingStatus();
      return true;
    } catch (e) {
      if (!isLatestRequest()) return;
      if (e?.code === "module_scope_invalidated") {
        // A successful mutation superseded this read. Keep the visible page and
        // retry once; this is not a network or authorization failure.
        if (!supersededRetry) queueMicrotask(() => {
          if (mountedRef.current && isLatestRequest()) void reloadTransactionsRef.current?.({
            showBackgroundRefresh: true, refreshCounts, supersededRetry: true,
          });
        });
        return;
      }
      if (unsafeModuleError(e)) {
        window.sessionStorage?.removeItem(cacheKey);
        lastSuccessfulTransactionPagesRef.current.delete(cacheKey);
        setTransactions([]); setTotalCount(null); setTransactionLoadError({ message: 'Your access changed. Verify this business session before reloading.' });
        return;
      }
      console.warn("[bookkeeping] transactions load failed", e?.message || e);
      const timedOut = e?.name === "TimeoutError" || /timed out|abort/i.test(String(e?.message || ""));
      setTransactionLoadError({
        message: timedOut
          ? "This account took too long to load. Try again."
          : "Transactions couldn't load for this account.",
      });
      const fallbackPage = visibleTransactionPageRef.current?.viewKey === requestViewKey &&
        typeof visibleTransactionPageRef.current.totalCount === "number"
        ? visibleTransactionPageRef.current : cacheKey ? lastSuccessfulTransactionPagesRef.current.get(cacheKey) : null;
      if (fallbackPage && Array.isArray(fallbackPage.rows)) {
        const fallback = suppressUndoneRowsFromLifecyclePage(
          fallbackPage.rows,
          typeof fallbackPage.totalCount === "number" ? fallbackPage.totalCount : fallbackPage.rows.length,
          undoSuppressedIdsRef.current,
          activeTab
        );
        setTransactions(fallback.rows);
        setTotalCount(typeof fallback.totalCount === "number" ? fallback.totalCount : fallback.rows.length);
      }
      if (fallbackPage || cachedPage) {
        window.dispatchEvent(new CustomEvent("bizzy:toast", {
          detail: {
            severity: "error",
            title: "Transactions couldn't refresh",
            body: "Showing the last loaded transactions for this view.",
          },
        }));
      }
    } finally {
      if (isLatestRequest()) {
        setLoadingTxns(false);
        setBackgroundRefreshingTxns(false);
        setCategorizationStatus(null);
        if (transactionRequestAbortRef.current === requestController) {
          transactionRequestAbortRef.current = null;
        }
        if (refreshCounts === true) {
          setCountsRefreshKey((value) => value + 1);
        }
      }
    }
  }, [activeTab, accountFilter, businessId, dateFilter, dateRange, page, rowsPerPage, usingDemo, loadMappingStatus, reconcileApprovalLedgerAfterRows, suppressLedgerRowsFromNeedsReview]);

  reloadTransactionsRef.current = reloadTransactions;

  useEffect(() => {
    if (usingDemo) return;
    reloadAccounts();
    reloadCoa();
    loadCreditCardPaymentAccounts();
    loadAutoPostStatus();
  }, [usingDemo, reloadAccounts, reloadCoa, loadCreditCardPaymentAccounts, loadAutoPostStatus]);



  useEffect(() => {
    if (usingDemo) return;
    if (accountFilter) reloadTransactions();
  }, [usingDemo, accountFilter, reloadTransactions]);

  const viewFilterKey = [accountFilter, activeTab, dateRange, rowsPerPage, showCategorized].join('|');
  const previousViewFilterRef = useRef(viewFilterKey);
  useEffect(() => {
    if (previousViewFilterRef.current === viewFilterKey) return;
    previousViewFilterRef.current = viewFilterKey;
    setSelectedIds(new Set());
    setPage(1);
  }, [viewFilterKey]);

  useEffect(() => {
    if (!canBookkeepingWrite) setSelectedIds(new Set());
  }, [canBookkeepingWrite]);

  return (
    <div className="pt-0 pb-8 text-slate-100 min-h-screen">
      <style>
        {`@keyframes fadeInTab {
            from { opacity: 0; transform: translateY(4px); }
            to { opacity: 1; transform: translateY(0); }
          }`}
      </style>
      <ModuleHeader
        module="financials"
        title="Books Review"
        subtitle="Bizzi helps clean your uncategorized transactions so your insights are accurate."
        className="mb-4"
      />

      <BillingGate
        status={billingStatus}
        businessId={businessId}
        userId={userId}
        hideBanner={usingDemo || loadingBillingStatus}
      >
        {({ gateBanner }) => (
          <>
            {gateBanner}

            {!usingDemo && !loadingMappingStatus && mappingStatus?.needs_mapping && (activeTab === "handled" || activeTab === "needs_review") ? (
              <div className="mb-4 rounded-xl border border-[var(--accent-line)] bg-[var(--panel)] px-4 py-3 shadow-lg">
                <div className="flex items-start gap-3 text-sm text-slate-100">
                  <span className="mt-[2px]" aria-hidden="true">⚠️</span>
                  <div className="flex-1">
                    <div className="font-semibold text-amber-200">Finishing your QuickBooks posting setup.</div>
                    <div className="text-slate-300 text-[13px]">
                      Bizzi is auto-mapping {mappingStatus?.unmapped_account_count || 0} bank/credit accounts to QuickBooks
                      so it can post {mappingStatus?.affected_txn_count || 0} approved transactions.
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {plaidDisconnected ? (
              <div className="mb-4 rounded-xl border border-emerald-400/20 bg-emerald-500/5 px-4 py-3 shadow-lg">
                <div className="flex items-start gap-3 text-sm text-emerald-100">
                  <span className="mt-[2px]" aria-hidden="true">🔌</span>
                  <div className="flex-1">
                    <div className="font-semibold text-emerald-100">Plaid is disconnected — connect to sync new transactions.</div>
                    <div className="text-emerald-200/80 text-[13px]">
                      Your historical transactions and categorizations stay saved.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="shrink-0 rounded-lg border border-emerald-400/60 bg-emerald-500/15 px-3 py-1.5 text-[12px] font-semibold text-emerald-100 hover:bg-emerald-500/25"
                    onClick={() => {
                      try {
                        navigate("/dashboard/settings?tab=integrations");
                      } catch {
                        window.location.href = "/dashboard/settings?tab=integrations";
                      }
                    }}
                  >
                    Reconnect Plaid
                  </button>
                </div>
              </div>
            ) : null}

            {/* Account cards with scroll controls */}
            <div className="relative w-full" style={{ overflow: "visible" }}>
              {showAccountScrollLeft ? (
                <button
                  type="button"
                  onClick={() => scrollAccountsBy(-260)}
                  className="absolute left-0 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/60 border border-white/10 text-white px-2 py-2 shadow-lg hover:bg-black/75"
                >
                  ‹
                </button>
              ) : null}
        {showAccountScrollRight ? (
          <button
            type="button"
            onClick={() => scrollAccountsBy(260)}
            className="absolute right-0 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/60 border border-white/10 text-white px-2 py-2 shadow-lg hover:bg-black/75"
          >
            ›
          </button>
        ) : null}
        <div
          ref={accountScrollRef}
          className="flex w-full gap-3 overflow-x-auto pb-3 no-scrollbar"
          style={{
            scrollBehavior: "smooth",
            overflowY: "visible", // allow hover scale to render outside the row
            overflowX: "auto",
            paddingLeft: "2px",
            paddingRight: "2px",
            paddingTop: "6px", // headroom so hover borders aren't clipped at the top
          }}
        >
          {accountCards.map((acct) => (
            <AccountCard
              key={acct._key || acct.id}
              account={acct}
              selected={accountFilter === getAcctKey(acct)}
              autoPostStatus={autoPostStatus}
              onClick={() => {
                if (Date.now() < ignoreAccountClickUntilRef.current) return;
                const key = getAcctKey(acct);
                setAccountFilter(key);
                setPage(1);
                setSelectedIds(new Set());
              }}
              dragging={draggedAccountKey === String(getAcctKey(acct))}
              dragTarget={dragTargetAccountKey === String(getAcctKey(acct))}
              onDragStart={(event) => {
                const key = String(getAcctKey(acct));
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", key);
                setDraggedAccountKey(key);
                setDragTargetAccountKey(key);
              }}
              onDragEnter={(event) => {
                event.preventDefault();
                if (draggedAccountKey) setDragTargetAccountKey(String(getAcctKey(acct)));
              }}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
              }}
              onDrop={(event) => {
                event.preventDefault();
                dropAccountCard(String(getAcctKey(acct)));
              }}
              onDragEnd={finishAccountCardDrag}
              onConnectionAction={(event) => {
                event.stopPropagation();
                const key = encodeURIComponent(String(getAcctKey(acct)));
                navigate(`/dashboard/settings?tab=integrations&integration=plaid&account=${key}`);
              }}
            />
          ))}
        </div>
      </div>

      {activeTab === "handled" ? (
        <div className="mt-2 text-xs text-slate-400">
          <span>
            {autoPostStatus?.auto_post_to_quickbooks === true ? "Handled transactions post after their scheduled review window. Technical blockers stay visible." : "Auto-post is off. Handled transactions remain in Bizzi."}
            {admissionNotice(autoPostStatus) ? <span role="status" className="ml-2 text-amber-200">{admissionNotice(autoPostStatus)}</span> : null}
          </span>
        </div>
      ) : null}
      {activeTab === "posted" ? (
        <div className="mt-2 text-xs text-slate-400">
          These transactions have been posted to QuickBooks by Bizzi (read-only).
        </div>
      ) : null}
      {activeTab === "matched" ? (
        <div className="mt-2 text-xs text-slate-400">
          These transactions were matched to existing QuickBooks records or internal payment pairs. Bizzi did not create new income.
        </div>
      ) : null}

      <div className="mt-4 mb-2 flex min-w-0 flex-wrap items-center gap-2 text-xs sm:text-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
          {/** Ensure uniform sizing across all tab buttons */}
          {TABS.map((tab) => {
            const active = tab.key === activeTab;
            const Icon = tab.icon;
            const count = displayedTabCounts?.[tab.key];
            const hasCount = count !== null && count !== undefined;
            return (
              <button
                key={tab.key}
                onClick={() => {
                  setActiveTab(tab.key);
                  setSelectedIds(new Set());
                }}
                className={`min-w-0 rounded-full border px-3 py-1.5 text-center transition sm:px-3.5 ${
                  active
                    ? "bg-[var(--panel)] text-emerald-300 border-[var(--accent-line)] shadow-[0_0_0_1px_rgba(16,185,129,0.25)]"
                    : "text-slate-200 border-white/10 hover:bg-[var(--panel)] hover:border-[var(--accent-line)]"
                }`}
              >
                <span className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap">
                  <Icon className={`h-3.5 w-3.5 ${active ? "text-emerald-300" : "text-slate-400"}`} strokeWidth={2} />
                  {hasCount ? (
                    <span className={`tabular-nums ${active ? "text-emerald-200" : "text-slate-300"}`}>
                      {count}
                    </span>
                  ) : null}
                  <span>{tab.label}</span>
                </span>
              </button>
            );
          })}
          {!usingDemo ? (
            <>
              <button
                type="button"
                disabled={rulesButtonDisabled}
                onClick={
                  rulesButtonDisabled
                    ? undefined
                    : () => {
                        try {
                          navigate("/dashboard/accounting/rules");
                        } catch {
                          window.location.href = "/dashboard/accounting/rules";
                        }
                      }
                }
                className={`min-w-0 rounded-full border border-white/10 px-3 py-1.5 text-center text-slate-200 transition sm:px-3.5 ${
                  rulesButtonDisabled
                    ? "cursor-not-allowed opacity-60"
                    : "hover:border-[var(--accent-line)] hover:bg-[var(--panel)]"
                }`}
                title={rulesButtonDisabled ? "Rules will be available soon" : undefined}
              >
                Rules
              </button>
              <button
                type="button"
                disabled={connectionReadOnly || adminView.active || savingAutoPost || loadingAutoPost || typeof autoPostStatus?.auto_post_to_quickbooks !== "boolean"}
                onClick={handleToggleAutoPost}
                role="switch"
                aria-checked={autoPostStatus?.auto_post_to_quickbooks === true}
                aria-label={`Auto-post · ${autoPostStatus?.auto_post_to_quickbooks === true ? "On" : "Off"}`}
                className={`group inline-flex min-w-[142px] items-center justify-between gap-2 rounded-full border px-2.5 py-1.5 text-left text-xs font-semibold shadow-[inset_0_1px_0_rgba(255,255,255,0.04),0_10px_24px_rgba(0,0,0,0.24)] transition sm:min-w-[154px] sm:px-3 ${
                  autoPostStatus?.auto_post_to_quickbooks === true
                    ? "border-emerald-300/45 bg-emerald-400/[0.12] text-emerald-50 hover:border-emerald-200/65 hover:bg-emerald-400/[0.16]"
                    : "border-white/12 bg-white/[0.035] text-slate-200 hover:border-white/22 hover:bg-white/[0.06]"
                } ${adminView.active || savingAutoPost || loadingAutoPost ? "cursor-not-allowed opacity-60" : ""}`}
                title={
                  adminView.active
                    ? "Auto-post settings remain unavailable in Admin Bookkeeping Access."
                    : autoPostStatus?.auto_post_to_quickbooks === true
                    ? "Eligible handled transactions can post to QuickBooks after the grace period."
                    : "Handled transactions will not be automatically posted to QuickBooks."
                }
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="whitespace-nowrap text-slate-100">Auto-post</span>
                  <span
                    className={`whitespace-nowrap text-[11px] ${
                      autoPostStatus?.auto_post_to_quickbooks === true ? "text-emerald-200" : "text-slate-400"
                    }`}
                  >
                    {autoPostStatus?.auto_post_to_quickbooks === true ? "On" : "Off"}
                  </span>
                </span>
                <span
                  aria-hidden="true"
                  className={`relative h-5 w-9 shrink-0 rounded-full border transition ${
                    autoPostStatus?.auto_post_to_quickbooks === true
                      ? "border-emerald-300/50 bg-emerald-300/25"
                      : "border-white/12 bg-black/30"
                  }`}
                >
                  <span
                    className={`absolute top-1/2 h-4 w-4 -translate-y-1/2 rounded-full shadow-[0_3px_10px_rgba(0,0,0,0.45)] transition-all ${
                      autoPostStatus?.auto_post_to_quickbooks === true
                        ? "left-[17px] bg-emerald-200"
                        : "left-[2px] bg-slate-400"
                    }`}
                  />
                </span>
              </button>
            </>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-xs sm:text-sm mb-2 text-slate-300">
        <label className="flex items-center gap-2">
          <span className="text-slate-400">Date</span>
          <DateRangeFilter value={dateRange} onChange={setDateRange} />
        </label>
        <label className="flex items-center gap-2">
          <span className="text-slate-400">Rows</span>
          <Select value={rowsPerPage} onChange={(v) => setRowsPerPage(Number(v))} options={PAGE_SIZE_OPTIONS} />
        </label>
      </div>

      {selectedIds.size > 0 && bulkAction && (
        <div
          className="mb-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs sm:text-sm text-slate-200"
          style={{ background: PANEL_BG, borderColor: PANEL_BORDER }}
        >
          <div className="flex min-w-0 flex-col sm:flex-row sm:items-center gap-1 sm:gap-3 text-[12px] text-slate-300">
            <span className="font-semibold text-slate-100">Selected: {selectedIds.size} {selectedIds.size === 1 ? "transaction" : "transactions"}</span>
            {selectedTransactions[0] ? (
              <span className="min-w-0 truncate text-slate-400">
                {selectedTransactions[0].description || selectedTransactions[0].vendor} • {selectedTransactions[0].vendor || "—"} •{" "}
                {Number(selectedTransactions[0].amount || 0) < 0 ? "-" : "+"}${Math.abs(Number(selectedTransactions[0].amount || 0)).toFixed(2)}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {bulkAction === "approve" ? <div className="w-[230px] max-w-full">
              <CoaDropdown
                value={bulkAccountId}
                accounts={groupedChartAccounts}
                onChange={setBulkAccountId}
                onCreateAccount={canRunAI && !usingDemo ? handleCreateQboAccount : null}
                onCreatedAccountSelect={(account) => {
                  injectChartAccount(account);
                  setBulkAccountId(String(account.id));
                }}
                accountTypes={qboAccountTypes}
                status="needs_review"
                disabled={!canBookkeepingWrite || !coaReady}
              />
            </div> : null}
            <div
              className="inline-flex min-h-[34px] max-w-[220px] items-center rounded-full border border-white/10 bg-black/20 px-3 text-xs font-medium text-slate-300"
              title={selectedVendorLabel}
            >
              <span className="truncate">{selectedVendorLabel}</span>
            </div>
            <button
              onClick={bulkAction === "approve" ? handleBulkApprove : openBulkPostConfirmation}
              disabled={(bulkAction === "approve" ? (!canBookkeepingWrite || !coaReady) : !canRunAI) || bulkPosting || (bulkAction === "approve" && !bulkAccountId)}
              className="inline-flex items-center justify-center rounded-full bg-emerald-500 px-3 py-1 text-xs font-medium text-slate-950 hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {bulkAction === "approve" ? "Approve Selected" : "Post Selected"}
            </button>
          </div>
        </div>
      )}

      {!usingDemo && autoPostReadError?.scope === autoPostReadScope ? <div role="status" className="mb-3 text-sm text-slate-400">
        Auto-post status couldn't refresh. Your setting hasn't been changed.
        <button type="button" onClick={loadAutoPostStatus} className="ml-3 underline">Retry status</button>
      </div> : null}

      {!usingDemo && coaError ? <div role="status" className="mb-3 text-sm text-slate-400">
        {coaError}
        <button type="button" onClick={reloadCoa} className="ml-3 underline">Retry categories</button>
      </div> : null}

      {!usingDemo ? <ProcessingProgressNotice key={`${businessId}:${accountFilter}`} run={runProgress.run} error={runProgress.error}
        onRefresh={async () => {
          await refreshProcessingFeed({ reloadAccounts, reloadCounts: loadTabCounts, reloadTransactions });
          setLastSyncAt(new Date().toISOString());
        }} /> : null}
      {!runProgress.run && categorizationMessage ? <p role="status" className="mb-2 text-xs text-slate-400">{categorizationMessage}</p> : null}

      <div className="flex items-center gap-2 text-xs text-white/45">
        {lastSyncAt ? <span>Updated {new Date(lastSyncAt).toLocaleString()}</span> : null}
        <ModuleDataStatus state={moduleState} onRetry={() => reloadTransactions()} />
      </div>
      <AnimatePresence initial={false}>
        <motion.div
          key={`${activeTab}:${dateRange}:${rowsPerPage}:${accountFilter || "all"}`}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -8 }}
          transition={{ duration: 0.22, ease: [0.22, 0.1, 0.25, 1] }}
        >
          {plaidNeverConnected ? (
            <div className="mt-10 flex flex-col items-center justify-center gap-3 text-center text-slate-300">
              <p className="text-sm font-medium text-slate-100">Connect Plaid to view your transactions.</p>
              <p className="max-w-md text-xs text-slate-400">
                Link your bank or credit accounts so Bizzi can pull transactions into Books Review.
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="rounded-full bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                  onClick={() => navigate("/dashboard/settings?tab=integrations")}
                >
                  Connect Plaid
                </button>
              </div>
            </div>
          ) : !usingDemo && transactionLoadError && moduleState === "error_without_cache" ? (
            <div className="mt-10 flex flex-col items-center justify-center gap-3 text-center text-slate-300">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-rose-500/10 text-rose-300">!</div>
              <p className="text-sm font-medium text-slate-100">Transactions couldn't load.</p>
              <p className="max-w-md text-xs text-slate-400">
                {transactionLoadError.message || "Try again to fetch the latest rows for this account."}
              </p>
              <button
                type="button"
                onClick={() => reloadTransactions({ showBackgroundRefresh: false })}
                className="rounded-full border border-white/10 px-4 py-2 text-xs font-semibold text-slate-100 transition hover:border-[var(--accent-line)] hover:bg-[var(--panel)]"
              >
                Retry
              </button>
            </div>
          ) : !usingDemo && showLoadingState ? (
            <div className="mt-10 flex flex-col items-center justify-center gap-2 text-center text-slate-300">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-400">
                <div className="flex gap-[6px]">
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400 animate-dot-bounce" style={{ animationDelay: "0ms" }} />
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400 animate-dot-bounce" style={{ animationDelay: "120ms" }} />
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400 animate-dot-bounce" style={{ animationDelay: "240ms" }} />
                </div>
              </div>
              <p className="text-sm font-medium text-slate-100">
                {categorizationMessage ? "Preparing category suggestions..." : "Loading transactions..."}
              </p>
              <p className="max-w-md text-xs text-slate-400">
                {categorizationMessage || "Fetching the latest for this account."}
              </p>
            </div>
          ) : (!usingDemo && isEmpty && !hasAnyPending) ? (
            activeTab === "posted" ? (
              <div className="mt-10 flex flex-col items-center justify-center gap-2 text-center text-slate-300">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-400">⟳</div>
                <p className="text-sm font-medium text-slate-100">No posted transactions yet.</p>
                <p className="max-w-md text-xs text-slate-400">Transactions will appear here after Bizzi posts them to QuickBooks.</p>
              </div>
            ) : isHandledTab ? (
              <div className="mt-10 flex flex-col items-center justify-center gap-2 text-center text-slate-300">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-400">✓</div>
                <p className="text-sm font-medium text-slate-100">Bizzi will automatically approve transactions for you.</p>
                <p className="max-w-md text-xs text-slate-400">
                  Handled items will appear here as they’re prepared for posting to QuickBooks.
                </p>
              </div>
            ) : (
              <div className="mt-10 flex flex-col items-center justify-center gap-2 text-center text-slate-300">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-400">✓</div>
                <p className="text-sm font-medium text-slate-100">No items to review for this account.</p>
                <p className="max-w-md text-xs text-slate-400">
                  {selectedAccount?.connection_state === "disconnected"
                    ? "This account is disconnected. Historical transactions remain available; reconnect it in Settings to resume new transaction syncing."
                    : selectedAccount?.connection_state === "closed_historical"
                      ? "This is a closed historical account. Its imported transactions remain available."
                      : "Try another account or refresh to check for newly synced transactions."}
                </p>
              </div>
            )
          ) : (
            <BookkeepingFeed
              transactions={feedRows}
              selectedIds={selectedIds}
              allSelected={allVisibleSelected}
              toggleSelectAll={toggleSelectAll}
              toggleRow={toggleRow}
              selectableIds={selectableIdSet}
              onApprove={handleApprove}
              activeFeed={activeTab}
              approvingTransactionIds={pendingApprovalIds}
              onUndo={handleUndo}
              onExclude={handleExclude}
              excludingTransactionIds={excludingTransactionIds}
              onRestoreExcluded={handleRestoreExcluded}
              onManualPost={handleManualPostTransaction}
              onRejectCcPayment={handleRejectCreditCardPayment}
              onMarkCcPayment={handleMarkCreditCardPayment}
              onConfirmCcPaymentMatch={handleConfirmCreditCardPaymentMatch}
              onConfirmLoanPaymentSplit={handleConfirmLoanPaymentSplit}
              onConfirmSplitTransaction={handleConfirmSplitTransaction}
              onTreatLoanPaymentAsRegular={handleTreatLoanPaymentAsRegular}
              onInspectIncomingDepositMatch={handleInspectIncomingDepositMatch}
              onConfirmIncomingDepositMatch={handleConfirmIncomingDepositMatch}
              onRejectIncomingDepositMatch={handleRejectIncomingDepositMatch}
              onUndoIncomingDepositMatch={handleUndoIncomingDepositMatch}
              onRecordIncomingDepositAsNewIncome={handleRecordIncomingDepositAsNewIncome}
              onResolutionChange={handleResolutionChange}
              incomingDepositMatchActionState={incomingDepositMatchActionState}
              ccPaymentActionState={{
                ...Object.fromEntries(
                  transactions
                    .filter((txn) => txn.cc_payment_match_error)
                    .map((txn) => [txn.id, { error: txn.cc_payment_match_error }])
                ),
                ...ccPaymentActionState,
              }}
              postingTransactionIds={new Set([...postingTransactionIds, ...undoingTransactionIds])}
              accounts={groupedChartAccounts}
              categorizationDisabled={!coaReady}
              ccPaymentAccounts={ccPaymentAccounts}
              ccPaymentAccountsLoaded={ccPaymentAccountsLoaded}
              loadingCcPaymentAccounts={loadingCcPaymentAccounts}
              ccPaymentAccountsError={ccPaymentAccountsError}
              onRetryCcPaymentAccounts={loadCreditCardPaymentAccounts}
              onAccountChange={handleAccountChange}
              onCreateAccount={canRunAI && !usingDemo ? handleCreateQboAccount : null}
              onCreatedAccountSelect={handleCreatedAccountSelect}
              accountTypes={qboAccountTypes}
              page={page}
              pageCount={pageCount}
              pageSize={rowsPerPage}
              totalCount={totalCount}
              onPageChange={(next) => setPage(next)}
              panelBg={PANEL_BG}
              panelBorder={PANEL_BORDER}
              readOnly={connectionReadOnly || (adminView.active && !adminView.bookkeepingAccess) || (!adminView.active && !canRunAI)}
              showQboSchedule={isHandledTab}
              allowCreditCardPaymentUndo={isHandledTab || isMatchedTab}
              allowIncomingDepositUndo={isMatchedTab}
              allowExclude={["needs_review", "handled", "pending"].includes(activeTab)}
              showRestoreExcluded={isExcludedTab}
              allowedResolutionIds={adminView.bookkeepingAccess ? ["categorize_new", "match_existing_qbo", "match_credit_card_payment", "split_transaction", "merchant_refund", "credit_card_statement_credit", "credit_card_credit_other"] : null}
              adminBookkeepingAccess={!connectionReadOnly && adminView.bookkeepingAccess === true}
              onResolvePending={adminView.active && adminView.bookkeepingAccess && adminView.staffRole === "owner_admin" ? handlePendingResolution : undefined}
            />
          )}
        </motion.div>
      </AnimatePresence>
          </>
        )}
      </BillingGate>
      {typeof document !== "undefined"
        ? createPortal(
            <AnimatePresence>
              {bulkPostDialog ? (
                <motion.div className="bizzy-modal-main-backdrop fixed inset-0 z-[10000] flex items-center justify-center px-4 py-6" role="dialog" aria-modal="true" aria-labelledby="bulk-post-title" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                  <button type="button" aria-label="Close bulk posting dialog" className="absolute inset-0 bg-black/72 backdrop-blur-[3px]" onClick={() => !bulkPosting && (bulkPostDialog.type === "results" ? closeBulkReview() : setBulkPostDialog(null))} />
                  <motion.div className="relative max-h-[calc(100vh-3rem)] w-full max-w-[560px] overflow-y-auto rounded-2xl border border-emerald-300/25 bg-[#111312] p-5 text-slate-100 shadow-2xl" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 10 }}>
                    {bulkPostDialog.type === "confirm" && bulkPostSummary ? (
                      <>
                        <h2 id="bulk-post-title" className="text-base font-semibold text-white">Post {bulkPostSummary.count} transactions to QuickBooks?</h2>
                        <p className="mt-2 text-sm text-slate-300">Each transaction will be posted independently using its own account, vendor, source identity, and duplicate checks.</p>
                        <div className="mt-4 grid grid-cols-[120px_1fr] gap-2 rounded-xl border border-white/10 bg-white/[0.035] p-3 text-sm">
                          <span className="text-slate-500">Vendor</span><span>{bulkPostSummary.vendor}</span>
                          <span className="text-slate-500">Account</span><span>{bulkPostSummary.account}</span>
                          <span className="text-slate-500">Transactions</span><span>{bulkPostSummary.count}</span>
                          {bulkPostSummary.totalExpenses > 0 ? <><span className="text-slate-500">Total expenses</span><span>${bulkPostSummary.totalExpenses.toFixed(2)}</span></> : null}
                          {bulkPostSummary.totalDeposits > 0 ? <><span className="text-slate-500">Total deposits</span><span>${bulkPostSummary.totalDeposits.toFixed(2)}</span></> : null}
                        </div>
                        <div className="mt-5 flex justify-end gap-2">
                          <button type="button" onClick={() => setBulkPostDialog(null)} className="rounded-full border border-white/12 px-4 py-2 text-sm font-semibold">Cancel</button>
                          <button type="button" onClick={runBulkPost} disabled={bulkPosting} className="rounded-full bg-emerald-300 px-4 py-2 text-sm font-semibold text-[#06100c] disabled:opacity-50">Post {bulkPostSummary.count} transactions</button>
                        </div>
                      </>
                    ) : ["progress", "posting"].includes(bulkPostDialog.type) ? (
                      <>
                        <div className="flex items-start gap-3">
                          <motion.div
                            className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-emerald-300/30 bg-emerald-300/[0.08]"
                            animate={{ boxShadow: ["0 0 0 0 rgba(52,211,153,0.08)", "0 0 0 9px rgba(52,211,153,0)", "0 0 0 0 rgba(52,211,153,0)"] }}
                            transition={{ duration: 1.8, repeat: Infinity, ease: "easeOut" }}
                          >
                            <span className="h-5 w-5 animate-spin rounded-full border-2 border-emerald-200/25 border-r-emerald-300 border-t-emerald-300" />
                          </motion.div>
                          <div>
                            <h2 id="bulk-post-title" className="text-base font-semibold text-white">{bulkPostDialog.type === "posting" ? "Posting to QuickBooks" : "Checking QuickBooks matches"}</h2>
                            <p className="mt-1 text-sm leading-5 text-slate-300">{bulkPostDialog.type === "posting" ? `Securely posting ${bulkPostDialog.transactions?.length || 0} ${bulkPostDialog.transactions?.length === 1 ? "transaction" : "transactions"}. This may take a few moments.` : `${bulkPostDialog.progressItems?.filter((item) => item.complete).length || 0} of ${bulkPostDialog.transactions?.length || 0} checked · up to three checks running at a time.`}</p>
                          </div>
                        </div>
                        <div className="mt-5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
                          <motion.div className="h-full w-2/5 rounded-full bg-gradient-to-r from-emerald-500 via-emerald-200 to-emerald-500" animate={{ x: ["-110%", "250%"] }} transition={{ duration: 1.35, repeat: Infinity, ease: "easeInOut" }} />
                        </div>
                        <div className="mt-4 space-y-2">{(bulkPostDialog.progressItems || (bulkPostDialog.transactions || []).map((transaction) => ({ transaction, stage: "Processing", complete: false }))).map((item, index) => <motion.div key={item.transaction.id} className="flex items-center gap-3 rounded-lg border border-white/10 bg-white/[0.025] p-3 text-sm" initial={{ opacity: 0, y: 5 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: index * 0.06 }}><span className="relative flex h-2.5 w-2.5 shrink-0">{item.complete ? <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-300" /> : <><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-300 opacity-35" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-300" /></>}</span><span className="min-w-0 flex-1 truncate">{item.transaction.vendor || item.transaction.description}</span><span className={`text-xs ${item.complete ? "text-emerald-200/80" : "text-slate-500"}`}>{item.stage}</span></motion.div>)}</div>
                        <p className="mt-4 text-center text-xs text-slate-500">Keep this window open while Bizzi confirms each QuickBooks receipt.</p>
                      </>
                    ) : (
                      <>
                        <h2 id="bulk-post-title" className="text-base font-semibold text-white">{bulkPostResults.some((entry) => entry.status === "duplicate") ? "Review possible QuickBooks matches" : "QuickBooks posting results"}</h2>
                        <div className="mt-3 grid grid-cols-3 gap-2 text-center text-sm">
                          <div className="rounded-lg border border-emerald-300/20 bg-emerald-300/[0.07] p-3"><strong className="block text-lg">{bulkPostResults.filter((r) => ["posted", "linked", "already_posted"].includes(r.status)).length}</strong>complete</div>
                          <div className="rounded-lg border border-amber-300/20 bg-amber-300/[0.07] p-3"><strong className="block text-lg">{bulkPostResults.filter((r) => r.status === "duplicate").length}</strong>need review</div>
                          <div className="rounded-lg border border-rose-300/20 bg-rose-300/[0.07] p-3"><strong className="block text-lg">{bulkPostResults.filter((r) => r.status === "failed").length}</strong>could not post</div>
                        </div>
                        <div className="mt-4 space-y-2">
                          {bulkPostResults.map((entry) => {
                            const candidate = entry.challenge?.candidates?.[0] || null;
                            const amount = Math.abs(Number(entry.transaction.amount || 0)).toFixed(2);
                            return <div key={entry.transaction.id} className="rounded-lg border border-white/10 p-3 text-sm">
                              <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                  <div className="truncate font-medium">{entry.transaction.vendor || entry.transaction.description}</div>
                                  <div className="mt-1 text-xs text-slate-400">{entry.transaction.date} · ${amount} · {entry.transaction.currentAccount || entry.transaction.accountName || "Source account"} → {entry.transaction.glAccountName || entry.transaction.final_qbo_account_name || "Selected account"}</div>
                                  {candidate ? <div className="mt-2 rounded-md border border-amber-300/15 bg-amber-300/[0.05] p-2 text-xs text-slate-300">Possible match: {candidate.txn_date} · ${Math.abs(Number(candidate.amount || 0)).toFixed(2)} · {candidate.qbo_txn_type} #{candidate.qbo_txn_id}</div> : null}
                                  {!candidate ? <div className="text-xs text-slate-400">{["posted", "linked", "already_posted"].includes(entry.status) ? "Completed" : entry.error?.message || "Could not be posted"}</div> : null}
                                </div>
                                {entry.status === "failed" ? <button type="button" onClick={() => reviewBulkFailure(entry)} className="shrink-0 rounded-full border border-white/15 px-3 py-1.5 text-xs font-semibold">Review</button> : null}
                              </div>
                              {entry.status === "duplicate" ? <div className="mt-3 flex flex-wrap justify-end gap-2">
                                <button type="button" disabled={bulkPosting || !candidate?.qbo_txn_id} onClick={() => resolveBulkDuplicateEntries([entry], "link")} className="rounded-full border border-white/15 px-3 py-1.5 text-xs font-semibold disabled:opacity-45">Link existing</button>
                                <button type="button" disabled={bulkPosting} onClick={() => resolveBulkDuplicateEntries([entry], "post")} className="rounded-full bg-amber-300 px-3 py-1.5 text-xs font-semibold text-[#171006] disabled:opacity-45">Post separately</button>
                              </div> : null}
                            </div>;
                          })}
                        </div>
                        <div className="mt-5 flex flex-wrap justify-end gap-2">
                          <button type="button" disabled={bulkPosting} onClick={closeBulkReview} className="rounded-full border border-white/12 px-4 py-2 text-sm font-semibold">Cancel</button>
                          {bulkPostResults.some((entry) => entry.status === "duplicate") ? <button type="button" disabled={bulkPosting} onClick={() => resolveBulkDuplicateEntries(bulkPostResults.filter((entry) => entry.status === "duplicate"), "post")} className="rounded-full bg-amber-300 px-4 py-2 text-sm font-semibold text-[#171006] disabled:opacity-45">These are separate charges — post all {bulkPostResults.filter((entry) => entry.status === "duplicate").length}</button> : null}
                        </div>
                      </>
                    )}
                  </motion.div>
                </motion.div>
              ) : null}
            </AnimatePresence>, document.body)
        : null}
      {typeof document !== "undefined"
        ? createPortal(
            <AnimatePresence>
              {incomingDepositUndoTxn ? (
                <motion.div
                  className="bizzy-modal-main-backdrop fixed inset-0 z-[10000] flex items-center justify-center overflow-hidden overscroll-none px-4 py-6"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="incoming-deposit-undo-title"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18, ease: [0.22, 0.1, 0.25, 1] }}
                >
                  <motion.button
                    type="button"
                    aria-label="Cancel undo match"
                    className="absolute inset-0 bg-black/72 backdrop-blur-[3px]"
                    onClick={() => setIncomingDepositUndoTxn(null)}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.18 }}
                  />
                  <motion.div
                    className="relative w-full max-w-[520px] rounded-2xl border p-5 text-slate-100 shadow-[0_28px_90px_rgba(0,0,0,0.68),inset_0_1px_0_rgba(255,255,255,0.04)]"
                    style={{ background: "rgba(17,19,18,0.97)", borderColor: "rgba(251,191,36,0.30)" }}
                    initial={{ opacity: 0, y: 18, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 12, scale: 0.98 }}
                    transition={{ duration: 0.22, ease: [0.16, 0.84, 0.44, 1] }}
                  >
                    <div className="flex items-start gap-3">
                      <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-amber-300/35 bg-amber-400/[0.12] text-amber-100">
                        <CircleAlert className="h-4 w-4" strokeWidth={2} />
                      </div>
                      <div className="min-w-0">
                        <h2 id="incoming-deposit-undo-title" className="text-base font-semibold text-white">
                          Undo this QuickBooks match?
                        </h2>
                        <p className="mt-2 text-sm leading-6 text-slate-300">
                          Bizzi will return this transaction to protected match review. Nothing will be changed in QuickBooks and no income will be posted.
                        </p>
                      </div>
                    </div>

                    <div className="mt-4 rounded-xl border border-white/10 bg-white/[0.035] p-3 text-sm">
                      <div className="grid grid-cols-[92px_1fr] gap-x-3 gap-y-2">
                        <span className="text-slate-500">Date</span>
                        <span className="text-slate-200">{incomingDepositUndoTxn.date}</span>
                        <span className="text-slate-500">Transaction</span>
                        <span className="min-w-0 truncate text-slate-200">{incomingDepositUndoTxn.description}</span>
                        <span className="text-slate-500">Amount</span>
                        <span className={incomingDepositUndoTxn.amount?.startsWith("-") ? "text-rose-300" : "text-emerald-300"}>
                          {incomingDepositUndoTxn.amount}
                        </span>
                      </div>
                    </div>

                    <div className="mt-5 flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setIncomingDepositUndoTxn(null)}
                        className="rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-sm font-semibold text-slate-200 transition hover:bg-white/[0.08]"
                      >
                        Keep match
                      </button>
                      <button
                        type="button"
                        onClick={confirmUndoIncomingDepositMatch}
                        className="rounded-full border border-amber-200/40 bg-amber-300 px-4 py-2 text-sm font-semibold text-[#171006] shadow-[0_10px_24px_rgba(251,191,36,0.16)] transition hover:bg-amber-200"
                      >
                        Undo match
                      </button>
                    </div>
                  </motion.div>
                </motion.div>
              ) : null}
            </AnimatePresence>,
            document.body
          )
        : null}
      {typeof document !== "undefined"
        ? createPortal(
            <AnimatePresence>
              {manualPostTxn && manualPostSummary ? (
                <motion.div
                  className="bizzy-modal-main-backdrop fixed inset-0 z-[10000] flex items-center justify-center overflow-hidden overscroll-none px-4 py-6"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="manual-post-confirm-title"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18, ease: [0.22, 0.1, 0.25, 1] }}
                >
                  <motion.button
                    type="button"
                    aria-label="Cancel QuickBooks posting"
                    className="absolute inset-0 bg-black/72 backdrop-blur-[3px]"
                    onClick={() => setManualPostTxn(null)}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.18 }}
                  />
                  <motion.div
                    className="relative w-full max-w-[520px] rounded-2xl border p-5 text-slate-100 shadow-[0_28px_90px_rgba(0,0,0,0.68),inset_0_1px_0_rgba(255,255,255,0.04)]"
                    style={{ background: "rgba(17,19,18,0.97)", borderColor: "rgba(16,185,129,0.28)" }}
                    initial={{ opacity: 0, y: 18, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 12, scale: 0.98 }}
                    transition={{ duration: 0.22, ease: [0.16, 0.84, 0.44, 1] }}
                  >
                    <div className="flex items-start gap-3">
                      <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-emerald-300/35 bg-emerald-400/[0.12] text-emerald-200">
                        <UploadCloud className="h-4 w-4" strokeWidth={2} />
                      </div>
                      <div className="min-w-0">
                        <h2 id="manual-post-confirm-title" className="text-base font-semibold text-white">
                          Post this transaction to QuickBooks?
                        </h2>
                        <p className="mt-2 text-sm leading-6 text-slate-300">
                          Bizzi will send this handled transaction to your connected QuickBooks company now.
                        </p>
                      </div>
                    </div>

                    <div className="mt-4 rounded-xl border border-white/10 bg-white/[0.035] p-3 text-sm">
                      <div className="grid grid-cols-[92px_1fr] gap-x-3 gap-y-2">
                        <span className="text-slate-500">Date</span>
                        <span className="text-slate-200">{manualPostSummary.date}</span>
                        <span className="text-slate-500">Payee</span>
                        <span className="min-w-0 truncate text-slate-200">{manualPostSummary.description}</span>
                        <span className="text-slate-500">Amount</span>
                        <span className={manualPostSummary.amount.startsWith("-") ? "text-rose-300" : "text-emerald-300"}>
                          {manualPostSummary.amount}
                        </span>
                        <span className="text-slate-500">Resolution</span>
                        <span className="min-w-0 truncate text-slate-200">{manualPostSummary.account}</span>
                        {manualPostSummary.preview ? (
                          <>
                            <span className="text-slate-500">QBO entity</span>
                            <span className="text-slate-200">{manualPostSummary.preview.qbo_entity_type}</span>
                            <span className="text-slate-500">Source account</span>
                            <span className="min-w-0 truncate text-slate-200">
                              {manualPostSummary.preview.source_qbo_account_name || manualPostSummary.preview.source_qbo_account_id}
                            </span>
                            <span className="text-slate-500">Line GL</span>
                            <span className="min-w-0 truncate text-slate-200">
                              {manualPostSummary.preview.destination_qbo_account_name || manualPostSummary.preview.destination_qbo_account_id}
                            </span>
                          </>
                        ) : null}
                      </div>
                      {manualPostSummary.isSplit ? (
                        <div className="mt-3 border-t border-white/8 pt-3">
                          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                            {manualPostSummary.splitLines.length} split lines
                          </div>
                          <div className="space-y-1.5">
                            {manualPostSummary.splitLines.map((line, index) => (
                              <div key={line.id || `${line.qbo_account_id}-${index}`} className="flex items-center justify-between gap-4 text-xs">
                                <span className="min-w-0 truncate text-slate-300">{line.qbo_account_name || line.description || `Line ${index + 1}`}</span>
                                <span className="shrink-0 tabular-nums text-slate-100">${(Number(line.amount_minor || 0) / 100).toFixed(2)}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </div>

                    <div className="mt-5 flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setManualPostTxn(null)}
                        className="rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-sm font-semibold text-slate-200 transition hover:bg-white/[0.08]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={confirmManualPostTransaction}
                        className="rounded-full border border-emerald-200/40 bg-emerald-300 px-4 py-2 text-sm font-semibold text-[#06100c] shadow-[0_10px_24px_rgba(16,185,129,0.18)] transition hover:bg-emerald-200"
                      >
                        Post now
                      </button>
                    </div>
                  </motion.div>
                </motion.div>
              ) : null}
            </AnimatePresence>,
            document.body
          )
        : null}
      {typeof document !== "undefined"
        ? createPortal(
            <AnimatePresence>
              {manualPostResult ? (
                <motion.div
                  className="bizzy-modal-main-backdrop fixed inset-0 z-[10000] flex items-center justify-center overflow-hidden overscroll-none px-4 py-6"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="manual-post-result-title"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18, ease: [0.22, 0.1, 0.25, 1] }}
                >
                  <motion.button
                    type="button"
                    aria-label="Close posting message"
                    className="absolute inset-0 bg-black/72 backdrop-blur-[3px]"
                    onClick={() => setManualPostResult(null)}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.18 }}
                  />
                  <motion.div
                    ref={manualPostDialogRef}
                    className="relative w-full max-w-[520px] rounded-2xl border p-5 text-slate-100 shadow-[0_28px_90px_rgba(0,0,0,0.68),inset_0_1px_0_rgba(255,255,255,0.04)]"
                    style={{
                      background: "rgba(17,19,18,0.97)",
                      borderColor:
                        manualPostResult.type === "success" ? "rgba(16,185,129,0.28)" : "rgba(251,191,36,0.28)",
                    }}
                    initial={{ opacity: 0, y: 18, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 12, scale: 0.98 }}
                    transition={{ duration: 0.22, ease: [0.16, 0.84, 0.44, 1] }}
                  >
                    <div className="flex items-start gap-3">
                      <div
                        className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border ${
                          manualPostResult.type === "success"
                            ? "border-emerald-300/35 bg-emerald-400/[0.12] text-emerald-200"
                            : "border-amber-300/35 bg-amber-400/[0.12] text-amber-200"
                        }`}
                      >
                        {manualPostResult.type === "success" ? (
                          <CheckCircle2 className="h-4 w-4" strokeWidth={2} />
                        ) : (
                          <CircleAlert className="h-4 w-4" strokeWidth={2} />
                        )}
                      </div>
                      <div className="min-w-0">
                        <h2 id="manual-post-result-title" className="text-base font-semibold text-white">
                          {manualPostResult.type === "fuzzy_duplicate_confirmation" ? "Post as a separate transaction?" : manualPostResult.title}
                        </h2>
                        {manualPostResult.type === "fuzzy_duplicate" ? (
                          <p className="mt-1.5 text-sm leading-5 text-slate-300">
                            QuickBooks already has a similar {formatPostingAmount({ amount: manualPostResult.candidates?.[0]?.amount || 0 }).replace("+", "")} deposit from {new Date(`${manualPostResult.candidates?.[0]?.txn_date}T00:00:00`).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })}.
                          </p>
                        ) : manualPostResult.type === "fuzzy_duplicate_confirmation" ? (
                          <p className="mt-1.5 text-sm leading-5 text-slate-300">
                            QuickBooks will contain two {formatPostingAmount({ amount: manualPostResult.candidates?.[0]?.amount || 0 }).replace("+", "")} {duplicateEntityNoun(manualPostResult)} dated {new Date(`${manualPostResult.candidates?.[0]?.txn_date}T00:00:00`).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })}. Continue only if these are different transactions.
                          </p>
                        ) : <p className="mt-2 text-sm leading-6 text-slate-300">{manualPostResult.message}</p>}
                      </div>
                    </div>

                    {manualPostResult.detail && !["fuzzy_duplicate", "fuzzy_duplicate_confirmation"].includes(manualPostResult.type) ? (
                      <div
                        className={`mt-4 rounded-xl border px-3 py-2.5 text-sm leading-6 ${
                          manualPostResult.type === "success"
                            ? "border-emerald-300/20 bg-emerald-300/[0.07] text-emerald-50/90"
                            : "border-amber-300/24 bg-amber-300/[0.08] text-amber-50/90"
                        }`}
                      >
                        {manualPostResult.detail}
                      </div>
                    ) : null}

                    {manualPostResult.type === "credit_card_inflow_resolution" ? (() => {
                      const summary = manualPostResult.resolutionTransaction || {};
                      const shortDate = summary.date ? new Date(`${summary.date}T00:00:00`).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" }) : "Unknown";
                      return <div className="mt-4 grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 rounded-xl border border-white/10 bg-white/[0.035] p-4 text-sm">
                        <span className="text-slate-500">Transaction</span><span className="text-slate-200">{summary.display_name || manualPostResult.transaction?.description || "Credit-card credit"}</span>
                        <span className="text-slate-500">Date</span><span className="text-slate-200">{shortDate}</span>
                        <span className="text-slate-500">Amount</span><span className="text-emerald-300">{formatPostingAmount({ amount: summary.amount })}</span>
                        <span className="text-slate-500">Source</span><span className="text-slate-200">{summary.source_account_name || "Credit-card account"}</span>
                        <span className="text-slate-500">Selected account</span><span className="text-slate-200">{summary.destination_account_name || manualPostResult.transaction?.glAccountName || "Unselected"}</span>
                      </div>;
                    })() : manualPostResult.type === "fuzzy_duplicate" ? (() => {
                      const candidate = manualPostResult.candidates?.[0] || {};
                      const posting = manualPostResult.postingSummary || {};
                      const shortDate = (value) => value ? new Date(`${value}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "Unknown";
                      return <div className="mt-4 grid gap-2 sm:grid-cols-2">
                        <div className="rounded-xl border border-white/10 bg-white/[0.035] p-3">
                          <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">You’re posting</div>
                          <div className="mt-2 truncate text-sm font-semibold text-white">{posting.display_name || manualPostResult.transaction?.description || "Transaction"}</div>
                          <div className="mt-1 text-xs leading-5 text-slate-400">{shortDate(posting.date)} · {formatPostingAmount({ amount: posting.amount })}<br />{posting.destination_account_name || "Unselected"}</div>
                        </div>
                        <div className="rounded-xl border border-amber-300/20 bg-amber-300/[0.055] p-3">
                          <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-200/70">Possible QuickBooks match</div>
                          <div className="mt-2 truncate text-sm font-semibold text-white">{candidate.display_name || "QuickBooks transaction"}</div>
                          <div className="mt-1 text-xs leading-5 text-slate-400">{shortDate(candidate.txn_date)} · {formatPostingAmount({ amount: candidate.amount })}<br />{candidate.qbo_txn_type} #{candidate.qbo_txn_id}</div>
                        </div>
                        <details className="sm:col-span-2 rounded-lg border border-white/8 px-3 py-2 text-xs text-slate-400">
                          <summary className="cursor-pointer select-none font-medium text-slate-300">View QuickBooks details</summary>
                          <div className="mt-2 grid grid-cols-[90px_1fr] gap-x-2 gap-y-1.5">
                            <span>Source</span><span>{candidate.source_qbo_account_name || candidate.source_qbo_account_id || "Unknown"}</span>
                            <span>Destination</span><span>{candidate.destination_qbo_account_name || candidate.destination_qbo_account_id || "Unknown"}</span>
                            <span>Original memo</span><span className="break-words">{candidate.payee_or_memo || "Not provided"}</span>
                          </div>
                        </details>
                      </div>;
                    })() : null}

                    <div className={`mt-5 gap-2 ${manualPostResult.type === "fuzzy_duplicate" ? "grid grid-cols-1 sm:grid-cols-[auto_auto_auto] sm:justify-end" : "flex items-center justify-end"}`}>
                      {manualPostResult.type === "fuzzy_duplicate" ? (
                        <>
                          <button type="button" onClick={() => setManualPostResult(null)} className="rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-sm font-semibold text-slate-200">Cancel</button>
                          <button type="button" onClick={linkFuzzyDuplicateCandidate} disabled={!manualPostResult.candidates?.[0]?.qbo_txn_id} className="rounded-full border border-white/16 bg-white/[0.06] px-4 py-2 text-sm font-semibold text-white disabled:opacity-45">Link existing</button>
                          <button type="button" onClick={requestFuzzyPostConfirmation} className="rounded-full border border-amber-200/45 bg-amber-300 px-4 py-2 text-sm font-semibold text-[#171006]">Post separately</button>
                        </>
                      ) : null}
                      {manualPostResult.type === "fuzzy_duplicate_confirmation" ? (
                        <>
                          <button type="button" onClick={() => setManualPostResult((current) => current ? { ...current, type: "fuzzy_duplicate" } : current)} className="rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-sm font-semibold text-slate-200">Back</button>
                          <button type="button" onClick={confirmFuzzyPostAnyway} className="rounded-full border border-amber-200/45 bg-amber-300 px-4 py-2 text-sm font-semibold text-[#171006]">Post separately</button>
                        </>
                      ) : null}
                      {manualPostResult.type === "credit_card_inflow_resolution" ? (
                        <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2">
                          <button type="button" onClick={() => setManualPostResult(null)} className="rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-sm font-semibold text-slate-200">Cancel</button>
                          <button type="button" onClick={() => resolveCreditCardInflow("merchant_refund")} className="rounded-full border border-emerald-200/40 bg-emerald-300 px-4 py-2 text-sm font-semibold text-[#06100c]">Merchant refund — reduce {manualPostResult.resolutionTransaction?.destination_account_name || manualPostResult.transaction?.glAccountName || "selected account"}</button>
                          <button type="button" onClick={() => resolveCreditCardInflow("match_credit_card_payment")} className="rounded-full border border-cyan-200/30 bg-cyan-300/15 px-4 py-2 text-sm font-semibold text-cyan-100">Credit-card payment — match account</button>
                          <button type="button" onClick={() => resolveCreditCardInflow("credit_card_statement_credit")} className="rounded-full border border-white/16 bg-white/[0.06] px-4 py-2 text-sm font-semibold text-white">Cash back or statement credit</button>
                        </div>
                      ) : null}
                      {manualPostResult.type === "duplicate_check_unavailable" ? (
                        <>
                          <button
                            type="button"
                            onClick={() => setManualPostResult(null)}
                            className="rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-sm font-semibold text-slate-200 transition hover:bg-white/[0.08]"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={retryManualDuplicateCheck}
                            className="rounded-full border border-white/16 bg-white/[0.06] px-4 py-2 text-sm font-semibold text-white transition hover:bg-white/[0.1]"
                          >
                            Try duplicate check again
                          </button>
                          <button
                            type="button"
                            onClick={postWithDuplicateCheckOverride}
                            disabled={!manualPostResult.overrideToken}
                            className="rounded-full border border-amber-200/45 bg-amber-300 px-4 py-2 text-sm font-semibold text-[#171006] transition hover:bg-amber-200 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            Post anyway
                          </button>
                        </>
                      ) : null}
                      {manualPostResult.type === "mapping" ? (
                        <button
                          type="button"
                          onClick={() => setManualPostResult(null)}
                          className="rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-sm font-semibold text-slate-200 transition hover:bg-white/[0.08]"
                        >
                          Close
                        </button>
                      ) : null}
                      {!['duplicate_check_unavailable', 'fuzzy_duplicate', 'fuzzy_duplicate_confirmation', 'credit_card_inflow_resolution'].includes(manualPostResult.type) ? <button
                        type="button"
                        onClick={handleManualPostResultPrimary}
                        className="rounded-full border border-emerald-200/40 bg-emerald-300 px-4 py-2 text-sm font-semibold text-[#06100c] shadow-[0_10px_24px_rgba(16,185,129,0.18)] transition hover:bg-emerald-200"
                      >
                        {manualPostResult.primaryLabel || "Close"}
                      </button> : null}
                    </div>
                  </motion.div>
                </motion.div>
              ) : null}
            </AnimatePresence>,
            document.body
          )
        : null}
      {typeof document !== "undefined"
        ? createPortal(
            <AnimatePresence>
              {autoPostConfirmOpen ? (
                <motion.div
                  className="bizzy-modal-main-backdrop fixed inset-0 z-[10000] flex items-center justify-center overflow-hidden overscroll-none px-4 py-6"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="auto-post-confirm-title"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18, ease: [0.22, 0.1, 0.25, 1] }}
                >
                  <motion.button
                    type="button"
                    aria-label="Cancel Auto-post confirmation"
                    className="absolute inset-0 bg-black/72 backdrop-blur-[3px]"
                    onClick={() => {
                      if (!savingAutoPost) setAutoPostConfirmOpen(false);
                    }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.18 }}
                  />
                  <motion.div
                    className="relative w-full max-w-[520px] rounded-2xl border p-5 text-slate-100 shadow-[0_28px_90px_rgba(0,0,0,0.68),inset_0_1px_0_rgba(255,255,255,0.04)]"
                    style={{ background: "rgba(17,19,18,0.96)", borderColor: "rgba(16,185,129,0.28)" }}
                    initial={{ opacity: 0, y: 18, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 12, scale: 0.98 }}
                    transition={{ duration: 0.22, ease: [0.16, 0.84, 0.44, 1] }}
                  >
                    <div className="flex items-start gap-3">
                      <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-emerald-300/35 bg-emerald-400/[0.12] text-emerald-200">
                        <UploadCloud className="h-4 w-4" strokeWidth={2} />
                      </div>
                      <div className="min-w-0">
                        <h2 id="auto-post-confirm-title" className="text-base font-semibold text-white">
                          Turn on automatic QuickBooks posting?
                        </h2>
                        <p className="mt-2 text-sm leading-6 text-slate-300">
                          Handled transactions authorize posting. Eligible existing Handled transactions will receive a future posting schedule.
                        </p>
                      </div>
                    </div>

                    <div className="mt-4 rounded-xl border border-emerald-300/24 bg-emerald-300/[0.08] px-3 py-2.5 text-sm leading-5 text-emerald-50/88">
                      The review window is {autoPostStatus?.posting_grace_hours || 24} hours. Existing valid schedules stay unchanged; technical blockers remain protected. Nothing posts in this request.
                    </div>

                    <label className="mt-4 block text-sm text-slate-300">
                      Optional starting date
                      <input type="date" value={autoPostScopeDate} disabled={loadingAdmissionPreview||savingAutoPost}
                        onChange={event=>{setAutoPostScopeDate(event.target.value);setAutoPostAdmissionPreview(null);setAdmissionPreviewError("");}}
                        className="ml-3 rounded border border-white/15 bg-black/30 px-2 py-1" />
                    </label>
                    {autoPostScopeDate ? <div className="mt-3 text-sm text-slate-300">
                      <button type="button" disabled={loadingAdmissionPreview||savingAutoPost} onClick={previewAdmissionScope} className="rounded border border-white/15 px-3 py-1">
                        {loadingAdmissionPreview?"Checking…":"Preview scheduling"}
                      </button>
                      {autoPostAdmissionPreview ? <p className="mt-2">{autoPostAdmissionPreview.eligible} eligible; {autoPostAdmissionPreview.technically_blocked} blocked. Confirming saves this date and scheduling together.</p> : null}
                    </div> : null}
                    {admissionPreviewError ? <p role="status" className="mt-2 text-sm text-amber-200">{admissionPreviewError}</p> : null}

                    <div className="mt-5 flex items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={savingAutoPost}
                        onClick={() => setAutoPostConfirmOpen(false)}
                        className="rounded-full border border-white/12 bg-white/[0.04] px-4 py-2 text-sm font-semibold text-slate-200 transition hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={savingAutoPost||loadingAdmissionPreview||Boolean(autoPostScopeDate&&!autoPostAdmissionPreview)}
                        onClick={confirmEnableAutoPost}
                        className="rounded-full border border-emerald-200/40 bg-emerald-300 px-4 py-2 text-sm font-semibold text-[#06100c] shadow-[0_10px_24px_rgba(16,185,129,0.18)] transition hover:bg-emerald-200 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {savingAutoPost ? "Saving..." : autoPostStatus?.auto_post_to_quickbooks === true ? "Save scope" : "Turn on Auto-post"}
                      </button>
                    </div>
                  </motion.div>
                </motion.div>
              ) : null}
            </AnimatePresence>,
            document.body
          )
        : null}
      <ClarificationModal
        open={clarOpen}
        onClose={() => {
          setClarOpen(false);
          loadClarifications();
        }}
        requests={clarRequests}
        businessId={businessId}
        onSubmitted={async () => {
          await loadClarifications();
        }}
      />
    </div>
  );
}

export default function ScopedBookkeepingCleanup() {
  const { businessId, currentBusiness } = useBusiness();
  const adminView = useAdminView();
  const scope = adminView.active ? adminView.businessId : businessId || currentBusiness?.id || localStorage.getItem('currentBusinessId');
  return <BookkeepingCleanup key={`${moduleSessionIdentity()}:${scope}:${adminView.active}:${adminView.readOnly}`} />;
}

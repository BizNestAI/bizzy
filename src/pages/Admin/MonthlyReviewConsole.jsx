import { pendingResolutionRequestKey } from "../../services/bookkeeping/pendingResolutionRequest.js";
import { isExpenseRefundSelection } from "../../services/bookkeeping/expenseRefundTreatment.js";
import { refreshPendingResolutionFeeds } from "../../services/bookkeeping/pendingResolutionFeedRefresh.js";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { derivePostingEligibilityRecheckAvailability } from "./postingEligibilityRecheckAvailability.js";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Circle, ClipboardCheck, ExternalLink, Loader2, Lock, RefreshCcw, RotateCcw, Search, ShieldCheck } from "lucide-react";
import { safeFetch } from "../../utils/safeFetch.js";
import { getDemoData, shouldUseDemoData } from "../../services/demo/demoClient.js";
import { CoaDropdown } from "../../components/Accounting/BookkeepingFeed.jsx";
import BookkeepingTransactionMirrorTable from "../../components/Accounting/BookkeepingTransactionMirrorTable.jsx";
import ManualQuickBooksPostingWorkflow from "../../components/Accounting/ManualQuickBooksPostingWorkflow.jsx";
import { ADMIN_VIEW_RETURN_MESSAGE } from "../../services/adminViewReturn.js";
import { normalizeExpectedQboAccountCreationResult } from "../../services/bookkeeping/qboAccountCreationErrors.js";
import { deriveQboPostingLifecycle } from "../../services/bookkeeping/qboPostingLifecycle.js";
import { formatPostingFailureLabel } from "../../services/bookkeeping/postingFailureClassification.js";
import { deriveTraceReconciliationStatus } from "../../services/bookkeeping/postingTraceDisplay.js";
import {
  derivePipelineStatus,
  finalizePipelineTotals,
  summarizePipelineStatuses,
} from "../../services/bookkeeping/reconciliationPipelineStatus.js";
import {
  buildBookkeepingRowFromOperatorResponse,
  buildLocallyPatchedBookkeepingRow,
  findSourceLedgerAccount,
  patchBookkeepingFeedsAfterApprovalState,
  patchBookkeepingFeedsAfterReclassificationState,
  patchOperatorResponseApprovalInDetail,
  patchSourceLedgerTransaction,
} from "../../services/bookkeeping/bookkeepingFeedMirrorLocalState.js";
import { formatShortCalendarDate } from "../../utils/dateUtils.js";
import { buildMerchantGroupApprovalRequest, postingReviewGroupStateKey } from "../../contracts/merchantGroupApprovalContract.js";
import { buildPaymentAccountDestinationOptions } from "../../services/bookkeeping/creditCardPaymentAccountOptions.js";
import { incomingDepositLookupFailure } from "../../services/bookkeeping/incomingDepositMatchOutcome.js";
import { runMonthlyReviewTransactionRecovery } from "../../services/bookkeeping/monthlyReviewRecoveryClient.js";

const SELECT_CLASS = "rounded-xl border border-white/12 bg-[#101216] px-3 py-2 text-sm text-white outline-none [color-scheme:dark]";
const INPUT_CLASS = "rounded-xl border border-white/10 bg-[#0f1115] px-3 py-2 text-sm text-white outline-none placeholder:text-white/35 [color-scheme:dark]";

const STATUS_LABELS = {
  not_started: "Not Started",
  in_progress: "In Progress",
  ready_to_finalize: "Ready",
  finalized: "Finalized",
  reopened: "Reopened",
  pending: "Pending",
  in_review: "In Review",
  reviewed: "Reviewed",
  blocked: "Blocked",
  not_applicable: "N/A",
};

const SECTION_STATUS_OPTIONS = [
  { value: "pending", label: "Pending" },
  { value: "in_review", label: "In Review" },
  { value: "reviewed", label: "Reviewed" },
  { value: "blocked", label: "Blocked" },
  { value: "not_applicable", label: "N/A" },
];

const QUEUE_STATUS_OPTIONS = [
  { value: "all", label: "All" },
  { value: "not_started", label: "Not Started" },
  { value: "in_progress", label: "In Progress" },
  { value: "blocked", label: "Blocked" },
  { value: "ready_to_finalize", label: "Ready" },
  { value: "finalized", label: "Finalized" },
  { value: "reopened", label: "Reopened" },
];

const BOOKKEEPING_FEED_PAGE_SIZE = 25;
const QBO_PNL_DETAIL_PAGE_SIZE = 25;
const POSTING_REVIEW_DELAYED_MS = 45_000;
const QBO_PNL_RECLASSIFIABLE_TYPES = new Set(["Purchase", "Deposit", "CreditCardCharge"]);
const EXPENSE_SIDE_RECLASS_ACCOUNT_TYPES = new Set(["expense", "costofgoodssold", "otherexpense"]);
const DEPOSIT_RECLASS_ACCOUNT_TYPES = new Set(["income", "revenue", "otherincome"]);
const BOOKKEEPING_FEED_CONFIG = {
  needs_review: {
    label: "Needs Review",
    description: "Exact selected-month Books Review Needs Review population.",
  },
  handled: {
    label: "Handled in Books Review",
    description: "Exact selected-month Books Review Handled population.",
  },
  matched: {
    label: "Matched",
    description: "Transactions confirmed against existing QuickBooks activity without creating duplicates.",
  },
  pending: {
    label: "Pending Bank Transactions",
    description: "Plaid transactions waiting to settle before bookkeeping action.",
  },
};

class MonthlyReviewActionsBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error("[monthly-review.actions.render]", {
      correlation_id: this.props.correlationId || null,
      message: error?.message || "render_failed",
      component_stack: info?.componentStack || null,
    });
  }

  componentDidUpdate(previousProps) {
    if (this.state.failed && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="rounded-2xl border border-amber-300/20 bg-amber-300/[0.07] p-4 text-amber-50" role="alert">
        <div className="font-semibold">Monthly Review could not be displayed.</div>
        <p className="mt-1 text-sm text-amber-50/75">The rest of the workspace is still available. Retry this section or refresh its data.</p>
        <button type="button" onClick={() => { this.setState({ failed: false }); this.props.onRetry?.(); }} className="mt-3 rounded-lg border border-amber-200/25 px-3 py-1.5 text-sm font-semibold hover:bg-amber-200/10">
          Retry
        </button>
      </section>
    );
  }
}

function buildInitialBookkeepingFeeds() {
  return Object.fromEntries(Object.keys(BOOKKEEPING_FEED_CONFIG).map((key) => [
    key,
    {
      expanded: false,
      resolutionCounts: null,
      rows: [],
      totalCount: null,
      page: 0,
      pageSize: BOOKKEEPING_FEED_PAGE_SIZE,
      nextCursor: null,
      hasMore: false,
      loading: false,
      error: "",
      loaded: false,
    },
  ]));
}

function removePostedPostingReviewTransactions(current, transactionIds = []) {
  const removedIds = new Set((transactionIds || []).filter(Boolean));
  if (!removedIds.size) return current;
  const removedBucketCounts = {};
  let removedCount = 0;
  const rememberRemoved = (txn) => {
    if (!txn?.transaction_id || !removedIds.has(txn.transaction_id)) return;
    removedCount += 1;
    if (txn.bucket) removedBucketCounts[txn.bucket] = (removedBucketCounts[txn.bucket] || 0) + 1;
  };
  const nextItems = (current.items || []).filter((item) => {
    if (removedIds.has(item.transaction_id)) {
      rememberRemoved(item);
      return false;
    }
    return true;
  });
  const nextGroups = (current.groups || []).map((group) => {
    const remainingTransactions = (group.transactions || []).filter((txn) => {
      if (removedIds.has(txn.transaction_id)) {
        rememberRemoved(txn);
        return false;
      }
      return true;
    });
    if (!remainingTransactions.length) return null;
    const amounts = remainingTransactions.map((txn) => Number(txn.amount || 0));
    const dates = remainingTransactions.map((txn) => txn.date).filter(Boolean).sort();
    return {
      ...group,
      transactions: remainingTransactions,
      transaction_ids: remainingTransactions.map((txn) => txn.transaction_id),
      transaction_count: remainingTransactions.length,
      total_amount: amounts.reduce((sum, amount) => sum + amount, 0),
      date_range: dates.length ? { start: dates[0], end: dates[dates.length - 1] } : group.date_range,
    };
  }).filter(Boolean);
  if (!removedCount) return current;
  const summary = current.summary ? { ...current.summary } : current.summary;
  if (summary) {
    const buckets = { ...(summary.buckets || {}) };
    Object.entries(removedBucketCounts).forEach(([bucket, count]) => {
      buckets[bucket] = Math.max(0, Number(buckets[bucket] || 0) - Number(count || 0));
    });
    summary.buckets = buckets;
    ["total", "headline_count", "selected_month_count", "bucket_total"].forEach((key) => {
      if (summary[key] !== undefined && summary[key] !== null) {
        summary[key] = Math.max(0, Number(summary[key] || 0) - removedCount);
      }
    });
  }
  return {
    ...current,
    summary,
    groups: nextGroups,
    items: nextItems,
  };
}

function extractReceiptConfirmedPostedIds(operation = {}) {
  const explicitIds = Array.isArray(operation.posted_transaction_ids) ? operation.posted_transaction_ids : [];
  const rowIds = Array.isArray(operation.rows)
    ? operation.rows.filter((row) => row?.posted && row?.qbo_txn_id).map((row) => row.transaction_id).filter(Boolean)
    : [];
  return Array.from(new Set([...explicitIds, ...rowIds].filter(Boolean)));
}

function firstOperationFailureMessage(operation = {}) {
  const row = Array.isArray(operation.rows)
    ? operation.rows.find((candidate) => candidate?.failure_message || candidate?.failure_code || candidate?.post_error)
    : null;
  return safePostingReviewFailureMessage(row?.failure_message || row?.post_error || row?.failure_code || operation?.error);
}

function safePostingReviewFailureMessage(value = "") {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const normalized = raw.toLowerCase();
  if (normalized === "row_changed" || normalized.includes("stale version")) {
    return "This transaction changed while it was being reviewed. Refresh and try again.";
  }
  if (normalized.includes("duplicate key") || normalized.includes("unique constraint") || normalized.includes("vendor_rules_business_match_uq")) {
    return "The vendor rule could not be updated. Review the transaction and try again.";
  }
  if (/postgres|sqlstate|relation .* does not exist|violates .* constraint/.test(normalized)) {
    return "Bizzi could not finish a local update. Refresh and try again.";
  }
  return humanizePostingReviewReason(raw);
}

function humanizePostingReviewReason(value = "") {
  if (String(value || "").trim() === "row_changed") {
    return "This transaction changed while it was being reviewed. Refresh and try again.";
  }
  const normalized = String(value || "").replace(/[_-]+/g, " ").trim();
  if (!normalized) return "";
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function mapPostingReviewOperationToUiState(operation = {}, startedAt = Date.now()) {
  const states = operation?.states || {};
  if (operation?.terminal) {
    if (extractReceiptConfirmedPostedIds(operation).length) return "success";
    if (operation?.retryable || states.retry_scheduled) return "retryable_failure";
    return "terminal_failure";
  }
  if (operation?.stale || Date.now() - startedAt > POSTING_REVIEW_DELAYED_MS) return "delayed";
  return "posting";
}

function showPostingReviewNotice(setNotice, timerRef, message) {
  if (!message) return;
  if (timerRef.current) clearTimeout(timerRef.current);
  setNotice({ id: `${Date.now()}`, message });
  timerRef.current = setTimeout(() => {
    setNotice(null);
    timerRef.current = null;
  }, 4800);
}

export default function MonthlyReviewConsole() {
  const [pendingResolutionAdmin, setPendingResolutionAdmin] = useState(false);
  useEffect(() => {
    let active = true;
    safeFetch("/api/admin/monthly-review/me").then(result => {
      if (active) setPendingResolutionAdmin(result?.staff?.active === true && result?.staff?.role === "owner_admin");
    }).catch(() => { if (active) setPendingResolutionAdmin(false); });
    return () => { active = false; };
  }, []);
  const renderCorrelationIdRef = useRef(`monthly-review-${Date.now().toString(36)}`);
  const [month, setMonth] = useState(() => initialMonthValue());
  const [businesses, setBusinesses] = useState([]);
  const [selectedBusinessId, setSelectedBusinessId] = useState(() => initialBusinessIdValue());
  const [availablePeriods, setAvailablePeriods] = useState([]);
  const [loadingAvailablePeriods, setLoadingAvailablePeriods] = useState(false);
  const [detail, setDetail] = useState(null);
  const [sourceLedger, setSourceLedger] = useState(null);
  const [connectedAccounts, setConnectedAccounts] = useState(null);
  const [paymentAccountMappings, setPaymentAccountMappings] = useState([]);
  const [loadingPaymentAccounts, setLoadingPaymentAccounts] = useState(false);
  const [paymentAccountsError, setPaymentAccountsError] = useState("");
  const [paymentAccountsLoaded, setPaymentAccountsLoaded] = useState(false);
  const paymentAccountsRequestRef = useRef(0);
  const [qboPnlSnapshot, setQboPnlSnapshot] = useState(null);
  const [loadingQboPnl, setLoadingQboPnl] = useState(false);
  const [qboPnlError, setQboPnlError] = useState("");
  const [refreshingQboPnl, setRefreshingQboPnl] = useState(false);
  const [qboPnlRefreshMessage, setQboPnlRefreshMessage] = useState("");
  const [qboPnlAccountDetails, setQboPnlAccountDetails] = useState({});
  const qboPnlSnapshotIdRef = useRef(null);
  const [bookkeepingFeeds, setBookkeepingFeeds] = useState(() => buildInitialBookkeepingFeeds());
  const [loadingBookkeepingCounts, setLoadingBookkeepingCounts] = useState(false);
  const [bookkeepingCountsError, setBookkeepingCountsError] = useState("");
  const [bookkeepingReconsideration, setBookkeepingReconsideration] = useState({ loading: false, message: "", error: "" });
  const [postingEligibilityRecheck, setPostingEligibilityRecheck] = useState({ open: false, loading: false, executing: false, preview: null, result: null, error: "", errorCode: "", requestId: "" });
  const [postingReview, setPostingReview] = useState({
    expanded: false,
    summary: null,
    groups: [],
    loading: false,
    error: "",
    loaded: false,
  });
  const [postingReviewOptions, setPostingReviewOptions] = useState({});
  const [postingReviewAction, setPostingReviewAction] = useState({});
  const [postingReviewProgress, setPostingReviewProgress] = useState({});
  const [postingReviewNotice, setPostingReviewNotice] = useState(null);
  const [postingReviewItemActions, setPostingReviewItemActions] = useState({});
  const postingReviewPollsRef = useRef(new Map());
  const postingReviewSubmittingRef = useRef(new Set());
  const postingReviewNoticeTimerRef = useRef(null);
  const postedPostingReviewIdsRef = useRef(new Set());
  const acceptedPostingReviewIdsRef = useRef(new Set());
  const [expandedPostingReviewGroup, setExpandedPostingReviewGroup] = useState(null);
  const [busyFeedActions, setBusyFeedActions] = useState({});
  const [manualPostingRequest, setManualPostingRequest] = useState(null);
  const [bookkeepingFeedActionErrors, setBookkeepingFeedActionErrors] = useState({});
  const [bookkeepingRulePreferences, setBookkeepingRulePreferences] = useState({});
  const [ccPaymentActionState, setCcPaymentActionState] = useState({});
  const [incomingDepositMatchActionState, setIncomingDepositMatchActionState] = useState({});
  const [loadingBusinesses, setLoadingBusinesses] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadingLedger, setLoadingLedger] = useState(false);
  const [loadingConnectedAccounts, setLoadingConnectedAccounts] = useState(false);
  const [connectedAccountsError, setConnectedAccountsError] = useState("");
  const [error, setError] = useState("");
  const [blocked, setBlocked] = useState(false);
  const [busySection, setBusySection] = useState("");
  const [busyTransaction, setBusyTransaction] = useState("");
  const [retryingTransaction, setRetryingTransaction] = useState("");
  const [busyFeedAction, setBusyFeedAction] = useState("");
  const [finalizing, setFinalizing] = useState(false);
  const [finalizeOpenItems, setFinalizeOpenItems] = useState(null);
  const [confirmOpenItems, setConfirmOpenItems] = useState(false);
  const [finalizeNotes, setFinalizeNotes] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [assignmentEmail, setAssignmentEmail] = useState("");
  const [assignmentNotes, setAssignmentNotes] = useState("");
  const [reminderMessage, setReminderMessage] = useState("");
  const [reminderDueAt, setReminderDueAt] = useState("");
  const [busyAction, setBusyAction] = useState("");
  const [busyOperatorResponseActions, setBusyOperatorResponseActions] = useState({});
  const [operatorResponseActionErrors, setOperatorResponseActionErrors] = useState({});
  const operatorResponseApprovalInFlightRef = useRef(new Set());
  const [customerViewError, setCustomerViewError] = useState("");
  const [accountSearch, setAccountSearch] = useState("");
  const [qboAccountTypes, setQboAccountTypes] = useState([]);
  const [activeLock, setActiveLock] = useState(null);
  const [historyDrawer, setHistoryDrawer] = useState({ open: false, transaction: null, rows: [], loading: false });
  const [confirmFinalizeOpen, setConfirmFinalizeOpen] = useState(false);
  const finalizeSubmittingRef = useRef(false);
  const finalizeRequestIdRef = useRef(null);
  const publishRequestIdRef = useRef(null);

  const displayBusinesses = useMemo(() => businesses.map((business) => buildDisplayBusiness(business)), [businesses]);
  const selectedBusiness = useMemo(
    () => displayBusinesses.find((business) => business.id === selectedBusinessId) || null,
    [displayBusinesses, selectedBusinessId]
  );
  const demoMode = useMemo(() => shouldUseDemoData(selectedBusiness), [selectedBusiness]);
  const monthOptions = useMemo(() => buildMonthOptions(month, availablePeriods), [availablePeriods, month]);
  const selectedPeriod = useMemo(
    () => monthOptions.find((option) => option.value === month) || null,
    [month, monthOptions]
  );

  const reviewedCount = useMemo(() => {
    const sections = detail?.sections || [];
    return sections.filter((section) => ["reviewed", "not_applicable"].includes(section.status)).length;
  }, [detail?.sections]);
  const totalCount = detail?.sections?.length || 0;
  const canRequestApproval = Boolean(detail?.run?.id && !detail?.stamp && !finalizing);
  const selectedReviewStatus = getMonthlyCloseStatus(detail, selectedBusiness);
  const mirrorFeedAccounts = useMemo(() => {
    const chartAccounts = (sourceLedger?.chart_accounts || []).map(normalizeAccountForBooksDropdown);
    const paymentAccounts = buildPaymentAccountDestinationOptions(paymentAccountMappings, selectedBusinessId);
    const byId = new Map(chartAccounts.map((account) => [String(account.id), account]));
    paymentAccounts.forEach((account) => byId.set(String(account.id), account));
    return [...byId.values()];
  }, [paymentAccountMappings, selectedBusinessId, sourceLedger?.chart_accounts]);

  const injectSourceLedgerAccount = useCallback((account) => {
    if (!account?.id) return;
    const nextAccount = {
      id: String(account.id),
      name: account.fullyQualifiedName || account.name || "Unnamed account",
      shortName: account.shortName || account.name || "Unnamed account",
      fullyQualifiedName: account.fullyQualifiedName || account.name || "Unnamed account",
      type: account.type || account.accountType || account.account_type || null,
      subType: account.subType || account.accountSubType || account.account_subtype || null,
      active: account.active !== false,
      subAccount: account.subAccount === true,
      parentRef: account.parentRef || null,
      depth: Number(account.depth || 0),
      postable: account.postable !== false,
      searchText: account.searchText || "",
    };
    setSourceLedger((current) => {
      const existing = current || {};
      const chartAccounts = Array.isArray(existing.chart_accounts) ? existing.chart_accounts : [];
      return {
        ...existing,
        chart_accounts: [...chartAccounts.filter((item) => String(item.id) !== String(nextAccount.id)), nextAccount]
          .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""))),
      };
    });
  }, []);

  const loadBusinesses = useCallback(async () => {
    setLoadingBusinesses(true);
    setError("");
    setBlocked(false);
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses?month=${encodeURIComponent(month)}&status=${encodeURIComponent(statusFilter)}`);
      const rows = Array.isArray(data?.businesses) ? data.businesses : [];
      setBusinesses(rows);
      setSelectedBusinessId((current) => {
        const requestedId = initialBusinessIdValue();
        if (current && rows.some((row) => String(row.id) === String(current))) return current;
        if (requestedId && rows.some((row) => String(row.id) === String(requestedId))) return requestedId;
        return rows[0]?.id || "";
      });
    } catch (e) {
      if (e?.status === 403 || /forbidden/i.test(String(e?.message || ""))) setBlocked(true);
      setError(e?.message || "Could not load monthly review queue.");
    } finally {
      setLoadingBusinesses(false);
    }
  }, [month, statusFilter]);

  const loadDetail = useCallback(async () => {
    if (!selectedBusinessId) {
      setDetail(null);
      return;
    }
    setLoadingDetail(true);
    setError("");
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}?month=${encodeURIComponent(month)}`);
      setDetail(demoMode ? buildDemoReviewDetail(data, month) : data);
      setActiveLock(data?.active_lock || null);
      setFinalizeNotes(data?.run?.notes || "");
      setAssignmentEmail(data?.run?.assigned_reviewer_email || "");
      setAssignmentNotes(data?.run?.assignment_notes || "");
      setReminderMessage(`Please review ${data?.business?.business_name || "this customer"} for ${formatMonth(month)}.`);
      setReminderDueAt("");
      return data;
    } catch (e) {
      setError(e?.message || "Could not load monthly review detail.");
    } finally {
      setLoadingDetail(false);
    }
  }, [demoMode, month, selectedBusinessId]);

  const loadAvailablePeriods = useCallback(async () => {
    if (!selectedBusinessId) {
      setAvailablePeriods([]);
      return;
    }
    setLoadingAvailablePeriods(true);
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/available-periods`);
      const periods = Array.isArray(data?.periods) ? data.periods : [];
      setAvailablePeriods(periods);
      if (periods.length) {
        setMonth((current) => {
          if (periods.some((period) => period.value === current || period.month === current)) return current;
          const currentMonth = currentMonthValue();
          const fallback = periods.find((period) => period.value === currentMonth || period.month === currentMonth) || periods[periods.length - 1];
          const nextMonth = fallback?.value || fallback?.month || current;
          updateReviewUrl({ businessId: selectedBusinessId, month: nextMonth });
          return nextMonth;
        });
      }
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not load available review periods.");
    } finally {
      setLoadingAvailablePeriods(false);
    }
  }, [selectedBusinessId]);

  const loadSourceLedger = useCallback(async () => {
    if (!selectedBusinessId) {
      setSourceLedger(null);
      return;
    }
    setLoadingLedger(true);
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/source-ledger?month=${encodeURIComponent(month)}`);
      setSourceLedger(demoMode ? buildDemoSourceLedger(data, month) : data);
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not load monthly source ledger.");
    } finally {
      setLoadingLedger(false);
    }
  }, [demoMode, month, selectedBusinessId]);

  const loadQboAccountTypes = useCallback(async () => {
    if (!selectedBusinessId) {
      setQboAccountTypes([]);
      return;
    }
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/qbo/account-types`);
      setQboAccountTypes(Array.isArray(data?.account_types) ? data.account_types : []);
    } catch (e) {
      setQboAccountTypes([]);
      console.warn("[monthly-review] QBO account types unavailable", e?.message || e);
    }
  }, [selectedBusinessId]);

  const createMonthlyReviewQboAccount = useCallback(async (payload) => {
    if (!selectedBusinessId) throw new Error("missing_business_id");
    let result;
    try {
      result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/qbo/accounts`, {
        method: "POST",
        body: payload,
      });
    } catch (err) {
      const expected = normalizeExpectedQboAccountCreationResult(err);
      if (expected) return expected;
      throw err;
    }
    if (result?.account) injectSourceLedgerAccount(result.account);
    return result;
  }, [injectSourceLedgerAccount, selectedBusinessId]);

  const applyQboPnlSnapshot = useCallback((snapshot) => {
    const incomingSnapshotId = snapshot?.id || null;
    const previousSnapshotId = qboPnlSnapshotIdRef.current;
    qboPnlSnapshotIdRef.current = incomingSnapshotId;
    setQboPnlSnapshot(snapshot);
    if (String(previousSnapshotId || "") !== String(incomingSnapshotId || "") && previousSnapshotId) {
      setQboPnlAccountDetails({});
    }
  }, []);

  const loadQboPnlSnapshot = useCallback(async ({ silent = false, apply = true } = {}) => {
    if (!selectedBusinessId) {
      if (apply) applyQboPnlSnapshot(null);
      setQboPnlError("");
      return null;
    }
    if (!silent) setLoadingQboPnl(true);
    if (!silent) setQboPnlError("");
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/qbo-pnl?year=${encodeURIComponent(month.slice(0, 4))}&month=${encodeURIComponent(Number(month.slice(5, 7)))}`);
      const snapshot = data?.snapshot || null;
      if (apply) applyQboPnlSnapshot(snapshot);
      return snapshot;
    } catch (e) {
      applyQboPnlSnapshot(null);
      if (!silent) setQboPnlError(e?.body?.message || e?.message || "Could not load the QuickBooks P&L snapshot.");
      return null;
    } finally {
      if (!silent) setLoadingQboPnl(false);
    }
  }, [applyQboPnlSnapshot, month, selectedBusinessId]);

  const refreshQboPnlSnapshot = useCallback(async ({ afterReclassification = false, silent = false, expectedReclass = null } = {}) => {
    if (!selectedBusinessId) return null;
    if (!silent) setRefreshingQboPnl(true);
    if (!silent) setQboPnlError("");
    if (!silent) setQboPnlRefreshMessage("");
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/qbo-pnl/refresh`, {
        method: "POST",
        body: {
          year: Number(month.slice(0, 4)),
          month: Number(month.slice(5, 7)),
        },
      });
      const proof = data?.refresh_proof || {};
      if (
        proof.created_new_current_snapshot !== true ||
        proof.association_version !== "pnl_group_context_v2"
      ) {
        throw new Error("QuickBooks refresh did not produce a verified pnl_group_context_v2 snapshot.");
      }
      const snapshot = await loadQboPnlSnapshot({ silent, apply: false }) || data?.snapshot || null;
      if (silent && expectedReclass && !qboPnlSnapshotReflectsReclass(snapshot, expectedReclass)) {
        return null;
      }
      applyQboPnlSnapshot(snapshot);
      setQboPnlAccountDetails({});
      if (!silent && !afterReclassification) setQboPnlRefreshMessage("QuickBooks P&L refreshed.");
      return snapshot;
    } catch (e) {
      const message = e?.body?.message || e?.message || "Refresh from QuickBooks failed.";
      if (!silent) {
        setQboPnlError(message);
        setQboPnlRefreshMessage("");
      }
      return null;
    } finally {
      if (!silent) setRefreshingQboPnl(false);
    }
  }, [applyQboPnlSnapshot, loadQboPnlSnapshot, month, selectedBusinessId]);

  const loadQboPnlAccountTransactions = useCallback(async (account, { reset = false } = {}) => {
    if (!selectedBusinessId || !qboPnlSnapshot?.id || !account) return;
    const requestSnapshotId = qboPnlSnapshot.id;
    const accountKey = getQboPnlAccountKey(account);
    const endpointAccountId = getQboPnlEndpointAccountId(account);
    if (!endpointAccountId) {
      setQboPnlAccountDetails((current) => ({
        ...current,
        [accountKey]: {
          ...(current[accountKey] || {}),
          loading: false,
          snapshotId: requestSnapshotId,
          error: "This account's QuickBooks identity is unresolved. Refresh from QuickBooks before reviewing its detail.",
        },
      }));
      return;
    }
    const currentDetail = qboPnlAccountDetails[accountKey] || {};
    const nextPage = reset ? 1 : Math.max(Number(currentDetail.page || 0) + 1, 1);
    setQboPnlAccountDetails((current) => ({
      ...current,
      [accountKey]: {
          ...(current[accountKey] || {}),
          loading: true,
          snapshotId: requestSnapshotId,
          error: "",
        },
      }));
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/qbo-pnl/accounts/${encodeURIComponent(endpointAccountId)}/transactions?year=${encodeURIComponent(month.slice(0, 4))}&month=${encodeURIComponent(Number(month.slice(5, 7)))}&page=${encodeURIComponent(nextPage)}&page_size=${QBO_PNL_DETAIL_PAGE_SIZE}`);
      const responseSnapshotId = data?.snapshot_id || requestSnapshotId;
      if (String(responseSnapshotId || "") !== String(qboPnlSnapshotIdRef.current || "")) return;
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      const totalCount = Number(data?.total_count ?? data?.meta?.total_count ?? rows.length);
      setQboPnlAccountDetails((current) => ({
        ...current,
        [accountKey]: String(responseSnapshotId || "") === String(qboPnlSnapshotIdRef.current || "") ? {
          rows: reset ? rows : [...(current[accountKey]?.rows || []), ...rows],
          totalCount,
          page: Number(data?.meta?.page || nextPage),
          pageSize: Number(data?.meta?.page_size || QBO_PNL_DETAIL_PAGE_SIZE),
          loading: false,
          error: "",
          loaded: true,
          snapshotId: responseSnapshotId,
        } : current[accountKey],
      }));
    } catch (e) {
      if (String(requestSnapshotId || "") !== String(qboPnlSnapshotIdRef.current || "")) return;
      setQboPnlAccountDetails((current) => ({
        ...current,
        [accountKey]: {
          ...(current[accountKey] || {}),
          loading: false,
          snapshotId: requestSnapshotId,
          error: e?.body?.message || e?.message || "Could not load QuickBooks P&L transactions.",
        },
      }));
    }
  }, [month, qboPnlAccountDetails, qboPnlSnapshot?.id, selectedBusinessId]);

  const loadConnectedAccounts = useCallback(async () => {
    if (!selectedBusinessId) {
      setConnectedAccounts(null);
      setConnectedAccountsError("");
      return;
    }
    setLoadingConnectedAccounts(true);
    setConnectedAccountsError("");
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/connected-accounts`);
      setConnectedAccounts(data);
    } catch (e) {
      setConnectedAccounts(null);
      setConnectedAccountsError(e?.body?.message || e?.message || "Could not load connected accounts.");
    } finally {
      setLoadingConnectedAccounts(false);
    }
  }, [selectedBusinessId]);

  const loadPaymentAccounts = useCallback(async () => {
    const requestId = paymentAccountsRequestRef.current + 1;
    paymentAccountsRequestRef.current = requestId;
    if (!selectedBusinessId) {
      setPaymentAccountMappings([]);
      setPaymentAccountsError("");
      setPaymentAccountsLoaded(false);
      return;
    }
    setLoadingPaymentAccounts(true);
    setPaymentAccountsError("");
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/payment-accounts`);
      if (paymentAccountsRequestRef.current !== requestId) return;
      setPaymentAccountMappings(Array.isArray(data?.accounts) ? data.accounts : []);
      setPaymentAccountsLoaded(true);
    } catch (e) {
      if (paymentAccountsRequestRef.current !== requestId) return;
      setPaymentAccountsError(e?.body?.message || e?.message || "Couldn’t load mapped payment accounts");
      setPaymentAccountsLoaded(false);
    } finally {
      if (paymentAccountsRequestRef.current === requestId) setLoadingPaymentAccounts(false);
    }
  }, [selectedBusinessId]);

  const loadBookkeepingFeedCounts = useCallback(async () => {
    if (!selectedBusinessId) {
      setBookkeepingFeeds(buildInitialBookkeepingFeeds());
      setBookkeepingCountsError("");
      return;
    }
    setLoadingBookkeepingCounts(true);
    setBookkeepingCountsError("");
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/counts?month=${encodeURIComponent(month)}`);
      const counts = data?.counts || {};
      setBookkeepingFeeds((current) => {
        const next = { ...current };
        Object.keys(BOOKKEEPING_FEED_CONFIG).forEach((key) => {
          next[key] = {
            ...current[key],
            totalCount: Number(counts[key] || 0),
            resolutionCounts: key === "pending" ? data?.pending_resolution_counts || null : current[key]?.resolutionCounts || null,
          };
        });
        return next;
      });
    } catch (e) {
      setBookkeepingCountsError(e?.body?.message || e?.message || "Could not load bookkeeping feed counts.");
    } finally {
      setLoadingBookkeepingCounts(false);
    }
  }, [month, selectedBusinessId]);

  const loadBookkeepingFeed = useCallback(async (status, { reset = false } = {}) => {
    if (!selectedBusinessId || !BOOKKEEPING_FEED_CONFIG[status]) return;
    const currentFeed = bookkeepingFeeds[status] || {};
    const nextPage = reset ? 1 : Math.max(Number(currentFeed.page || 0) + 1, 1);
    setBookkeepingFeeds((current) => ({
      ...current,
      [status]: {
        ...current[status],
        loading: true,
        error: "",
      },
    }));
    try {
      const data = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions?month=${encodeURIComponent(month)}&status=${encodeURIComponent(status)}&page=${encodeURIComponent(nextPage)}&page_size=${BOOKKEEPING_FEED_PAGE_SIZE}`);
      const rows = Array.isArray(data?.items) ? data.items : Array.isArray(data?.rows) ? data.rows : [];
      const totalCount = Number(data?.totalCount ?? data?.total_count ?? rows.length);
      setBookkeepingFeeds((current) => {
        const previousRows = reset ? [] : (current[status]?.rows || []);
        const byId = new Map(previousRows.map((row) => [String(row.id), row]));
        rows.forEach((row) => {
          if (row?.id) byId.set(String(row.id), row);
        });
        const mergedRows = [...byId.values()];
        const addedUniqueRows = mergedRows.length - previousRows.length;
        const serverHasMore = Boolean(data?.has_more ?? data?.meta?.has_more);
        const paginationStalled = !reset && rows.length > 0 && addedUniqueRows === 0 && serverHasMore;
        if (paginationStalled && import.meta.env.DEV) {
          console.warn("[monthly-review][bookkeeping-pagination] page added no unique transactions", {
            business_id: selectedBusinessId,
            month,
            status,
            requested_page: nextPage,
            next_cursor: data?.next_cursor ?? data?.meta?.next_cursor ?? null,
            received_count: rows.length,
            loaded_unique_count: previousRows.length,
            total_count: totalCount,
          });
        }
        return {
          ...current,
          [status]: {
            ...current[status],
            rows: mergedRows,
            totalCount,
            page: Number(data?.meta?.page || nextPage),
            pageSize: Number(data?.meta?.page_size || BOOKKEEPING_FEED_PAGE_SIZE),
            nextCursor: paginationStalled ? null : (data?.next_cursor ?? data?.meta?.next_cursor ?? null),
            hasMore: paginationStalled ? false : serverHasMore,
            loading: false,
            error: paginationStalled ? "The next page repeated rows already loaded. Refresh the feed to continue safely." : "",
            loaded: true,
          },
        };
      });
    } catch (e) {
      console.warn("[monthly-review][bookkeeping-feed] load failed", {
        status,
        diagnostic_code: e?.body?.error || "monthly_review_bookkeeping_feed_load_failed",
      });
      setBookkeepingFeeds((current) => ({
        ...current,
        [status]: {
          ...current[status],
          loading: false,
          error: "Could not load this bookkeeping feed. Retry to try again.",
        },
      }));
    }
  }, [bookkeepingFeeds, month, selectedBusinessId]);

  const loadPostingReview = useCallback(async () => {
    if (!selectedBusinessId) {
      setPostingReview({ expanded: false, summary: null, groups: [], loading: false, error: "", loaded: false });
      return;
    }
    setPostingReview((current) => ({ ...current, loading: true, error: "" }));
    try {
      const [summary, detailsResult] = await Promise.all([
        safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/posting-review/summary?month=${encodeURIComponent(month)}`),
        safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/posting-review/details?month=${encodeURIComponent(month)}&limit=250`),
      ]);
      const groups = Array.isArray(detailsResult?.groups) ? detailsResult.groups : [];
      const items = Array.isArray(detailsResult?.items) ? detailsResult.items : [];
      const suppressedIds = Array.from(new Set([
        ...Array.from(postedPostingReviewIdsRef.current || []),
        ...Array.from(acceptedPostingReviewIdsRef.current || []),
      ]));
      const filtered = suppressedIds.length
        ? removePostedPostingReviewTransactions({ summary, groups, items }, suppressedIds)
        : { summary, groups, items };
      setPostingReview((current) => ({
        ...current,
        summary: filtered.summary,
        groups: filtered.groups,
        items: filtered.items,
        loading: false,
        error: "",
        loaded: true,
      }));
      setPostingReviewOptions((current) => {
        const next = { ...(current || {}) };
        filtered.groups.forEach((group) => {
          const stateKey = postingReviewGroupStateKey(group);
          if (!next[stateKey]) {
            next[stateKey] = {
              qboAccountId: group.proposed_qbo_account_id,
              rememberForFuture: shouldDefaultMerchantMemoryOn(group),
              excludedIds: new Set(),
            };
          }
        });
        return next;
      });
    } catch (e) {
      setPostingReview((current) => ({
        ...current,
        loading: false,
        error: e?.body?.message || e?.message || "Could not load Posting Review.",
      }));
    }
  }, [month, selectedBusinessId]);

  const togglePostingReview = useCallback(() => {
    const nextExpanded = !postingReview.expanded;
    setPostingReview((current) => ({ ...current, expanded: nextExpanded }));
    if (nextExpanded && !postingReview.loaded && !postingReview.loading) loadPostingReview();
  }, [loadPostingReview, postingReview.expanded, postingReview.loaded, postingReview.loading]);

  const approvePostingReviewGroup = useCallback(async (group, approval = {}) => {
    const stateKey = postingReviewGroupStateKey(group);
    const existingUiState = postingReviewAction?.[stateKey]?.uiState;
    if (!selectedBusinessId || !group || postingReviewSubmittingRef.current.has(stateKey) || ["submitting", "posting", "delayed"].includes(existingUiState)) return;
    postingReviewSubmittingRef.current.add(stateKey);
    const options = postingReviewOptions[stateKey] || {};
    const includedIds = Array.isArray(approval.transactionIds) && approval.transactionIds.length
      ? approval.transactionIds
      : group.transaction_ids;
    const excludedIds = Array.isArray(approval.exclusionIds)
      ? approval.exclusionIds
      : Array.from(options.excludedIds || []);
    setPostingReviewAction((current) => ({
      ...current,
      [stateKey]: { uiState: "submitting", selectedTransactionIds: includedIds, operationId: null },
    }));
    setPostingReviewProgress((current) => ({ ...current, [stateKey]: "" }));
    try {
      const requestBody = buildMerchantGroupApprovalRequest({
        businessId: selectedBusinessId,
        group,
        transactionIds: includedIds,
        exclusionIds: excludedIds,
        selectedQboAccountId: approval.qboAccountId || options.qboAccountId || group.proposed_qbo_account_id,
        rememberForFuture: approval.rememberForFuture ?? (options.rememberForFuture === true),
        idempotencyKey: `monthly-review-posting-group-${group.snapshot_token}`,
      });
      if (requestBody.transaction_ids.length !== includedIds.length || requestBody.transaction_ids.length === 0) {
        const contractError = new Error("This posting group is missing its transaction identity. Refresh Posting Review and try again.");
        contractError.code = "invalid_transaction_ids";
        throw contractError;
      }
      const decision = await safeFetch("/api/bookkeeping/posting/backlog/merchant-groups/approve", {
        method: "POST",
        body: requestBody,
      });
      const statusUrl = decision?.status_url || (decision?.operation_id
        ? `/api/bookkeeping/posting/backlog/merchant-groups/operations/${encodeURIComponent(decision.operation_id)}?business_id=${encodeURIComponent(selectedBusinessId)}`
        : null);
      if (statusUrl) {
        const operationId = decision?.operation_id || statusUrl.match(/operations\/([^?]+)/)?.[1] || null;
        includedIds.forEach((id) => acceptedPostingReviewIdsRef.current.add(id));
        setPostingReview((current) => removePostedPostingReviewTransactions(current, includedIds));
        showPostingReviewNotice(
          setPostingReviewNotice,
          postingReviewNoticeTimerRef,
          decision?.reusable_rule?.rule?.id ? "Rule saved · Posting to QuickBooks…" : "Posting to QuickBooks…"
        );
        setPostingReviewAction((current) => ({
          ...current,
          [stateKey]: { ...(current[stateKey] || {}), uiState: "posting", operationId, statusUrl },
        }));
        if (operationId && postingReviewPollsRef.current.has(operationId)) {
          postingReviewSubmittingRef.current.delete(stateKey);
          return;
        }
        const poll = { timer: null, controller: null, terminal: false, generation: Symbol(operationId || statusUrl) };
        if (operationId) postingReviewPollsRef.current.set(operationId, poll);
        const startedAt = Date.now();
        const pollOnce = async () => {
          poll.controller = new AbortController();
          try {
            const operation = await safeFetch(statusUrl, { cache: "no-store", signal: poll.controller.signal });
            if (poll.terminal || (operationId && postingReviewPollsRef.current.get(operationId) !== poll)) return;
            const uiState = mapPostingReviewOperationToUiState(operation, startedAt);
            if (operation?.terminal) {
              poll.terminal = true;
              if (operationId) postingReviewPollsRef.current.delete(operationId);
              const confirmedPostedIds = extractReceiptConfirmedPostedIds(operation);
              if (confirmedPostedIds.length) {
                const vendorRuleWarning = Array.isArray(operation?.warnings) && operation.warnings.includes("vendor_rule_update_failed");
                confirmedPostedIds.forEach((id) => {
                  acceptedPostingReviewIdsRef.current.delete(id);
                  postedPostingReviewIdsRef.current.add(id);
                });
                setPostingReview((current) => removePostedPostingReviewTransactions(current, confirmedPostedIds));
                setPostingReviewProgress((current) => {
                  const next = { ...current };
                  delete next[stateKey];
                  return next;
                });
                setPostingReviewAction((current) => {
                  const next = { ...current };
                  delete next[stateKey];
                  return next;
                });
                postingReviewSubmittingRef.current.delete(stateKey);
                showPostingReviewNotice(
                  setPostingReviewNotice,
                  postingReviewNoticeTimerRef,
                  "Posted—refreshing reports…"
                );
                console.info("[monthly-review]", { stage: "pnl_refresh_dispatched", business_id: selectedBusinessId, month });
                Promise.allSettled([
                  loadPostingReview(),
                  loadBookkeepingFeedCounts(),
                  refreshQboPnlSnapshot({ silent: true }),
                ]).then((results) => {
                  const refreshFailed = results.some((result) => result.status === "rejected" || result.value === null);
                  showPostingReviewNotice(
                    setPostingReviewNotice,
                    postingReviewNoticeTimerRef,
                    vendorRuleWarning
                      ? "Posted to QuickBooks. The vendor rule could not be updated."
                      : refreshFailed
                        ? "Posted to QuickBooks. Reports will refresh shortly."
                        : "Posted to QuickBooks."
                  );
                });
                return;
              }
              const message = firstOperationFailureMessage(operation) || operation?.user_message || "QuickBooks could not complete this posting. Nothing was posted. Try again.";
              includedIds.forEach((id) => acceptedPostingReviewIdsRef.current.delete(id));
              setPostingReviewProgress((current) => ({ ...current, [stateKey]: message }));
              setPostingReviewAction((current) => ({
                ...current,
                [stateKey]: { ...(current[stateKey] || {}), uiState: uiState === "retryable_failure" ? "retryable_failure" : "terminal_failure" },
              }));
              postingReviewSubmittingRef.current.delete(stateKey);
              showPostingReviewNotice(setPostingReviewNotice, postingReviewNoticeTimerRef, message);
              loadPostingReview();
              return;
            }
            setPostingReviewAction((current) => ({
              ...current,
              [stateKey]: { ...(current[stateKey] || {}), uiState },
            }));
            const delayMs = uiState === "delayed" ? 4000 : 1000;
            poll.timer = setTimeout(pollOnce, delayMs);
          } catch (pollError) {
            if (pollError?.name === "AbortError") return;
            if (poll.terminal || (operationId && postingReviewPollsRef.current.get(operationId) !== poll)) return;
            const delayed = Date.now() - startedAt > POSTING_REVIEW_DELAYED_MS;
            setPostingReviewAction((current) => ({
              ...current,
              [stateKey]: { ...(current[stateKey] || {}), uiState: delayed ? "delayed" : "posting" },
            }));
            poll.timer = setTimeout(pollOnce, delayed ? 5000 : 1500);
          }
        };
        poll.timer = setTimeout(pollOnce, 1000);
      } else {
        includedIds.forEach((id) => acceptedPostingReviewIdsRef.current.delete(id));
        setPostingReviewAction((current) => {
          const next = { ...current };
          delete next[stateKey];
          return next;
        });
        postingReviewSubmittingRef.current.delete(stateKey);
        setPostingReviewProgress((current) => ({
          ...current,
          [stateKey]: "Posting status is unavailable. Refresh Posting Review to check status.",
        }));
        loadPostingReview();
      }
    } catch (e) {
      console.warn("[monthly-review][posting-review-approval] failed", e?.body || e?.message || e);
      const failureCode = e?.body?.error || e?.code || "";
      const failureMessage = safePostingReviewFailureMessage(failureCode || e?.body?.message || e?.message) || "Bizzi could not save this posting decision.";
      setPostingReviewAction((current) => {
        const next = { ...current };
        delete next[stateKey];
        return next;
      });
      postingReviewSubmittingRef.current.delete(stateKey);
      setPostingReviewProgress((current) => ({
        ...current,
        [stateKey]: `${failureMessage}${e?.body?.correlation_id ? ` Reference: ${e.body.correlation_id}` : ""}`,
      }));
      if (failureCode === "row_changed") {
        void loadPostingReview();
      }
    }
  }, [loadBookkeepingFeedCounts, loadPostingReview, month, postingReviewAction, postingReviewOptions, refreshQboPnlSnapshot, selectedBusinessId]);
  const retryPostingReviewItem = useCallback(async (item) => {
    if (!selectedBusinessId || !item?.operation_id || !item?.transaction_id || postingReviewItemActions[item.transaction_id]) return;
    setPostingReviewItemActions((current) => ({ ...current, [item.transaction_id]: "Retry requested" }));
    try {
      const decision = await safeFetch(`/api/bookkeeping/posting/backlog/merchant-groups/operations/${encodeURIComponent(item.operation_id)}/retry-now`, {
        method: "POST",
        body: {
          business_id: selectedBusinessId,
          transaction_ids: [item.transaction_id],
        },
      });
      setPostingReviewItemActions((current) => ({ ...current, [item.transaction_id]: "Preparing to post" }));
      const statusUrl = decision?.status_url;
      if (statusUrl) {
        for (let attempt = 0; attempt < 30; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 600 : 1500));
          const operation = await safeFetch(statusUrl, { cache: "no-store" });
          const row = Array.isArray(operation?.rows)
            ? operation.rows.find((candidate) => candidate.transaction_id === item.transaction_id) || operation.rows[0]
            : null;
          const states = operation?.states || {};
          let label = "Preparing to post";
          if (row?.posted || states.posted) label = "Posted";
          else if (row?.state === "posting" || states.posting) label = "Posting to QuickBooks";
          else if (row?.state === "retry_scheduled" || states.retry_scheduled) label = row?.next_post_attempt_at ? `Retry scheduled ${formatShortTime(row.next_post_attempt_at)}` : "Retry scheduled";
          else if (row?.state === "blocked" || states.blocked) label = row?.failure_code ? `Needs attention: ${row.failure_code}` : "Needs attention";
          else if (row?.state === "failed" || states.failed) label = row?.failure_code ? `Retry failed: ${row.failure_code}` : "Retry failed";
          else if (row?.post_after) label = `Waiting to post ${formatShortTime(row.post_after)}`;
          setPostingReviewItemActions((current) => ({ ...current, [item.transaction_id]: label }));
          if (row?.posted || ["retry_scheduled", "blocked", "failed", "posted"].includes(row?.state || "")) break;
        }
      }
      await Promise.all([loadPostingReview(), loadBookkeepingFeedCounts()]);
    } catch (e) {
      console.warn("[monthly-review][posting-review-retry-now] failed", e?.body || e?.message || e);
      setPostingReviewItemActions((current) => ({ ...current, [item.transaction_id]: "Retry could not be requested" }));
      setPostingReview((current) => ({
        ...current,
        error: e?.body?.message || e?.message || "Bizzi could not request this retry.",
      }));
    }
  }, [loadBookkeepingFeedCounts, loadPostingReview, postingReviewItemActions, selectedBusinessId]);

  useEffect(() => {
    loadBusinesses();
  }, [loadBusinesses]);

  useEffect(() => () => {
    postingReviewPollsRef.current.forEach((poll) => {
      if (poll?.timer) clearTimeout(poll.timer);
      if (poll?.controller) poll.controller.abort();
    });
    postingReviewPollsRef.current.clear();
    postingReviewSubmittingRef.current.clear();
    if (postingReviewNoticeTimerRef.current) clearTimeout(postingReviewNoticeTimerRef.current);
  }, []);

  useEffect(() => {
    loadDetail();
  }, [loadDetail]);

  useEffect(() => {
    loadAvailablePeriods();
  }, [loadAvailablePeriods]);

  useEffect(() => {
    loadSourceLedger();
  }, [loadSourceLedger]);

  useEffect(() => {
    loadQboAccountTypes();
  }, [loadQboAccountTypes]);

  useEffect(() => {
    loadQboPnlSnapshot();
  }, [loadQboPnlSnapshot]);

  useEffect(() => {
    loadConnectedAccounts();
  }, [loadConnectedAccounts]);

  useEffect(() => {
    loadPaymentAccounts();
  }, [loadPaymentAccounts]);

  useEffect(() => {
    setBookkeepingFeeds(buildInitialBookkeepingFeeds());
    setBookkeepingReconsideration({ loading: false, message: "", error: "" });
    setPostingReview({ expanded: false, summary: null, groups: [], loading: false, error: "", loaded: false });
    setPostingReviewOptions({});
    setExpandedPostingReviewGroup(null);
    loadBookkeepingFeedCounts();
    loadPostingReview();
  }, [loadBookkeepingFeedCounts, loadPostingReview]);

  useEffect(() => {
    const onAdminViewReturn = (event) => {
      const detail = event?.data || {};
      if (detail?.type !== ADMIN_VIEW_RETURN_MESSAGE) return;
      if (!isAllowedAdminViewReturnOrigin(event.origin)) return;
      const target = normalizeMonthlyReviewReturnUrl(detail.returnUrl);
      if (!target) return;
      try { window.focus?.(); } catch {
        // Some browsers deny programmatic focus; the posting result still refreshes in place.
      }
      if (target === window.location.href) {
        loadBookkeepingFeedCounts();
        loadPostingReview();
      } else {
        window.location.assign(target);
      }
    };
    window.addEventListener("message", onAdminViewReturn);
    return () => window.removeEventListener("message", onAdminViewReturn);
  }, [loadBookkeepingFeedCounts, loadPostingReview]);

  const selectBusiness = useCallback((businessId) => {
    if (!businessId || String(businessId) === String(selectedBusinessId)) return;
    setSelectedBusinessId(businessId);
    setAvailablePeriods([]);
    setDetail(null);
    setSourceLedger(null);
    applyQboPnlSnapshot(null);
    setQboPnlError("");
    setQboPnlRefreshMessage("");
    setQboPnlAccountDetails({});
    setConnectedAccounts(null);
    setConnectedAccountsError("");
    setPaymentAccountMappings([]);
    setPaymentAccountsError("");
    setPaymentAccountsLoaded(false);
    setBookkeepingFeeds(buildInitialBookkeepingFeeds());
    setBookkeepingCountsError("");
    setPostingReview({ expanded: false, summary: null, groups: [], loading: false, error: "", loaded: false });
    setPostingReviewOptions({});
    acceptedPostingReviewIdsRef.current.clear();
    postedPostingReviewIdsRef.current.clear();
    setExpandedPostingReviewGroup(null);
    setError("");
    setAccountSearch("");
    setHistoryDrawer({ open: false, transaction: null, rows: [], loading: false });
    setManualPostingRequest(null);
    setPostingEligibilityRecheck({ open: false, loading: false, executing: false, preview: null, result: null, error: "" });
    updateReviewUrl({ businessId, month });
  }, [applyQboPnlSnapshot, month, selectedBusinessId]);

  const selectMonth = useCallback((nextMonth) => {
    if (!nextMonth || nextMonth === month) return;
    setMonth(nextMonth);
    setDetail(null);
    setSourceLedger(null);
    applyQboPnlSnapshot(null);
    setQboPnlError("");
    setQboPnlRefreshMessage("");
    setQboPnlAccountDetails({});
    setBookkeepingFeeds(buildInitialBookkeepingFeeds());
    setBookkeepingCountsError("");
    setPostingReview({ expanded: false, summary: null, groups: [], loading: false, error: "", loaded: false });
    setPostingReviewOptions({});
    setExpandedPostingReviewGroup(null);
    setError("");
    setAccountSearch("");
    setHistoryDrawer({ open: false, transaction: null, rows: [], loading: false });
    setManualPostingRequest(null);
    setPostingEligibilityRecheck({ open: false, loading: false, executing: false, preview: null, result: null, error: "" });
    updateReviewUrl({ businessId: selectedBusinessId, month: nextMonth });
  }, [applyQboPnlSnapshot, month, selectedBusinessId]);

  const toggleBookkeepingFeed = useCallback((status) => {
    const current = bookkeepingFeeds[status];
    if (!current) return;
    const nextExpanded = !current.expanded;
    setBookkeepingFeeds((feeds) => ({
      ...feeds,
      [status]: {
        ...feeds[status],
        expanded: nextExpanded,
      },
    }));
    if (nextExpanded && !current.loaded && !current.loading) {
      loadBookkeepingFeed(status, { reset: true });
    }
  }, [bookkeepingFeeds, loadBookkeepingFeed]);

  const refreshBookkeepingFeeds = useCallback(() => {
    loadBookkeepingFeedCounts();
    loadPostingReview();
    Object.keys(BOOKKEEPING_FEED_CONFIG).forEach((status) => {
      if (bookkeepingFeeds[status]?.expanded) {
        loadBookkeepingFeed(status, { reset: true });
      }
    });
  }, [bookkeepingFeeds, loadBookkeepingFeed, loadBookkeepingFeedCounts, loadPostingReview]);

  const runBookkeepingReconsideration = useCallback(async () => {
    if (!selectedBusinessId) return;
    setBookkeepingReconsideration({ loading: true, message: "", error: "" });
    setBookkeepingCountsError("");
    try {
      const transactionIds = [];
      let page = 1;
      let hasMore = true;
      while (hasMore) {
        const feed = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions?month=${encodeURIComponent(month)}&status=needs_review&page=${encodeURIComponent(page)}&page_size=100`, { cache: "no-store" });
        const rows = Array.isArray(feed?.items) ? feed.items : Array.isArray(feed?.rows) ? feed.rows : [];
        rows.forEach((row) => {
          if (row?.id) transactionIds.push(String(row.id));
        });
        hasMore = Boolean(feed?.has_more ?? feed?.meta?.has_more);
        page += 1;
      }
      if (!transactionIds.length) {
        setBookkeepingReconsideration({ loading: false, message: "No selected-month Needs Review transactions remain.", error: "" });
        await Promise.all([loadBookkeepingFeedCounts(), loadPostingReview()]);
        return;
      }
      const result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/reconsider`, {
        method: "POST",
        body: {
          month,
          transaction_ids: [...new Set(transactionIds)],
          auto_approve: true,
          allow_ai_categorization: false,
          allow_qbo_account_create: false,
          source: "monthly_review_reconsideration",
        },
      });
      const examined = Number(result?.examined ?? result?.reviewed_this_month ?? 0);
      const changed = Number(result?.suggestion_changed ?? 0);
      const promoted = Number(result?.moved_to_handled ?? result?.moved_to_handled_this_month ?? 0);
      const remained = Number(result?.remained_needs_review ?? 0);
      const skippedFinal = Number(result?.skipped_final_posted_matched ?? 0);
      const failed = Number(result?.failed ?? 0);
      const reasonSummary = Object.entries(result?.reason_counts || {})
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .map(([reason, count]) => `${count} ${String(reason).replaceAll("_", " ")}`)
        .join(", ");
      const remainingThisMonth = Number(result?.remaining_needs_review_this_month ?? result?.skipped ?? 0);
      const allHistoryRemaining = Number(result?.remaining_needs_review_all_months ?? 0);
      const backlogSuffix = allHistoryRemaining > remainingThisMonth
        ? ` ${allHistoryRemaining} Needs Review across all imported months.`
        : "";
      await Promise.all([
        loadDetail(),
        loadSourceLedger(),
        loadBusinesses(),
        loadBookkeepingFeedCounts(),
        loadPostingReview(),
        ...Object.keys(BOOKKEEPING_FEED_CONFIG).map((status) => (
          bookkeepingFeeds[status]?.expanded ? loadBookkeepingFeed(status, { reset: true }) : Promise.resolve()
        )),
      ]);
      setBookkeepingReconsideration({
        loading: false,
        error: "",
        message: `Re-evaluation complete for ${formatMonth(month)}: ${examined} examined, ${changed} suggestions changed, ${promoted} moved to Handled, ${remained} remained in Needs Review, ${skippedFinal} skipped as final/posted/matched, and ${failed} failed.${reasonSummary ? ` Reasons: ${reasonSummary}.` : ""} ${remainingThisMonth} now need review for ${formatMonthShort(month)}.${backlogSuffix}`,
      });
    } catch (e) {
      setBookkeepingReconsideration({
        loading: false,
        message: "",
        error: e?.body?.message || e?.message || "Could not re-evaluate Needs Review transactions.",
      });
    }
  }, [bookkeepingFeeds, loadBookkeepingFeed, loadBookkeepingFeedCounts, loadBusinesses, loadDetail, loadPostingReview, loadSourceLedger, month, selectedBusinessId]);

  const refreshAfterFeedAction = useCallback(async () => {
    await Promise.all([
      loadDetail(),
      loadSourceLedger(),
      loadQboPnlSnapshot(),
      loadBusinesses(),
      loadBookkeepingFeedCounts(),
      loadPostingReview(),
    ]);
    await Promise.all(Object.keys(BOOKKEEPING_FEED_CONFIG).map((status) => (
      bookkeepingFeeds[status]?.expanded ? loadBookkeepingFeed(status, { reset: true }) : Promise.resolve()
    )));
  }, [bookkeepingFeeds, loadBookkeepingFeed, loadBookkeepingFeedCounts, loadBusinesses, loadDetail, loadPostingReview, loadQboPnlSnapshot, loadSourceLedger]);

  const refreshHandledAfterDuplicateReview = useCallback(async () => {
    // A saved duplicate decision changes Handled evidence, not the review run.
    // Keep the page and existing rows mounted while refreshing this feed.
    await Promise.all([
      loadBookkeepingFeed("handled", { reset: true }),
      loadBookkeepingFeedCounts(),
    ]);
  }, [loadBookkeepingFeed, loadBookkeepingFeedCounts]);

  const refreshAfterRecovery = useCallback(async () => {
    await Promise.all([
      loadBookkeepingFeedCounts(),
      loadBookkeepingFeed("handled", { reset: true }),
      loadBookkeepingFeed("needs_review", { reset: true }),
    ]);
  }, [loadBookkeepingFeed, loadBookkeepingFeedCounts]);

  const openPostingEligibilityRecheck = useCallback(async () => {
    if (!detail?.run?.id) return;
    setPostingEligibilityRecheck({ open: true, loading: true, executing: false, preview: null, result: null, error: "", errorCode: "", requestId: "" });
    try {
      const preview = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/bookkeeping/posting-eligibility-preview`, { method: "POST", body: {} });
      setPostingEligibilityRecheck({ open: true, loading: false, executing: false, preview, result: null, error: "", errorCode: "", requestId: "" });
    } catch (error) {
      setPostingEligibilityRecheck({ open: true, loading: false, executing: false, preview: null, result: null, error: error?.body?.message || error?.message || "Could not preview posting eligibility.", errorCode: error?.body?.error || "posting_eligibility_preview_failed", requestId: error?.body?.request_id || "" });
    }
  }, [detail?.run?.id]);

  const executePostingEligibilityRecheckAction = useCallback(async ({ scheduleAutomaticallyEligible = true, distinctChargeConfirmations = [] } = {}) => {
    const preview = postingEligibilityRecheck.preview;
    if (!detail?.run?.id || !preview?.preview_version || postingEligibilityRecheck.executing || postingEligibilityRecheck.outcomeUnconfirmed) return;
    const idempotencyKey = globalThis.crypto?.randomUUID?.();
    if (!idempotencyKey) return setPostingEligibilityRecheck((current) => ({ ...current, error: "A secure request identifier could not be created." }));
    const executionUrl = `/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/bookkeeping/posting-eligibility-executions`;
    setPostingEligibilityRecheck((current) => ({ ...current, executing: true, error: "", notice: "", recovering: false }));
    let result;
    try {
      result = await safeFetch(executionUrl, {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
        body: { preview_version: preview.preview_version, idempotency_key: idempotencyKey, schedule_automatically_eligible: scheduleAutomaticallyEligible, distinct_charge_confirmations: distinctChargeConfirmations },
      });
    } catch (error) {
      const ambiguous = !error?.status && (["NETWORK_ERROR", "REQUEST_TIMEOUT"].includes(error?.code) || ["TypeError", "AbortError", "TimeoutError"].includes(error?.name));
      if (!ambiguous) {
        setPostingEligibilityRecheck((current) => ({ ...current, executing: false, preview: error?.body?.preview || preview, error: error?.body?.message || error?.message || "Could not recheck posting eligibility." }));
        return;
      }
      setPostingEligibilityRecheck((current) => ({ ...current, recovering: true, error: "" }));
      const recovered = await recoverPostingEligibilityExecution(`${executionUrl}/${encodeURIComponent(idempotencyKey)}`);
      if (recovered.status !== "completed") {
        setPostingEligibilityRecheck((current) => ({
          ...current, executing: false, recovering: false, outcomeUnconfirmed: true,
          result: recovered.status === "failed" ? recovered.result : null,
          error: recovered.status === "failed" ? "Could not safely recheck posting eligibility. No provider calls were made." : "",
          notice: recovered.status === "failed" ? "" : "The connection ended before the outcome could be confirmed. Refresh the preview before trying again.",
        }));
        return;
      }
      result = recovered.result;
      setPostingEligibilityRecheck((current) => ({ ...current, notice: "Recheck completed successfully. The connection ended before confirmation was received." }));
    }
    setPostingEligibilityRecheck((current) => ({ ...current, executing: false, recovering: false, result, error: "" }));
    // Feed refresh failures must not turn a confirmed mutation into a network failure.
    await refreshAfterFeedAction().catch(() => null);
  }, [detail?.run?.id, postingEligibilityRecheck.executing, postingEligibilityRecheck.outcomeUnconfirmed, postingEligibilityRecheck.preview, refreshAfterFeedAction]);

  const patchBookkeepingFeedsAfterApproval = useCallback((row, accountId, result = {}) => {
    const transactionId = row?.id;
    if (!transactionId) return;
    const targetAccount = result?.target_account || findSourceLedgerAccount(sourceLedger, accountId) || {};
    const nextRow = buildLocallyPatchedBookkeepingRow(row, {
      accountId,
      targetAccount,
      categorization: result?.categorization,
      status: result?.categorization?.status || "approved",
      pipelineStatusKey: "handled_not_posted",
    });
    setBookkeepingFeeds((current) => patchBookkeepingFeedsAfterApprovalState(current, row, accountId, result, sourceLedger));
    setSourceLedger((current) => patchSourceLedgerTransaction(current, nextRow));
  }, [sourceLedger]);

  const patchBookkeepingFeedsAfterReclassification = useCallback((row, accountId, result = {}) => {
    const transactionId = row?.id;
    if (!transactionId) return;
    const targetAccount = result?.target_account || findSourceLedgerAccount(sourceLedger, accountId) || {};
    const nextRow = buildLocallyPatchedBookkeepingRow(row, {
      accountId,
      targetAccount,
      categorization: result?.categorization,
      status: result?.categorization?.status || row.status || "approved",
    });
    setBookkeepingFeeds((current) => patchBookkeepingFeedsAfterReclassificationState(current, row, accountId, result, sourceLedger));
    setSourceLedger((current) => patchSourceLedgerTransaction(current, nextRow));
  }, [sourceLedger]);

  const handleMirrorConfirmCreditCardPaymentMatch = useCallback(async (row, targetQboAccountId, targetTransactionId = null) => {
    if (!selectedBusinessId || !row?.id || !targetQboAccountId) return;
    const key = `ccmatch:${row.id}`;
    setBusyFeedActions((current) => ({ ...current, [key]: true }));
    setCcPaymentActionState((current) => ({ ...current, [row.id]: { loading: true, error: "" } }));
    try {
      const result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(row.id)}/credit-card-payment/confirm-match`, {
        method: "POST",
        body: {
          month,
          resolution: "match_credit_card_payment",
          target_qbo_account_id: targetQboAccountId,
          target_transaction_id: targetTransactionId,
        },
      });
      if (result?.ok === false) {
        const err = new Error(result.message || result.error || "No matching opposite-side payment was found yet.");
        err.body = result;
        throw err;
      }
      setCcPaymentActionState((current) => {
        const next = { ...current };
        delete next[row.id];
        return next;
      });
      await loadBookkeepingFeedCounts();
      await Promise.all(Object.keys(BOOKKEEPING_FEED_CONFIG).map((status) => (
        bookkeepingFeeds[status]?.expanded ? loadBookkeepingFeed(status, { reset: true }) : Promise.resolve()
      )));
      if (result?.pair?.id) {
        setBookkeepingReconsideration({ loading: false, error: "", message: "Credit Card Payment matched. QBO Transfer posting remains separate." });
      }
    } catch (e) {
      setCcPaymentActionState((current) => ({
        ...current,
        [row.id]: {
          loading: false,
          error: e?.body?.message || e?.message || "No matching opposite-side payment was found yet.",
          candidates: e?.body?.candidates || [],
        },
      }));
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  }, [bookkeepingFeeds, loadBookkeepingFeed, loadBookkeepingFeedCounts, month, selectedBusinessId]);

  const refreshExpandedBookkeepingFeeds = useCallback(async () => {
    await loadBookkeepingFeedCounts();
    await Promise.all(Object.keys(BOOKKEEPING_FEED_CONFIG).map((status) => (
      bookkeepingFeeds[status]?.expanded ? loadBookkeepingFeed(status, { reset: true }) : Promise.resolve()
    )));
  }, [bookkeepingFeeds, loadBookkeepingFeed, loadBookkeepingFeedCounts]);

  const handleMirrorInspectIncomingDepositMatch = useCallback(async (transactionId) => {
    if (!selectedBusinessId || !transactionId) return;
    setIncomingDepositMatchActionState((current) => ({ ...current, [transactionId]: { loading: true, status: "matching", error: "" } }));
    try {
      const result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(transactionId)}/incoming-deposit-match/refresh`, {
        method: "POST",
        body: { month, resolution: "match_existing_qbo" },
        timeoutMs: 20_000,
      });
      if (result?.ok === false) throw new Error(result.message || result.error || "Could not refresh the QuickBooks match.");
      const proposalState = result?.result?.status || result?.workflow_state || "idle";
      setIncomingDepositMatchActionState((current) => ({ ...current, [transactionId]: { loading: false, status: proposalState, workflowState: result?.workflow_state || null, error: "" } }));
      await refreshExpandedBookkeepingFeeds();
    } catch (error) {
      const failure = incomingDepositLookupFailure({
        code: error?.body?.code || error?.body?.error || error?.code,
        name: error?.name,
        message: error?.message,
      });
      setIncomingDepositMatchActionState((current) => ({
        ...current,
        [transactionId]: { loading: false, status: failure.outcome, error: failure.message },
      }));
    }
  }, [month, refreshExpandedBookkeepingFeeds, selectedBusinessId]);

  const handleMirrorRejectIncomingDepositMatch = useCallback(async (transactionId, matchId) => {
    if (!selectedBusinessId || !transactionId || !matchId) return;
    setIncomingDepositMatchActionState((current) => ({ ...current, [transactionId]: { loading: true, status: "matching", error: "" } }));
    try {
      const result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(transactionId)}/incoming-deposit-match/${encodeURIComponent(matchId)}/reject`, {
        method: "POST",
        body: { month },
      });
      if (result?.ok === false) throw new Error(result.message || result.error || "Could not reject the QuickBooks match.");
      setIncomingDepositMatchActionState((current) => ({ ...current, [transactionId]: { loading: false, status: "rejected", error: "" } }));
      await refreshExpandedBookkeepingFeeds();
    } catch (error) {
      setIncomingDepositMatchActionState((current) => ({ ...current, [transactionId]: { loading: false, status: "error", error: error?.message || "Could not reject the QuickBooks match." } }));
    }
  }, [month, refreshExpandedBookkeepingFeeds, selectedBusinessId]);

  const handleMirrorConfirmIncomingDepositMatch = useCallback(async (transactionId, matchId, row, selection = {}) => {
    if (!selectedBusinessId || !transactionId || !matchId) return;
    setIncomingDepositMatchActionState((current) => ({ ...current, [transactionId]: { loading: true, status: "matching", error: "" } }));
    try {
      const result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(transactionId)}/incoming-deposit-match/${encodeURIComponent(matchId)}/confirm`, {
        method: "POST",
        body: {
          month,
          resolution: "match_existing_qbo",
          expected_bank_updated_at: row?.updated_at || null,
          qbo_entity_id: selection?.qboEntityId || null,
          qbo_entity_type: selection?.qboEntityType || null,
          qbo_entities: selection?.qboEntities || null,
        },
      });
      if (result?.ok === false) throw new Error(result.message || result.error || "Could not confirm the QuickBooks match.");
      setIncomingDepositMatchActionState((current) => ({ ...current, [transactionId]: { loading: false, status: "success", matchedAt: new Date().toISOString(), error: "" } }));
      if (detail?.run?.id) {
        await runMonthlyReviewTransactionRecovery({
          request: safeFetch,
          runId: detail.run.id,
          businessId: selectedBusinessId,
          transactionId,
        });
      }
      await loadBookkeepingFeedCounts();
      await Promise.all([
        loadBookkeepingFeed("needs_review", { reset: true }),
        loadBookkeepingFeed("matched", { reset: true }),
      ]);
    } catch (error) {
      setIncomingDepositMatchActionState((current) => ({ ...current, [transactionId]: { loading: false, error: error?.message || "Could not confirm the QuickBooks match." } }));
    }
  }, [detail?.run?.id, loadBookkeepingFeed, loadBookkeepingFeedCounts, month, selectedBusinessId]);

  const handleMirrorResolutionChange = useCallback(async (row, resolution, systemSuggestedResolution) => {
    if (!selectedBusinessId || !row?.id) return;
    await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(row.id)}/resolution`, {
      method: "PUT",
      body: {
        month,
        resolution,
        system_suggested_resolution: systemSuggestedResolution,
      },
    });
  }, [month, selectedBusinessId]);

  const handlePendingResolution = useCallback(async (row, action, payload = {}) => {
    if (!selectedBusinessId || !row?.id) throw new Error("Missing pending transaction context.");
    const base = `/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(row.id)}/pending-resolution`;
    if (action === "load") return safeFetch(`${base}?month=${encodeURIComponent(month)}`);
    const response = await safeFetch(`${base}/${encodeURIComponent(action)}`, {
      method: "POST",
      body: { ...payload, month, idempotency_key: pendingResolutionRequestKey({ businessId: selectedBusinessId, transactionId: row.id, action, payload }) },
      timeoutMs: action === "refresh-status" ? 45_000 : 20_000,
    });
    await refreshPendingResolutionFeeds({ counts: loadBookkeepingFeedCounts,
      pending: () => loadBookkeepingFeed("pending", { reset: true }),
      needsReview: () => loadBookkeepingFeed("needs_review", { reset: true }) });
    return response;
  }, [loadBookkeepingFeed, loadBookkeepingFeedCounts, month, selectedBusinessId]);

  const handleMirrorMarkCreditCardPayment = useCallback(async (row) => {
    if (!selectedBusinessId || !row?.id) return;
    const key = `ccmark:${row.id}`;
    setBusyFeedActions((current) => ({ ...current, [key]: true }));
    setCcPaymentActionState((current) => ({ ...current, [row.id]: { loading: true, error: "" } }));
    try {
      await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(row.id)}/credit-card-payment/mark`, {
        method: "POST",
        body: { month },
      });
      setCcPaymentActionState((current) => {
        const next = { ...current };
        delete next[row.id];
        return next;
      });
      await refreshExpandedBookkeepingFeeds();
    } catch (e) {
      setCcPaymentActionState((current) => ({
        ...current,
        [row.id]: {
          loading: false,
          error: e?.body?.message || e?.message || "Could not switch this row to credit-card payment matching.",
        },
      }));
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  }, [month, refreshExpandedBookkeepingFeeds, selectedBusinessId]);

  const handleMirrorRejectCreditCardPayment = useCallback(async (row) => {
    if (!selectedBusinessId || !row?.id) return;
    const key = `ccreject:${row.id}`;
    setBusyFeedActions((current) => ({ ...current, [key]: true }));
    setCcPaymentActionState((current) => ({ ...current, [row.id]: { loading: true, error: "" } }));
    try {
      await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(row.id)}/credit-card-payment/reject`, {
        method: "POST",
        body: { month },
      });
      setCcPaymentActionState((current) => {
        const next = { ...current };
        delete next[row.id];
        return next;
      });
      await refreshExpandedBookkeepingFeeds();
    } catch (e) {
      setCcPaymentActionState((current) => ({
        ...current,
        [row.id]: {
          loading: false,
          error: e?.body?.message || e?.message || "Could not switch this row back to regular COA review.",
        },
      }));
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  }, [month, refreshExpandedBookkeepingFeeds, selectedBusinessId]);

  const runBookkeepingFeedAction = useCallback(async (actionKey, row, accountId = null, options = {}) => {
    if (!detail?.run?.id || !row?.id) return;
    const transactionId = row.id;
    const routeBase = `/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/transactions/${encodeURIComponent(transactionId)}`;
    const actionId = `${actionKey}:${transactionId}`;
    setBusyFeedActions((current) => ({ ...current, [actionId]: true }));
    setBusyFeedAction(actionId);
    setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: "" }));
    setError("");
    try {
      let result = null;
      const learnReusableRule = bookkeepingRulePreferences?.[transactionId] !== false;
      if (actionKey === "approve") {
        if (!accountId) throw new Error("Choose a GL account before approving.");
        const selectedAccount = mirrorFeedAccounts.find((account) => String(account.id) === String(accountId));
        const expenseRefund = isExpenseRefundSelection(row, selectedAccount);
        result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/bookkeeping/transactions/${encodeURIComponent(transactionId)}/approve`, {
          method: "POST",
          body: {
            final_qbo_account_id: accountId,
            month,
            reason: "Approved from Monthly Review Needs Review feed.",
            resolution: "categorize_new",
            duplicate_risk_acknowledged: options?.duplicateRiskAcknowledged === true,
            verified_distinct_purchase: options?.verifiedDistinctPurchase === true,
            verified_purchase_snapshot: options?.verifiedDistinctPurchase === true ? {
              transaction_id: transactionId, date: row.date, amount: Number(row.signed_amount ?? row.amount),
              direction: row.direction, plaid_account_id: row.plaid_account_id || row.plaidAccountId,
            } : null,
            duplicate_override: options?.duplicateOverride === true,
            reviewed_candidates: options?.reviewedCandidates || [],
            post_to_qbo_anyway: options?.postToQboAnyway === true,
            learn_reusable_rule: learnReusableRule,
            only_this_transaction: learnReusableRule === false,
            credit_card_inflow_resolution: options?.creditCardInflowResolution || null,
            expense_refund_confirmed: expenseRefund,
          },
        });
      } else if (actionKey === "reclassify") {
        if (!accountId) throw new Error("Choose a GL account before reclassifying.");
        result = await safeFetch(`${routeBase}/account`, {
          method: "PATCH",
          body: {
            final_qbo_account_id: accountId,
            reason: "Reclassified from Monthly Review Handled feed.",
            learn_reusable_rule: learnReusableRule,
            only_this_transaction: learnReusableRule === false,
          },
        });
      } else if (actionKey === "post") {
        await safeFetch(`${routeBase}/post-qbo`, { method: "POST" });
      } else if (actionKey === "retry") {
        await safeFetch(`${routeBase}/retry-qbo-sync`, { method: "POST" });
      }
      if (actionKey === "approve" && options?.postToQboAnyway === true) {
        const finalResult = result?.final_result;
        setBookkeepingFeedActionErrors((current) => ({
          ...current,
          [transactionId]: finalResult?.message || "Posting in progress. QuickBooks has not yet confirmed the transaction.",
        }));
        await refreshAfterFeedAction();
      } else if (actionKey === "approve" && options?.duplicateOverride === true) {
        setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: result?.message || "Review saved. Ready to preview posting." }));
        await refreshHandledAfterDuplicateReview();
      } else if (actionKey === "approve") {
        patchBookkeepingFeedsAfterApproval(row, accountId, result);
      } else if (actionKey === "reclassify") {
        patchBookkeepingFeedsAfterReclassification(row, accountId, result);
      } else {
        await refreshAfterFeedAction();
      }
      if ((actionKey === "approve" || actionKey === "reclassify") && result?.reusable_rule?.rule) {
        setBookkeepingFeedActionErrors((current) => ({
          ...current,
          [transactionId]: "Rule created · Undo · Manage rule",
        }));
      }
      return result;
    } catch (e) {
      const reasonCode = e?.body?.reason_code || e?.body?.error || "";
      const explanation = e?.body?.message || e?.message || "Could not complete bookkeeping action.";
      const message = actionKey === "approve" ? explanation : reasonCode && !explanation.includes(reasonCode)
        ? `${explanation} (${reasonCode})`
        : explanation;
      if (actionKey === "approve" || actionKey === "reclassify") {
        setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: message }));
      } else {
        setError(message);
      }
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[actionId];
        return next;
      });
      setBusyFeedAction("");
    }
  }, [bookkeepingRulePreferences, detail?.run?.id, month, mirrorFeedAccounts, patchBookkeepingFeedsAfterApproval, patchBookkeepingFeedsAfterReclassification, refreshAfterFeedAction, refreshHandledAfterDuplicateReview, selectedBusinessId]);

  const recoverBookkeepingFeedRow = useCallback(async (event, row) => {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const transactionId = row?.id || row?.transaction_id;
    const runId = detail?.run?.id;
    if (!runId || !selectedBusinessId || !transactionId) {
      setBookkeepingFeedActionErrors((current) => ({
        ...current,
        [transactionId || "recovery"]: "Recovery scope is unavailable. Refresh Monthly Review and try again.",
      }));
      return;
    }
    const actionId = `recover:${transactionId}`;
    if (busyFeedActions[actionId]) return;
    setBusyFeedActions((current) => ({ ...current, [actionId]: true }));
    setBusyFeedAction(actionId);
    setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: "" }));
    try {
      const outcome = await runMonthlyReviewTransactionRecovery({
        request: safeFetch,
        runId,
        businessId: selectedBusinessId,
        transactionId,
        refreshPersistedFeeds: refreshAfterRecovery,
      });
      setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: outcome.message }));
    } catch (e) {
      const reasonCode = e?.body?.reason_code || e?.body?.error || "";
      const explanation = e?.body?.message || e?.message || "Could not recover this transaction.";
      setBookkeepingFeedActionErrors((current) => ({
        ...current,
        [transactionId]: reasonCode && !explanation.includes(reasonCode) ? `${explanation} (${reasonCode})` : explanation,
      }));
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[actionId];
        return next;
      });
      setBusyFeedAction("");
    }
  }, [busyFeedActions, detail?.run?.id, refreshAfterRecovery, selectedBusinessId]);

  const openManualPostingWorkflow = useCallback(async (intent, row) => {
    if (!selectedBusinessId || !row?.id) return;
    const actionId = `${intent}:${row.id}`;
    if (busyFeedActions[actionId]) return;
    setBookkeepingFeedActionErrors((current) => ({ ...current, [row.id]: "" }));
    setBusyFeedActions((current) => ({ ...current, [actionId]: true }));
    setBusyFeedAction(actionId);
    try {
      if (!detail?.run?.id) throw new Error("Monthly Review posting context is unavailable.");
      if (intent === "confirm_type") {
        setManualPostingRequest({ intent, transaction: row });
        return;
      }
      const response = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/transactions/${encodeURIComponent(row.id)}/post-qbo-preview`);
      setManualPostingRequest({ intent, transaction: { ...row, posting_preview: response?.preview || null } });
    } catch (error) {
      if (row.recovery_from_recheck) setError(error?.body?.message || error?.message || "Could not load recovery options. Refresh the review and retry.");
      setBookkeepingFeedActionErrors((current) => ({ ...current, [row.id]: error?.body?.message || error?.message || "Could not prepare a safe QuickBooks posting preview." }));
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[actionId];
        return next;
      });
      setBusyFeedAction("");
    }
  }, [busyFeedActions, detail?.run?.id, selectedBusinessId]);

  useEffect(() => {
    const selected = manualPostingRequest?.transaction;
    const handled = bookkeepingFeeds.handled;
    if (!selected?.id || selected.recovery_from_recheck || !handled?.loaded) return;
    const requestBusy = Boolean(busyFeedActions[`${manualPostingRequest.intent || "post"}:${selected.id}`]);
    const stillPresent = (handled.rows || []).some((row) => String(row?.id) === String(selected.id));
    if (!stillPresent && !requestBusy) {
      setManualPostingRequest(null);
      setError("The selected transaction changed during refresh. Reopen it from the current Monthly Review list.");
    }
  }, [bookkeepingFeeds.handled, busyFeedActions, manualPostingRequest]);

  const setManualPostingBusy = useCallback((transactionId, busy, intent) => {
    const actionId = `${intent || "post"}:${transactionId}`;
    setBusyFeedActions((current) => {
      const next = { ...current };
      if (busy) next[actionId] = true;
      else delete next[actionId];
      return next;
    });
    setBusyFeedAction(busy ? actionId : "");
  }, []);

  const patchManualPostingRow = useCallback((transactionId, updater, { remove = false } = {}) => {
    setBookkeepingFeeds((current) => Object.fromEntries(Object.entries(current).map(([key, feed]) => {
      const rows = feed?.rows || [];
      const containsRow = rows.some((row) => String(row?.id) === String(transactionId));
      if (!containsRow) return [key, feed];
      return [key, {
        ...feed,
        rows: remove
          ? rows.filter((row) => String(row?.id) !== String(transactionId))
          : rows.map((row) => String(row?.id) === String(transactionId) ? updater(row) : row),
      }];
    })));
  }, []);

  const completeManualPostingWorkflow = useCallback(async (outcome) => {
    const transactionId = outcome?.transaction?.id;
    const intent = outcome?.intent || "post";
    let terminalOperation = null;
    try {
      if (outcome?.type === "failed" && outcome.transaction?.id) {
        const message = outcome.response?.message || outcome.error?.body?.message || outcome.error?.message || "QuickBooks did not post this transaction.";
        setBookkeepingFeedActionErrors((current) => ({ ...current, [outcome.transaction.id]: message }));
      }
      if (outcome?.type === "resolution_saved" && transactionId) {
        setBookkeepingFeedActionErrors((current) => ({
          ...current,
          [transactionId]: outcome.response?.message || "Type saved; eligibility rechecked.",
        }));
      }
      if (outcome?.type === "queued" && outcome.response?.status_url && transactionId) {
        setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: "Posting to QuickBooks…" }));
        let operation = outcome.response;
        for (let attempt = 0; attempt < 60 && operation?.outcome === "processing"; attempt += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 1000));
          operation = await safeFetch(outcome.response.status_url, { cache: "no-store" });
        }
        terminalOperation = operation;
        const message = operation?.outcome === "posted"
          ? `Posted to QuickBooks${operation.qbo_entity_type ? ` as ${operation.qbo_entity_type}` : ""}${operation.qbo_reference ? ` ${operation.qbo_reference}` : ""}.`
          : operation?.outcome === "reconciliation_required"
            ? "QuickBooks reconciliation is required before another posting attempt."
            : operation?.outcome === "failed"
              ? operation?.message || operation?.operation?.failure_message || "QuickBooks did not post this transaction."
              : "Posting is still in progress. Refresh Monthly Review to check its durable operation.";
        setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: message }));
      }
      if (transactionId) {
        if (["posted", "matched"].includes(outcome?.type) || terminalOperation?.outcome === "posted") {
          patchManualPostingRow(transactionId, (row) => row, { remove: true });
        } else if (terminalOperation?.outcome === "failed") {
          patchManualPostingRow(transactionId, (row) => ({
            ...row,
            post_error: terminalOperation?.operation?.failure_code || terminalOperation?.failure_code || "qbo_posting_failed",
            qbo_posting_lifecycle: {
              key: "failed",
              label: "Posting failed",
              tone: "danger",
              detail: terminalOperation?.message || terminalOperation?.operation?.failure_message || "QuickBooks did not post this transaction.",
              request_id: outcome.response?.request_id || outcome.response?.operation_id || null,
            },
          }));
        } else if (outcome?.type === "queued") {
          patchManualPostingRow(transactionId, (row) => ({
            ...row,
            qbo_posting_lifecycle: {
              key: "posting",
              label: "Posting requested",
              tone: "warning",
              detail: `Checking QuickBooks · Request ${outcome.response?.request_id || outcome.response?.operation_id || "saved"}`,
            },
          }));
        }
        await loadBookkeepingFeedCounts();
      }
    } finally {
      setManualPostingRequest(null);
      if (transactionId) setManualPostingBusy(transactionId, false, intent);
    }
  }, [loadBookkeepingFeedCounts, patchManualPostingRow, setManualPostingBusy]);

  const monthlyReviewManualPostRequest = useCallback(async (row, options = {}) => {
    if (!detail?.run?.id || !row?.id) throw new Error("Monthly Review posting context is unavailable.");
    const route = `/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/transactions/${encodeURIComponent(row.id)}/post-qbo`;
    if (options.refreshPreview) return safeFetch(`${route}-preview`, { cache: "no-store" });
    return safeFetch(route, {
      method: "POST",
      body: {
        separate_charge_confirmed: options.separateChargeConfirmed === true,
        reviewed_candidates: options.reviewedCandidates || [],
        reconcile_receipt: options.reconcileReceipt === true,
        confirmed_execution: options.confirmedExecution === true,
        preview_token: options.previewToken || null,
        approved_final_account_id: options.approvedFinalAccountId || null,
        confirm_post_anyway: options.confirmPostAnyway === true,
        duplicate_challenge_id: options.duplicateChallengeId || null,
        duplicate_check_override_token: options.duplicateCheckOverrideToken || null,
      },
    });
  }, [detail?.run?.id]);

  const monthlyReviewSaveCreditTypeRequest = useCallback(async (row, resolution, details = {}) => {
    if (!detail?.run?.id || !row?.id) throw new Error("Monthly Review posting context is unavailable.");
    return safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/transactions/${encodeURIComponent(row.id)}/credit-card-inflow-resolution`, {
      method: "PUT",
      body: {
        resolution,
        selected_qbo_account_id: details.selectedQboAccountId || null,
        selected_qbo_account_name: details.selectedQboAccountName || null,
        expected_updated_at: row.updated_at || null,
        standalone_refund_acknowledged: details.standaloneRefundAcknowledged === true,
      },
    });
  }, [detail?.run?.id]);

  const monthlyReviewLinkRequest = useCallback(async (row, candidate) => {
    if (!selectedBusinessId || !row?.id) throw new Error("Monthly Review posting context is unavailable.");
    return safeFetch(`/api/bookkeeping/posting/transactions/${encodeURIComponent(row.id)}/link-existing`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-business-id": selectedBusinessId,
        "x-bizzi-monthly-review-action": "link-existing",
      },
      body: {
        business_id: selectedBusinessId,
        qbo_txn_id: candidate?.qbo_txn_id,
        qbo_txn_type: candidate?.qbo_txn_type,
      },
    });
  }, [selectedBusinessId]);

  const handleMirrorConfirmLoanPaymentSplit = useCallback(async (row, split) => {
    if (!selectedBusinessId || !row?.id) return;
    const transactionId = row.id;
    const actionId = `loan-split:${transactionId}`;
    setBusyFeedActions((current) => ({ ...current, [actionId]: true }));
    setBusyFeedAction(actionId);
    setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: "" }));
    try {
      await safeFetch(`/api/bookkeeping/loan-payments/${encodeURIComponent(transactionId)}/confirm-split`, {
        method: "POST",
        body: {
          businessId: selectedBusinessId,
          ...split,
        },
      });
      await refreshExpandedBookkeepingFeeds();
    } catch (e) {
      setBookkeepingFeedActionErrors((current) => ({
        ...current,
        [transactionId]: e?.body?.message || e?.message || "Could not save loan split.",
      }));
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[actionId];
        return next;
      });
      setBusyFeedAction("");
    }
  }, [refreshExpandedBookkeepingFeeds, selectedBusinessId]);

  const handleMirrorConfirmSplitTransaction = useCallback(async (row, split) => {
    if (!selectedBusinessId || !row?.id) return;
    const transactionId = row.id;
    const actionId = `split-transaction:${transactionId}`;
    setBusyFeedActions((current) => ({ ...current, [actionId]: true }));
    setBusyFeedAction(actionId);
    setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: "" }));
    try {
      await safeFetch(`/api/bookkeeping/transactions/${encodeURIComponent(transactionId)}/confirm-split`, {
        method: "POST",
        body: {
          businessId: selectedBusinessId,
          resolution: "split_transaction",
          split,
        },
      });
      await refreshExpandedBookkeepingFeeds();
    } catch (e) {
      setBookkeepingFeedActionErrors((current) => ({
        ...current,
        [transactionId]: e?.body?.message || e?.message || "Could not save split.",
      }));
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[actionId];
        return next;
      });
      setBusyFeedAction("");
    }
  }, [refreshExpandedBookkeepingFeeds, selectedBusinessId]);

  const handleMirrorTreatLoanPaymentAsRegular = useCallback(async (row) => {
    if (!selectedBusinessId || !row?.id) return;
    const transactionId = row.id;
    const actionId = `loan-regular:${transactionId}`;
    setBusyFeedActions((current) => ({ ...current, [actionId]: true }));
    setBusyFeedAction(actionId);
    setBookkeepingFeedActionErrors((current) => ({ ...current, [transactionId]: "" }));
    try {
      await safeFetch(`/api/bookkeeping/loan-payments/${encodeURIComponent(transactionId)}/treat-as-regular`, {
        method: "POST",
        body: { businessId: selectedBusinessId },
      });
      await refreshExpandedBookkeepingFeeds();
    } catch (e) {
      setBookkeepingFeedActionErrors((current) => ({
        ...current,
        [transactionId]: e?.body?.message || e?.message || "Could not switch back to regular transaction handling.",
      }));
    } finally {
      setBusyFeedActions((current) => {
        const next = { ...current };
        delete next[actionId];
        return next;
      });
      setBusyFeedAction("");
    }
  }, [refreshExpandedBookkeepingFeeds, selectedBusinessId]);

  useEffect(() => {
    if (!detail?.run?.id) return undefined;
    let cancelled = false;
    const refreshLock = async () => {
      try {
        const data = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/lock`, {
          method: "POST",
        });
        if (!cancelled) setActiveLock(data?.lock || null);
      } catch (e) {
        if (!cancelled) setError(e?.body?.message || e?.message || "Could not acquire monthly review lock.");
      }
    };
    refreshLock();
    const timer = window.setInterval(refreshLock, 120000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [detail?.run?.id]);

  const updateSection = async (section, patch) => {
    if (!detail?.run?.id || !section?.section_key) return;
    setBusySection(section.section_key);
    setError("");
    try {
      await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/sections/${encodeURIComponent(section.section_key)}`, {
        method: "PATCH",
        body: {
          status: patch.status ?? section.status,
          notes: patch.notes ?? section.notes ?? "",
        },
      });
      await loadDetail();
      await loadBusinesses();
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not update section.");
    } finally {
      setBusySection("");
    }
  };

  const patchQboPnlReclassPresentation = useCallback(({ transaction, targetAccount }) => {
    if (!transaction?.id || !targetAccount?.id) return;
    const amount = Number(transaction.amount || 0);
    const oldAccountId = String(transaction.qbo_account_id || "");
    const targetAccountId = String(targetAccount.id || "");
    if (!oldAccountId || oldAccountId === targetAccountId || !Number.isFinite(amount)) return;
    const nextTxn = {
      ...transaction,
      qbo_account_id: targetAccountId,
      qbo_account_name: targetAccount.name || targetAccount.fullyQualifiedName || targetAccount.FullyQualifiedName || transaction.qbo_account_name,
      metadata: {
        ...(transaction.metadata || {}),
        optimistic_pnl_reclass: true,
        previous_qbo_account_id: oldAccountId,
      },
    };
    setQboPnlSnapshot((current) => patchQboPnlSnapshotForReclass(current, {
      transaction,
      nextTransaction: nextTxn,
      targetAccount,
      amount,
    }));
    setQboPnlAccountDetails((current) => patchQboPnlDetailCachesForReclass(current, {
      snapshotId: qboPnlSnapshotIdRef.current,
      transaction,
      nextTransaction: nextTxn,
      oldAccountId,
      targetAccount,
      amount,
    }));
  }, []);

  const updateTransactionAccount = async (transaction, accountId, options = {}) => {
    const transactionId = options.transactionId || (options.requireBizziLinked ? transaction?.bizzi_transaction_id : transaction?.id || transaction?.bizzi_transaction_id);
    if (!detail?.run?.id || !transactionId || !accountId) return null;
    const account = (sourceLedger?.chart_accounts || []).find((item) => String(item.id) === String(accountId));
    if (!account) return null;
    setBusyTransaction(transactionId);
    setError("");
    try {
      const result = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/transactions/${encodeURIComponent(transactionId)}/account`, {
        method: "PATCH",
        body: {
          final_qbo_account_id: account.id,
          final_qbo_account_name: account.name,
          reason: "Adjusted GL account during monthly human review.",
        },
      });
      if (options.pnlOnly) {
        setQboPnlRefreshMessage(result?.tax_workspace_update?.status === "pending"
          ? "Books saved; Tax update pending. Tax will retry automatically."
          : "Saved. Tax deductions are updating.");
        const expectedReclass = buildExpectedPnlReclassState(qboPnlSnapshot, transaction, account);
        patchQboPnlReclassPresentation({ transaction, targetAccount: account });
        void refreshQboPnlSnapshot({ afterReclassification: true, silent: true, expectedReclass });
        return { ...result, ok: true, transaction_id: transactionId, target_account: result?.target_account || account };
      }
      await loadSourceLedger();
      await loadDetail();
      await loadBusinesses();
      await refreshQboPnlSnapshot({ afterReclassification: true });
      return { ok: true, transaction_id: transactionId };
    } catch (e) {
      setError(friendlyReclassificationError(e));
      if (options.throwOnError) throw e;
      return null;
    } finally {
      setBusyTransaction("");
    }
  };

  const retryQboSync = async (transaction) => {
    if (!detail?.run?.id || !transaction?.id) return;
    setRetryingTransaction(transaction.id);
    setError("");
    try {
      await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/transactions/${encodeURIComponent(transaction.id)}/retry-qbo-sync`, {
        method: "POST",
      });
      await loadSourceLedger();
      await loadDetail();
      await loadBusinesses();
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not retry QBO sync.");
    } finally {
      setRetryingTransaction("");
    }
  };

  const resolveCanonicalCoaDecision = async (decision, action) => {
    if (!selectedBusinessId || !decision?.canonical_account_key) return;
    const actionKey = `canonical-coa:${decision.canonical_account_key}:${action}`;
    setBusyAction(actionKey);
    setError("");
    try {
      const path = action === "use_existing"
        ? `/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/canonical-coa/${encodeURIComponent(decision.canonical_account_key)}/use-existing`
        : `/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/canonical-coa/${encodeURIComponent(decision.canonical_account_key)}/create-preferred`;
      const body = action === "use_existing"
        ? { month, qbo_account_id: decision.candidate_qbo_account_id }
        : { month, reviewed_candidate_qbo_account_id: decision.candidate_qbo_account_id || null };
      await safeFetch(path, { method: "POST", body });
      await loadDetail();
      await loadSourceLedger();
      await loadBusinesses();
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not resolve canonical account decision.");
    } finally {
      setBusyAction("");
    }
  };

  const resolveCanonicalVendorDecision = async (row, action) => {
    if (!selectedBusinessId || !row?.canonical_vendor_id) return;
    const actionKey = `canonical-vendor:${row.canonical_vendor_id}:${action}`;
    setBusyAction(actionKey);
    setError("");
    try {
      const path = action === "use_existing"
        ? `/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/canonical-vendors/${encodeURIComponent(row.canonical_vendor_id)}/use-existing`
        : `/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/canonical-vendors/${encodeURIComponent(row.canonical_vendor_id)}/create-bizzi-vendor`;
      const body = action === "use_existing"
        ? { month, qbo_vendor_id: row.candidate_qbo_vendor_id || row.qbo_vendor_id }
        : { month, transaction_id: row.transaction_id || null };
      const result = await safeFetch(path, { method: "POST", body });
      setDetail((current) => patchResolvedCanonicalVendor(current, row, action, result));
      // The mutation response is authoritative. Reconcile affected transaction state in the
      // background instead of holding this row behind three broad workspace reloads.
      void loadSourceLedger();
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not resolve canonical vendor decision.");
    } finally {
      setBusyAction("");
    }
  };

  const approveOperatorResponse = async (response, accountId) => {
    if (!selectedBusinessId || !response?.request_id || !accountId) return;
    const account = findSourceLedgerAccount(sourceLedger, accountId);
    if (!account) return;
    const requestId = String(response.request_id);
    if (operatorResponseApprovalInFlightRef.current.has(requestId)) return;
    operatorResponseApprovalInFlightRef.current.add(requestId);
    const actionKey = `operator-response:${requestId}`;
    setBusyOperatorResponseActions((current) => ({ ...current, [requestId]: true }));
    setOperatorResponseActionErrors((current) => ({ ...current, [requestId]: "" }));
    setBusyAction(actionKey);
    setError("");
    try {
      const result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/operator-responses/${encodeURIComponent(response.request_id)}/approve`, {
        method: "POST",
        body: {
          month,
          final_qbo_account_id: account.id,
          reason: "Approved from monthly Operator Response review.",
        },
      });
      const targetAccount = result?.target_account || account;
      const sourceRow = buildBookkeepingRowFromOperatorResponse(response);
      const patchResult = { ...result, target_account: targetAccount };
      const patchedRow = buildLocallyPatchedBookkeepingRow(sourceRow, {
        accountId: targetAccount.id,
        targetAccount,
        categorization: result?.categorization,
        status: result?.bookkeeping_status || result?.categorization?.status || "approved",
        pipelineStatusKey: "handled_not_posted",
      });
      setDetail((current) => patchOperatorResponseApprovalInDetail(current, requestId));
      setBookkeepingFeeds((current) => patchBookkeepingFeedsAfterApprovalState(
        current,
        sourceRow,
        targetAccount.id,
        patchResult,
        sourceLedger
      ));
      setSourceLedger((current) => patchSourceLedgerTransaction(current, patchedRow));
    } catch (e) {
      setOperatorResponseActionErrors((current) => ({
        ...current,
        [requestId]: e?.body?.message || e?.message || "Could not approve Operator Response.",
      }));
    } finally {
      operatorResponseApprovalInFlightRef.current.delete(requestId);
      setBusyOperatorResponseActions((current) => {
        const next = { ...current };
        delete next[requestId];
        return next;
      });
      setBusyAction((current) => (current === actionKey ? "" : current));
    }
  };

  const openTransactionHistory = async (transaction) => {
    if (!detail?.run?.id || !transaction?.id) return;
    setHistoryDrawer({ open: true, transaction, rows: [], loading: true });
    setError("");
    try {
      const data = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/transactions/${encodeURIComponent(transaction.id)}/history`);
      setHistoryDrawer({ open: true, transaction, rows: Array.isArray(data?.history) ? data.history : [], loading: false });
    } catch (e) {
      setHistoryDrawer((current) => ({ ...current, loading: false }));
      setError(e?.body?.message || e?.message || "Could not load transaction history.");
    }
  };

  const requestFinalizeReview = () => {
    if (!detail?.run?.id || detail?.stamp) return;
    setFinalizeOpenItems(null);
    setConfirmOpenItems(false);
    setConfirmFinalizeOpen(true);
  };

  const finalizeReview = async (withOpenItems = false) => {
    if (!detail?.run?.id || detail?.stamp || finalizeSubmittingRef.current) return;
    finalizeSubmittingRef.current = true;
    if (!finalizeRequestIdRef.current) finalizeRequestIdRef.current = globalThis.crypto?.randomUUID?.() || `${Date.now()}-0000-4000-8000-000000000000`;
    setFinalizing(true);
    setError("");
    try {
      const result = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/finalize`, {
        method: "POST",
        headers: { "x-idempotency-key": finalizeRequestIdRef.current },
        body: { notes: finalizeNotes, request_id: finalizeRequestIdRef.current, approve_with_open_items: withOpenItems === true, open_items_token: withOpenItems === true ? finalizeOpenItems?.token : undefined },
      });
      setDetail((current) => current ? { ...current, run: result?.run || current.run, stamp: result?.stamp || current.stamp } : current);
      setBusinesses((current) => current.map((business) => business.id === selectedBusinessId
        ? { ...business, review_status: "finalized", finalized_at: result?.run?.finalized_at || new Date().toISOString() }
        : business));
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("bizzy:financial-review-stamp-updated"));
      }
      setConfirmFinalizeOpen(false);
      finalizeRequestIdRef.current = null;
    } catch (e) {
      if (e?.body?.open_items) {
        setFinalizeOpenItems(e.body.open_items);
        setConfirmOpenItems(false);
      }
      const requestId = e?.body?.request_id;
      const message = e?.body?.message || e?.message || "Could not finalize monthly review.";
      setError(requestId ? `${message} Request ID: ${requestId}` : message);
      if (e?.code === "NETWORK_ERROR" || (!e?.body && /network error|failed to fetch/i.test(String(e?.message || "")))) {
        try {
          const hydrated = await loadDetail();
          if (hydrated?.stamp || hydrated?.run?.status === "finalized") {
            finalizeRequestIdRef.current = null;
            setConfirmFinalizeOpen(false);
          }
        } catch {
          // Preserve the same idempotency key until status can be hydrated safely.
        }
      }
    } finally {
      finalizeSubmittingRef.current = false;
      setFinalizing(false);
    }
  };

  const publishMonthlyReport = async () => {
    if (!detail?.run?.id) return;
    if (["published_outdated", "published_legacy_unverified"].includes(detail?.pnl_report?.status) && typeof window !== "undefined" && !window.confirm("Generate an updated report from the current QuickBooks snapshot? Viewing the existing report does not require this update.")) return;
    setBusyAction("publish-report");
    setError("");
    try {
      if (!publishRequestIdRef.current) publishRequestIdRef.current = globalThis.crypto?.randomUUID?.() || `${Date.now()}-0000-4000-8000-000000000000`;
      const result = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/pull-pnl`, {
        method: "POST",
        body: { request_id: publishRequestIdRef.current },
      });
      setDetail((current) => current ? { ...current, pnl_report: result?.report_state || current.pnl_report } : current);
      publishRequestIdRef.current = null;
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not publish the monthly report.");
    } finally {
      setBusyAction("");
    }
  };

  const viewPublishedMonthlyReport = async () => {
    if (!selectedBusinessId) return;
    setBusyAction("view-report");
    setError("");
    const reportTab = typeof window !== "undefined" ? window.open("about:blank", "_blank") : null;
    try {
      const result = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(selectedBusinessId)}/pnl-report/view?month=${encodeURIComponent(month)}`);
      if (!result?.signed_url) throw new Error("Published report URL was unavailable.");
      if (reportTab && !reportTab.closed) reportTab.location.assign(result.signed_url);
      else window.open(result.signed_url, "_blank", "noopener,noreferrer");
    } catch (e) {
      if (reportTab && !reportTab.closed) reportTab.close();
      setError(e?.body?.message || e?.message || "Could not open the published monthly report.");
    } finally {
      setBusyAction("");
    }
  };

  const verifyPublishedMonthlyReport = async () => {
    if (!detail?.run?.id) return;
    setBusyAction("verify-report");
    setError("");
    try {
      const result = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/reconcile-pnl-source`, { method: "POST" });
      setDetail((current) => current ? { ...current, pnl_report: result?.report_state || current.pnl_report } : current);
    } catch (e) {
      setError(e?.body?.message || e?.message || "The published report source could not be verified safely. Publish an explicit update only if approval requires a current report.");
    } finally {
      setBusyAction("");
    }
  };

  const openCustomerApp = async () => {
    if (!selectedBusinessId) return;
    setBusyAction("customer-view");
    setCustomerViewError("");
    setError("");
    const placeholderTab = typeof window !== "undefined" ? window.open("about:blank", "_blank") : null;
    try {
      const returnUrl = buildMonthlyReviewReturnUrl({ month, businessId: selectedBusinessId });
      const data = await safeFetch("/api/admin/customer-view/sessions", {
        method: "POST",
        body: {
          business_id: selectedBusinessId,
          source: "monthly_review",
          return_url: returnUrl,
        },
      });
      const handoffUrl = data?.handoff_url || data?.handoffUrl;
      if (!handoffUrl) throw new Error("Admin View handoff URL was missing.");
      if (placeholderTab && !placeholderTab.closed) {
        placeholderTab.location.assign(handoffUrl);
      } else {
        window.open(handoffUrl, "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      if (placeholderTab && !placeholderTab.closed) placeholderTab.close();
      const message = e?.body?.message || e?.body?.error || e?.message || "Your Admin View session could not be created.";
      setCustomerViewError(message);
      setError("Could not open Admin View.");
    } finally {
      setBusyAction("");
    }
  };

  const prepareQueue = async () => {
    setBusyAction("bulk");
    setError("");
    try {
      await safeFetch("/api/admin/monthly-review/bulk/ensure", {
        method: "POST",
        body: { month },
      });
      await loadBusinesses();
      await loadDetail();
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not prepare monthly queue.");
    } finally {
      setBusyAction("");
    }
  };

  const saveAssignment = async () => {
    if (!detail?.run?.id) return;
    setBusyAction("assign");
    setError("");
    try {
      await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/assignment`, {
        method: "PATCH",
        body: {
          assigned_reviewer_email: assignmentEmail,
          assignment_notes: assignmentNotes,
        },
      });
      await loadDetail();
      await loadBusinesses();
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not assign reviewer.");
    } finally {
      setBusyAction("");
    }
  };

  const createReminder = async () => {
    if (!detail?.run?.id) return;
    setBusyAction("reminder");
    setError("");
    try {
      await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/reminders`, {
        method: "POST",
        body: {
          message: reminderMessage,
          due_at: reminderDueAt ? new Date(reminderDueAt).toISOString() : null,
        },
      });
      await loadDetail();
      await loadBusinesses();
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not create reminder.");
    } finally {
      setBusyAction("");
    }
  };

  const reopenReview = async () => {
    if (!detail?.run?.id) return;
    setBusyAction("reopen");
    setError("");
    try {
      await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/reopen`, {
        method: "POST",
        body: { notes: "Reopened from monthly review console." },
      });
      await loadDetail();
      await loadBusinesses();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("bizzy:financial-review-stamp-updated"));
      }
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not reopen review.");
    } finally {
      setBusyAction("");
    }
  };

  const exportPacket = async () => {
    if (!detail?.run?.id) return;
    setBusyAction("export");
    setError("");
    try {
      const data = await safeFetch(`/api/admin/monthly-review/runs/${encodeURIComponent(detail.run.id)}/export`);
      const body = data?.html || JSON.stringify(data?.packet || data, null, 2);
      const isHtml = Boolean(data?.html);
      const blob = new Blob([body], { type: isHtml ? "text/html" : "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `monthly-review-${selectedBusiness?.business_name || "business"}-${month}.${isHtml ? "html" : "json"}`.replace(/[^a-z0-9_.-]+/gi, "-");
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e?.body?.message || e?.message || "Could not export review packet.");
    } finally {
      setBusyAction("");
    }
  };

  if (blocked) {
    return (
      <div className="min-h-screen bg-app px-4 py-10 text-white">
        <div className="mx-auto max-w-2xl rounded-2xl border border-white/10 bg-white/[0.05] p-6 shadow-[0_18px_50px_rgba(0,0,0,0.35)]">
          <div className="flex items-center gap-3 text-lg font-semibold">
            <Lock className="h-5 w-5 text-amber-200" />
            Internal access required
          </div>
          <p className="mt-2 text-sm text-white/65">
            This monthly review console is restricted to Bizzi internal admin users.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-monthly-review-scroll fixed inset-0 bg-app px-4 py-5 pb-10 text-white md:px-8">
      <div className="mx-auto max-w-[1680px] space-y-5">
        <header data-monthly-review-header style={{ zIndex: 30 }} className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full border border-emerald-300/18 bg-emerald-300/[0.07] px-3 py-1 text-xs text-emerald-100/90">
              <ShieldCheck className="h-3.5 w-3.5" />
              Internal Review
            </div>
            <h1 className="mt-3 text-2xl font-semibold tracking-[0.16em] text-white">Monthly Review</h1>
            <p className="mt-2 max-w-2xl text-sm text-white/55">Month-close queue, source ledger, evidence, and finalization.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <MonthDropdown
              value={month}
              options={monthOptions}
              disabled={loadingAvailablePeriods && monthOptions.length === 0}
              onChange={selectMonth}
            />
            <select
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value);
                setDetail(null);
                setSourceLedger(null);
              }}
              className={SELECT_CLASS}
            >
              {QUEUE_STATUS_OPTIONS.map((option) => (
                <option key={option.value} value={option.value} className="bg-[#101216] text-white">
                  {option.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={prepareQueue}
              disabled={busyAction === "bulk"}
              className="inline-flex items-center gap-2 rounded-xl border border-white/12 bg-white/[0.06] px-3 py-2 text-sm text-white/80 hover:bg-white/[0.1] disabled:opacity-50"
            >
              {busyAction === "bulk" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ClipboardCheck className="h-4 w-4" />}
              Prepare Queue
            </button>
	            <button
	              type="button"
	              onClick={() => {
	                loadBusinesses();
                  loadAvailablePeriods();
	                loadDetail();
	                loadQboPnlSnapshot();
	                loadConnectedAccounts();
                  refreshBookkeepingFeeds();
	              }}
              className="inline-flex items-center gap-2 rounded-xl border border-white/12 bg-white/[0.06] px-3 py-2 text-sm text-white/80 hover:bg-white/[0.1]"
            >
              <RefreshCcw className={`h-4 w-4 ${loadingBusinesses || loadingDetail ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </header>

        {error ? (
          <div className="rounded-xl border border-amber-300/25 bg-amber-300/10 px-4 py-3 text-sm text-amber-100">
            {error}
          </div>
        ) : null}

        <div className="space-y-4">
          <aside className="rounded-2xl border border-white/10 bg-white/[0.035] p-3 shadow-[0_18px_50px_rgba(0,0,0,0.24)]">
            <div className="mb-2 flex items-center justify-between">
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-white/45">Businesses</div>
                <div className="text-sm text-white/70">{displayBusinesses.length} in queue</div>
              </div>
              {loadingBusinesses ? <Loader2 className="h-4 w-4 animate-spin text-white/60" /> : null}
            </div>

            <div className="flex gap-2 overflow-x-auto pb-1">
              {displayBusinesses.map((business) => (
                <button
                  key={business.id}
                  type="button"
                  onClick={() => selectBusiness(business.id)}
                  className={`min-w-[280px] max-w-[360px] rounded-xl border px-3 py-3 text-left transition ${
                    business.id === selectedBusinessId
                      ? "border-emerald-300/35 bg-emerald-300/[0.1]"
                      : "border-white/8 bg-black/15 hover:border-white/18 hover:bg-white/[0.05]"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-white">{business.business_name || "Unnamed business"}</div>
                      <div className="mt-1 truncate text-xs text-white/45">{business.industry || "No industry"}</div>
                      {business.last_review_updated_at ? (
                        <div className="mt-1 truncate text-[11px] text-white/40">Updated {formatShortDate(business.last_review_updated_at)}</div>
                      ) : null}
                    </div>
                    <StatusPill status={business.review_status} />
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-white/45">
                    <span>{getBusinessQueueSubtext(business)}</span>
                    {Number(business.blocked_sections || 0) > 0 ? (
                      <span className="text-amber-200">{business.blocked_sections} blocked</span>
                    ) : business.last_reminder_at ? (
                      <span>Reminder {formatShortDate(business.last_reminder_at)}</span>
                    ) : null}
                  </div>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
                    <div
                      className="h-full rounded-full bg-emerald-300"
                      style={{ width: `${getBusinessQueueProgress(business)}%` }}
                    />
                  </div>
                </button>
              ))}
            </div>
          </aside>

          <main className="rounded-2xl border border-white/10 bg-white/[0.035] p-5 shadow-[0_18px_50px_rgba(0,0,0,0.26)]">
            {loadingDetail ? (
              <div className="flex min-h-[460px] items-center justify-center text-white/60">
                <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                Loading review...
              </div>
            ) : !selectedBusiness ? (
              <div className="rounded-xl border border-white/8 bg-black/15 p-8 text-center text-white/55">
                Select a business to start reviewing.
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-col gap-4 border-b border-white/10 pb-4 xl:flex-row xl:items-start xl:justify-between">
                  <div className="min-w-0">
                    <h2 className="text-xl font-semibold text-white">{selectedBusiness.business_name}</h2>
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-white/60">
                      <span>{formatMonth(month)}</span>
                      <span className="h-1 w-1 rounded-full bg-white/35" />
                      <StatusPill status={selectedReviewStatus.key} label={selectedReviewStatus.label} />
                    </div>
                    {selectedPeriod?.isPartialStartMonth && selectedPeriod?.booksStartDate ? (
                      <p className="mt-1 text-xs font-medium text-amber-100/80">
                        Partial month · Books begin {formatDate(selectedPeriod.booksStartDate)}
                      </p>
                    ) : null}
                    {detail?.stamp ? <ReviewedStamp stamp={detail.stamp} month={month} /> : null}
                    {detail?.run?.assigned_reviewer_email ? (
                      <p className="mt-1 text-xs text-white/45">Assigned to {detail.run.assigned_reviewer_email}</p>
                    ) : null}
                    {activeLock?.active ? (
                      <p className="mt-1 text-xs text-emerald-100/75">
                        Active editor: {activeLock.email || "Internal reviewer"} until {formatShortTime(activeLock.expires_at)}
                      </p>
                    ) : null}
                    {customerViewError ? (
                      <p className="mt-2 rounded-lg border border-rose-300/18 bg-rose-300/[0.08] px-2 py-1 text-xs text-rose-100">
                        {customerViewError}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 xl:justify-end">
                    <button
                      type="button"
                      onClick={openCustomerApp}
                      disabled={!selectedBusinessId || busyAction === "customer-view"}
                      title={selectedBusinessId ? "Open this customer's Books Review with controlled Admin Bookkeeping Access." : "Select a business first."}
                      className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-white/12 bg-white/[0.045] px-4 py-2 text-sm font-semibold text-white/82 shadow-sm transition hover:border-white/22 hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {busyAction === "customer-view" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
                      Open Bookkeeping Access
                    </button>
                    {["published_current", "published_legacy_unverified", "published_outdated"].includes(detail?.pnl_report?.status) ? (
                      <div className="flex flex-col items-end gap-1">
                        <button
                          type="button"
                          onClick={viewPublishedMonthlyReport}
                          disabled={busyAction === "view-report"}
                          className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-cyan-400/20 bg-cyan-950/35 px-4 py-2 text-sm font-semibold text-cyan-50 shadow-sm transition hover:border-cyan-300/32 hover:bg-cyan-900/42 disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          {busyAction === "view-report" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
                          View Published P&amp;L
                        </button>
                        {detail?.pnl_report?.report?.monthly_review_published_at ? <span className="text-[11px] text-white/45">Published {formatShortDate(detail.pnl_report.report.monthly_review_published_at)} at {formatShortTime(detail.pnl_report.report.monthly_review_published_at)}</span> : null}
                        {detail?.pnl_report?.status !== "published_current" ? (
                          <button type="button" onClick={detail?.pnl_report?.status === "published_legacy_unverified" ? verifyPublishedMonthlyReport : publishMonthlyReport} disabled={["publish-report", "verify-report"].includes(busyAction)} className="text-[11px] font-semibold text-cyan-100/75 underline-offset-2 hover:underline disabled:opacity-45">
                            {["publish-report", "verify-report"].includes(busyAction) ? "Checking…" : detail?.pnl_report?.status === "published_outdated" ? "Publish Updated P&L Report" : "Verify report source"}
                          </button>
                        ) : null}
                        {detail?.pnl_report?.status === "published_outdated" ? <span className="text-[11px] font-medium text-amber-200/80">Underlying report source changed after publication</span> : null}
                        {detail?.pnl_report?.status === "published_legacy_unverified" ? <span className="text-[11px] font-medium text-white/45">Published report · source freshness not yet verified</span> : null}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={publishMonthlyReport}
                        disabled={busyAction === "publish-report" || detail?.pnl_report?.status === "publishing" || !detail?.run?.id}
                        className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-cyan-400/20 bg-cyan-950/35 px-4 py-2 text-sm font-semibold text-cyan-50 shadow-sm transition hover:border-cyan-300/32 hover:bg-cyan-900/42 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {busyAction === "publish-report" || detail?.pnl_report?.status === "publishing" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCcw className="h-4 w-4" />}
                        {detail?.pnl_report?.status === "publication_failed" ? "Retry P&L Publication" : "Publish Final P&L Report PDF"}
                      </button>
                    )}
                    {detail?.stamp ? (
                      <button
                        type="button"
                        onClick={reopenReview}
                        disabled={busyAction === "reopen"}
                        className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-amber-500/24 bg-amber-950/34 px-4 py-2 text-sm font-semibold text-amber-50 shadow-sm transition hover:border-amber-400/36 hover:bg-amber-900/40 disabled:opacity-45"
                      >
                        {busyAction === "reopen" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
                        Reopen Month
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={requestFinalizeReview}
                        disabled={!canRequestApproval}
                        className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-emerald-400/24 bg-emerald-950/40 px-4 py-2 text-sm font-semibold text-emerald-50 shadow-sm transition hover:border-emerald-300/36 hover:bg-emerald-900/46 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {finalizing ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                        Approve {formatMonthShort(month)} Books
                      </button>
                    )}
                  </div>
                </div>

	                <ConnectedAccountsPanel
	                  data={connectedAccounts}
	                  loading={loadingConnectedAccounts}
	                  error={connectedAccountsError}
	                  onRefresh={loadConnectedAccounts}
	                />

                <MonthlyReviewActionsBoundary
                  correlationId={renderCorrelationIdRef.current}
                  resetKey={`${selectedBusinessId}:${month}:feeds`}
                  onRetry={refreshBookkeepingFeeds}
                >
                <BookkeepingFeedMirrorPanels
                  feeds={bookkeepingFeeds}
                  loadingCounts={loadingBookkeepingCounts}
                  countsError={bookkeepingCountsError}
                  reconsideration={bookkeepingReconsideration}
                  postingReview={postingReview}
                  postingReviewOptions={postingReviewOptions}
                  postingReviewAction={postingReviewAction}
                  postingReviewProgress={postingReviewProgress}
                  postingReviewNotice={postingReviewNotice}
                  expandedPostingReviewGroup={expandedPostingReviewGroup}
                  onToggle={toggleBookkeepingFeed}
                  onLoadMore={(status) => loadBookkeepingFeed(status)}
                  onRefresh={refreshBookkeepingFeeds}
                  onReconsider={runBookkeepingReconsideration}
                  onRecheckPostingEligibility={openPostingEligibilityRecheck}
                  postingEligibilityRecheck={postingEligibilityRecheck}
                  recheckAuthorized={!blocked}
                  recheckContextReady={Boolean(detail?.run?.id && selectedBusinessId && /^\d{4}-\d{2}$/.test(month))}
                  onTogglePostingReview={togglePostingReview}
                  onRefreshPostingReview={loadPostingReview}
                  onPostingReviewOptionChange={(groupId, patch) => {
                    setPostingReviewOptions((current) => ({
                      ...(current || {}),
                      [groupId]: { ...(current?.[groupId] || {}), ...(patch || {}) },
                    }));
                  }}
                  onApprovePostingReviewGroup={approvePostingReviewGroup}
                  onRetryPostingReviewItem={retryPostingReviewItem}
                  postingReviewItemActions={postingReviewItemActions}
                  onTogglePostingReviewGroup={setExpandedPostingReviewGroup}
                  accounts={mirrorFeedAccounts}
                  paymentAccountsLoaded={paymentAccountsLoaded}
                  loadingPaymentAccounts={loadingPaymentAccounts}
                  paymentAccountsError={paymentAccountsError}
                  busyAction={busyFeedAction}
                  busyActions={busyFeedActions}
                  rowErrors={bookkeepingFeedActionErrors}
                  learningPreferences={bookkeepingRulePreferences}
                  onLearningPreferenceChange={(transactionId, enabled) => {
                    setBookkeepingRulePreferences((current) => ({ ...current, [transactionId]: enabled }));
                  }}
                  onApprove={(row, accountId, options) => runBookkeepingFeedAction("approve", row, accountId, options)}
                  onReclassify={(row, accountId) => runBookkeepingFeedAction("reclassify", row, accountId)}
                  onPost={(row, permittedAction) => openManualPostingWorkflow(permittedAction === "confirm_type" ? "confirm_type" : "post", row)}
                  onRetry={(row) => openManualPostingWorkflow("retry", row)}
                  onRecover={recoverBookkeepingFeedRow}
                  onConfirmCcPaymentMatch={handleMirrorConfirmCreditCardPaymentMatch}
                  onMarkCcPayment={handleMirrorMarkCreditCardPayment}
                  onRejectCcPayment={handleMirrorRejectCreditCardPayment}
                  onConfirmLoanPaymentSplit={handleMirrorConfirmLoanPaymentSplit}
                  onConfirmSplitTransaction={handleMirrorConfirmSplitTransaction}
                  onTreatLoanPaymentAsRegular={handleMirrorTreatLoanPaymentAsRegular}
                  ccPaymentActionState={ccPaymentActionState}
                  incomingDepositMatchActionState={incomingDepositMatchActionState}
                  onInspectIncomingDepositMatch={handleMirrorInspectIncomingDepositMatch}
                  onConfirmIncomingDepositMatch={handleMirrorConfirmIncomingDepositMatch}
                  onRejectIncomingDepositMatch={handleMirrorRejectIncomingDepositMatch}
                  onResolutionChange={handleMirrorResolutionChange}
                  onResolvePending={pendingResolutionAdmin ? handlePendingResolution : undefined}
                  onCreateAccount={createMonthlyReviewQboAccount}
                  onCreatedAccountSelect={injectSourceLedgerAccount}
                  accountTypes={qboAccountTypes}
                />
                </MonthlyReviewActionsBoundary>
	
	                {Array.isArray(detail?.changed_since_finalized) && detail.changed_since_finalized.length ? (
                  <div className="rounded-2xl border border-amber-300/20 bg-amber-300/[0.07] p-4">
                    <div className="text-sm font-semibold text-amber-100">Changed since finalized</div>
                    <div className="mt-2 grid gap-2 md:grid-cols-2">
                      {detail.changed_since_finalized.map((item) => (
                        <div key={item.section_key} className="rounded-xl border border-amber-300/15 bg-black/20 px-3 py-2 text-xs text-amber-50/85">
                          <span className="font-semibold">{item.label}:</span> {item.previous_value || "none"} → {item.current_value || "none"}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                <SourceLedgerPanel
                  snapshot={qboPnlSnapshot}
                  loading={loadingQboPnl}
                  error={qboPnlError}
                  refreshing={refreshingQboPnl}
                  refreshMessage={qboPnlRefreshMessage}
                  accountDetails={qboPnlAccountDetails}
                  accounts={sourceLedger?.chart_accounts || []}
                  busyTransaction={busyTransaction}
                  businessId={selectedBusinessId}
                  month={month}
                  accountSearch={accountSearch}
                  onAccountSearch={setAccountSearch}
                  onRefresh={() => refreshQboPnlSnapshot()}
                  onLoadAccountTransactions={loadQboPnlAccountTransactions}
                  onAccountChange={updateTransactionAccount}
                  onCreateAccount={createMonthlyReviewQboAccount}
                  onAccountCreated={injectSourceLedgerAccount}
                  accountTypes={qboAccountTypes}
                />

                <CollapsedReviewSection key={`tax-${selectedBusinessId}-${month}`} title="Tax Classification Review">
                  <TaxClassificationReviewWorkspace businessId={selectedBusinessId} taxYear={Number(month.slice(0, 4))} />
                </CollapsedReviewSection>

                <CollapsedReviewSection key={`reconciliation-${selectedBusinessId}-${month}`} title="Plaid to QBO Reconciliation">
                  <ReconciliationTracePanel ledger={sourceLedger} loading={loadingLedger} />
                </CollapsedReviewSection>

                <CollapsedReviewSection key={`OperatorResponsesPanel-${selectedBusinessId}-${month}`} title="Operator Responses">
                  <OperatorResponsesPanel
                    data={detail?.operator_responses}
                    accounts={sourceLedger?.chart_accounts || []}
                    busyAction={busyAction}
                    busyActions={busyOperatorResponseActions}
                    rowErrors={operatorResponseActionErrors}
                    onApprove={approveOperatorResponse}
                    onCreateAccount={createMonthlyReviewQboAccount}
                    onAccountCreated={injectSourceLedgerAccount}
                    accountTypes={qboAccountTypes}
                  />
                </CollapsedReviewSection>

                <CollapsedReviewSection key={`CanonicalCoaReviewPanel-${selectedBusinessId}-${month}`} title="Chart of Accounts">
                  <CanonicalCoaReviewPanel
                    data={detail?.canonical_chart_of_accounts}
                    accounts={sourceLedger?.chart_accounts || []}
                    busyAction={busyAction}
                    onResolve={resolveCanonicalCoaDecision}
                  />
                </CollapsedReviewSection>
                <CollapsedReviewSection key={`CanonicalVendorReviewPanel-${selectedBusinessId}-${month}`} title="Vendors">
                  <CanonicalVendorReviewPanel
                    data={detail?.canonical_vendors}
                    busyAction={busyAction}
                    onResolve={resolveCanonicalVendorDecision}
                  />
                </CollapsedReviewSection>
                <TransactionHistoryDrawer
                  state={historyDrawer}
                  onClose={() => setHistoryDrawer({ open: false, transaction: null, rows: [], loading: false })}
                />
                <FinalizeConfirmModal
                  open={confirmFinalizeOpen}
                  month={month}
                  businessName={selectedBusiness?.business_name}
                  finalizing={finalizing}
                  onCancel={() => setConfirmFinalizeOpen(false)}
                  openItems={finalizeOpenItems}
                  confirmOpenItems={confirmOpenItems}
                  onReviewOpenItems={() => setConfirmOpenItems(true)}
                  onConfirm={() => finalizeReview(confirmOpenItems)}
                  onNavigate={(status) => { setConfirmFinalizeOpen(false); if (!bookkeepingFeeds[status]?.expanded) toggleBookkeepingFeed(status); document.getElementById(`monthly-review-feed-${status}`)?.scrollIntoView({ behavior: "smooth" }); }}
                />
                <PostingEligibilityRecheckModal
                  state={postingEligibilityRecheck}
                  businessName={selectedBusiness?.business_name || selectedBusiness?.name || "Selected business"}
                  month={month}
                  onClose={() => !postingEligibilityRecheck.executing && setPostingEligibilityRecheck((current) => ({ ...current, open: false }))}
                  onConfirm={executePostingEligibilityRecheckAction}
                  onRetry={openPostingEligibilityRecheck}
                  onRecover={(row) => {
                    setPostingEligibilityRecheck(current => ({ ...current, open: false }));
                    const saved = (bookkeepingFeeds.handled.rows || []).find(item => String(item.id) === String(row.transaction_id));
                    void openManualPostingWorkflow("post", { ...row, ...saved, id: row.transaction_id,
                      final_qbo_account_id: row.selected_gl_account_id, final_qbo_account_name: row.selected_gl_account,
                      recovery_from_recheck: true });
                  }}
                />
                <MonthlyReviewActionsBoundary
                  correlationId={renderCorrelationIdRef.current}
                  resetKey={`${selectedBusinessId}:${month}:manual-post`}
                  onRetry={() => setManualPostingRequest(null)}
                >
                  {manualPostingRequest?.transaction ? (
                    <ManualQuickBooksPostingWorkflow
                      businessId={selectedBusinessId}
                      transaction={manualPostingRequest.transaction}
                      intent={manualPostingRequest.intent || "post"}
                      postRequest={monthlyReviewManualPostRequest}
                      linkRequest={monthlyReviewLinkRequest}
                      saveCreditTypeRequest={monthlyReviewSaveCreditTypeRequest}
                      onClose={() => setManualPostingRequest(null)}
                      onBusyChange={setManualPostingBusy}
                      onComplete={completeManualPostingWorkflow}
                    />
                  ) : null}
                </MonthlyReviewActionsBoundary>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}

// Keep panels mounted while collapsed so reopening preserves in-progress selections.
function CollapsedReviewSection({ title, children }) {
  return (
    <details className="group/review rounded-2xl border border-white/10 bg-white/[0.025]">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-2xl px-4 py-4 text-sm font-semibold text-white/85 transition hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/50 [&::-webkit-details-marker]:hidden">
        <span>{title}</span>
        <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-emerald-200/70 transition-transform group-open/review:rotate-180" />
      </summary>
      <div className="border-t border-white/10 p-3">{children}</div>
    </details>
  );
}

function TaxClassificationReviewWorkspace({ businessId, taxYear }) {
  const [state, setState] = useState({ loading: true, error: "", workspace: null, reconciling: false, notice: "" });
  const [editor, setEditor] = useState(null);
  const load = useCallback(async () => {
    setState((current) => ({ ...current, loading: true, error: "" }));
    try {
      const payload = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(businessId)}/tax-classification-review?tax_year=${encodeURIComponent(taxYear)}`, { cache: "no-store" });
      setState((current) => ({ ...current, loading: false, workspace: payload.workspace }));
    } catch (error) {
      setState((current) => ({ ...current, loading: false, error: error?.message || "Could not load Tax Classification Review." }));
    }
  }, [businessId, taxYear]);
  useEffect(() => { load(); }, [load]);
  const reconcile = async () => {
    const requestId = `mrp-tax-reconcile:${businessId}:${taxYear}:${globalThis.crypto?.randomUUID?.() || Date.now()}`;
    setState((current) => ({ ...current, reconciling: true, error: "", notice: "" }));
    try {
      const payload = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(businessId)}/tax-classification-review/reconcile`, {
        method: "POST", headers: { "x-request-id": requestId }, body: { tax_year: taxYear, request_id: requestId },
      });
      setState((current) => ({ ...current, reconciling: false, notice: payload.outcome === "existing_active_run" ? "The current exact Tax evaluation run is already active." : "Exact Tax evaluation status was scheduled." }));
      await load();
    } catch (error) {
      setState((current) => ({ ...current, reconciling: false, error: error?.message || "Could not reconcile Tax evaluation status." }));
    }
  };
  const queues = state.workspace?.queues || {};
  const previewDecision = async () => {
    if (!editor?.group) return;
    setEditor((current) => ({ ...current, pending: true, error: "", preview: null }));
    const requestId = globalThis.crypto?.randomUUID?.() || `${Date.now()}`;
    try {
      const decision = { scope_type: editor.scopeType, decision_mode: editor.decisionMode, rule_id: editor.ruleId || null, reason: editor.reason,
        transaction_ids: editor.group.transactions.map((row) => row.transactionId) };
      const payload = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(businessId)}/tax-classification-review/preview`, {
        method: "POST", headers: { "x-request-id": requestId }, body: { tax_year: taxYear, group_id: editor.group.id, decision },
      });
      setEditor((current) => ({ ...current, pending: false, preview: payload.preview, decision }));
    } catch (error) {
      setEditor((current) => ({ ...current, pending: false, error: error?.message || "Could not preview this Tax decision." }));
    }
  };
  const confirmDecision = async () => {
    if (!editor?.preview || editor.pending) return;
    const operationId = editor.operationId || globalThis.crypto?.randomUUID?.();
    const requestId = editor.requestId || globalThis.crypto?.randomUUID?.();
    const decision = { ...editor.decision, scope_fingerprint: editor.preview.scopeFingerprint };
    setEditor((current) => ({ ...current, pending: true, operationId, requestId, error: "" }));
    try {
      await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(businessId)}/tax-classification-review/apply`, {
        method: "POST", headers: { "x-request-id": requestId }, body: { tax_year: taxYear, group_id: editor.group.id, decision, idempotency_key: operationId },
      });
      const affectedGroupId = editor.group.id;
      setEditor(null);
      setState((current) => ({ ...current, notice: "Tax treatment applied.", workspace: current.workspace ? { ...current.workspace, queues: Object.fromEntries(Object.entries(current.workspace.queues || {}).map(([key, groups]) => [key, (groups || []).filter((group) => group.id !== affectedGroupId)])) } : current.workspace }));
    } catch (error) {
      setEditor((current) => ({ ...current, pending: false, checking: true, error: "" }));
      try {
        const status = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(businessId)}/tax-classification-review/operations/${encodeURIComponent(operationId)}`, { cache: "no-store", headers: { "x-request-id": requestId } });
        if (status.operation?.status === "completed") { const affectedGroupId = editor.group.id; setEditor(null); setState((current) => ({ ...current, notice: "Tax treatment applied.", workspace: current.workspace ? { ...current.workspace, queues: Object.fromEntries(Object.entries(current.workspace.queues || {}).map(([key, groups]) => [key, (groups || []).filter((group) => group.id !== affectedGroupId)])) } : current.workspace })); return; }
      } catch { /* Preserve the operator's selections for an explicit retry/status check. */ }
      setEditor((current) => ({ ...current, checking: false, error: `${error?.message || "Could not confirm whether the Tax decision was saved."} Request ID: ${requestId}` }));
    }
  };
  const retryEvaluation = async (group) => {
    const requestId = globalThis.crypto?.randomUUID?.() || `${Date.now()}`;
    setState((current) => ({ ...current, error: "", notice: "" }));
    try {
      const payload = await safeFetch(`/api/admin/monthly-review/businesses/${encodeURIComponent(businessId)}/tax-classification-review/retry-evaluation`, {
        method: "POST", headers: { "x-request-id": requestId }, body: { tax_year: taxYear, group_id: group.id },
      });
      setState((current) => ({ ...current, notice: payload.result?.outcome === "existing_active_run" ? "An exact reevaluation is already active." : "Tax reevaluation requested." }));
      await load();
    } catch (error) { setState((current) => ({ ...current, error: `${error?.message || "Could not request Tax reevaluation."} Request ID: ${requestId}` })); }
  };
  const queueDefs = [
    ["tax_mappings_needed", "Tax mappings needed"], ["professional_review", "Professional review"],
    ["bookkeeping_review", "Bookkeeping review"], ["technical_failures", "Technical failures"],
    ["processing_retry_status", "Processing / retry status"], ["resolved_history", "Resolved history"],
  ];
  return <section className="rounded-2xl border border-emerald-300/15 bg-emerald-300/[0.035] p-4" data-tax-classification-review>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><div className="text-xs uppercase tracking-[0.14em] text-emerald-100/60">Tax Classification Review</div><p className="mt-1 text-sm text-white/55">Fixed-business operator queues grouped by stable QuickBooks GL account and reason.</p></div>
      <button type="button" onClick={reconcile} disabled={state.reconciling} className="rounded-xl border border-emerald-300/20 bg-emerald-300/10 px-3 py-2 text-xs font-semibold text-emerald-50 disabled:opacity-50">{state.reconciling ? "Reconciling…" : "Reconcile Tax evaluation status"}</button>
    </div>
    {state.error ? <div className="mt-3 text-xs text-amber-100" role="alert">{state.error}</div> : null}
    {state.notice ? <div className="mt-3 text-xs text-emerald-100" role="status">{state.notice}</div> : null}
    {state.loading ? <div className="flex min-h-28 items-center justify-center text-sm text-white/45"><Loader2 className="mr-2 h-4 w-4 animate-spin" />Loading Tax queues…</div> : <div className="mt-4 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
      {queueDefs.map(([key, label]) => <details key={key} className="rounded-xl border border-white/10 bg-black/15 p-3"><summary className="cursor-pointer text-sm font-semibold text-white/80">{label} · {(queues[key] || []).reduce((sum, group) => sum + Number(group.transactionCount || 0), 0)}</summary><div className="mt-2 space-y-2">{(queues[key] || []).map((group) => <div key={group.id} className="rounded-lg border border-white/[0.07] bg-black/15 p-2 text-xs"><div className="font-semibold text-white/78">{group.qboAccountName}</div><div className="mt-1 text-white/45">{group.transactionCount} transactions · {formatCurrency(group.grossAmount)} · {group.months.join(", ") || "No month"}</div><div className="mt-1 text-white/40">{group.reasonCode || "No safe reason code"}</div>{["tax_mappings_needed", "professional_review"].includes(key) && group.qboAccountId ? <button type="button" onClick={() => setEditor({ group, scopeType: "business_gl_tax_year", decisionMode: key === "professional_review" ? "professional_hold" : "tax_mapping", ruleId: "", reason: "", preview: null, pending: false, checking: false, error: "" })} className="mt-2 rounded-lg border border-emerald-300/20 bg-emerald-300/10 px-2 py-1 font-semibold text-emerald-50">Review treatment</button> : null}{key === "bookkeeping_review" ? <a href={group.transactions?.[0]?.bookkeepingReviewHref || "#"} className="mt-2 inline-block font-semibold text-sky-200 underline underline-offset-2">Open exact Books Review item</a> : null}{key === "technical_failures" ? <button type="button" onClick={() => retryEvaluation(group)} className="mt-2 rounded-lg border border-amber-300/20 bg-amber-300/10 px-2 py-1 font-semibold text-amber-50">Retry Tax evaluation</button> : null}</div>)}{!(queues[key] || []).length ? <div className="text-xs text-white/35">No items.</div> : null}</div></details>)}
    </div>}
    {editor ? <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-4" role="dialog" aria-modal="true" aria-label="Apply Tax treatment"><div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-white/15 bg-[#101412] p-5 shadow-2xl"><div className="flex items-start justify-between"><div><div className="text-xs uppercase tracking-[0.14em] text-emerald-100/60">Operator Tax decision</div><h3 className="mt-1 text-lg font-semibold text-white">{editor.group.qboAccountName}</h3></div><button type="button" disabled={editor.pending} onClick={() => setEditor(null)} className="rounded-full border border-white/10 px-2 py-1 text-white/60">×</button></div><div className="mt-4 grid gap-3 sm:grid-cols-2"><label className="text-xs text-white/60">Decision<select value={editor.decisionMode} onChange={(event) => setEditor((current) => ({ ...current, decisionMode: event.target.value, preview: null }))} className="mt-1 w-full rounded-lg border border-white/10 bg-[#0a0d0b] p-2 text-white"><option value="tax_mapping">Apply supported Tax treatment</option><option value="professional_hold">Professional review</option></select></label><label className="text-xs text-white/60">Scope<select value={editor.scopeType} onChange={(event) => setEditor((current) => ({ ...current, scopeType: event.target.value, preview: null }))} className="mt-1 w-full rounded-lg border border-white/10 bg-[#0a0d0b] p-2 text-white"><option value="exact_transactions">Exact selected transaction set</option><option value="business_gl_tax_year">This GL account for this business and tax year</option><option value="future_business_gl_tax_year">Current and future eligible transactions</option></select></label></div>{editor.decisionMode === "tax_mapping" ? <label className="mt-3 block text-xs text-white/60">Versioned Tax treatment<select value={editor.ruleId} onChange={(event) => setEditor((current) => ({ ...current, ruleId: event.target.value, preview: null }))} className="mt-1 w-full rounded-lg border border-white/10 bg-[#0a0d0b] p-2 text-white"><option value="">Select a supported treatment</option>{(state.workspace?.ruleOptions || []).map((rule) => <option key={rule.id} value={rule.id}>{rule.taxCategory} · {rule.deductibilityStatus} · {rule.deductiblePercent}% · {rule.version}</option>)}</select></label> : <div className="mt-3 rounded-xl border border-amber-300/15 bg-amber-300/[0.06] p-3 text-xs text-amber-50"><strong>Professional review</strong><div className="mt-1 text-white/55">The amount stays outside the estimate. No customer action is required.</div></div>}<label className="mt-3 block text-xs text-white/60">Internal audit reason<textarea maxLength={1000} value={editor.reason} onChange={(event) => setEditor((current) => ({ ...current, reason: event.target.value, preview: null }))} className="mt-1 min-h-20 w-full rounded-lg border border-white/10 bg-[#0a0d0b] p-2 text-white" /></label>{editor.preview ? <div className="mt-4 rounded-xl border border-emerald-300/15 bg-emerald-300/[0.05] p-3 text-sm text-white/70"><div className="font-semibold text-white">Server preview</div><div className="mt-1">{editor.preview.count} transactions · {formatCurrency(editor.preview.grossAmount)} gross</div><div className="mt-1">Estimated deduction effect: {editor.preview.estimatedDeductionEffect == null ? "Excluded pending professional review" : formatCurrency(editor.preview.estimatedDeductionEffect)}</div><div className="mt-1">Professional-confirmed rows excluded: {editor.preview.professionalConfirmedRowsExcluded}</div><div className="mt-1">Customer-treatment conflicts: {editor.preview.customerFactConflicts?.length || 0}</div></div> : null}{editor.checking ? <div className="mt-3 text-sm text-amber-100" role="status">Checking whether your changes were saved</div> : null}{editor.error ? <div className="mt-3 text-sm text-rose-100" role="alert">{editor.error}</div> : null}<div className="mt-5 flex justify-end gap-2"><button type="button" disabled={editor.pending} onClick={() => setEditor(null)} className="rounded-xl border border-white/10 px-4 py-2 text-sm text-white/70">Cancel</button>{editor.preview ? <button type="button" disabled={editor.pending || editor.checking} onClick={confirmDecision} className="rounded-xl bg-emerald-300 px-4 py-2 text-sm font-semibold text-black disabled:opacity-50">{editor.pending ? "Applying…" : `Apply Tax treatment to ${editor.preview.count} transactions`}</button> : <button type="button" disabled={editor.pending} onClick={previewDecision} className="rounded-xl bg-emerald-300 px-4 py-2 text-sm font-semibold text-black disabled:opacity-50">{editor.pending ? "Preparing preview…" : "Preview Tax treatment"}</button>}</div></div></div> : null}
  </section>;
}

// Bounded recovery for this operation only. Retry reads, never the mutation.
async function recoverPostingEligibilityExecution(url, request = safeFetch, now = Date.now, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  const deadline = now() + 9000;
  const controller = new AbortController();
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve({ status: "unknown" }); }, 9000);
  });
  const check = async () => {
    for (let attempt = 0; attempt < 10 && now() < deadline && !controller.signal.aborted; attempt += 1) {
      try {
        const response = await request(url, { method: "GET", cache: "no-store", signal: controller.signal, timeoutMs: Math.min(2000, deadline - now()) });
        if (["completed", "failed"].includes(response?.status)) return response;
      } catch (error) {
        if ([401, 403].includes(error?.status)) break;
        // A missing execution can still be in the server's preview phase.
      }
      if (attempt < 9 && now() < deadline && !controller.signal.aborted) await pause(Math.min(1000, deadline - now()));
    }
    return { status: "unknown" };
  };
  try {
    return await Promise.race([check(), expired]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function PostingEligibilityRecheckModal({ state, businessName, month, onClose, onConfirm, onRetry, onRecover }) {
  const [scheduleAutomatic, setScheduleAutomatic] = useState(true);
  const [distinctSelections, setDistinctSelections] = useState({});
  useEffect(() => {
    if (!state?.open) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event) => {
      if (event.key === "Escape" && !state.executing) onClose?.();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, state?.executing, state?.open]);
  const preview = state?.preview;
  const result = state?.result;
  const counts = result?.counts || preview?.counts || {};
  const rows = result?.rows || preview?.rows || [];
  const hardBlocked = rows.filter((row) => ["blocked", "returned_to_review", "hard_blocked"].includes(row.outcome));
  useEffect(() => {
    setScheduleAutomatic(true);
    setDistinctSelections({});
  }, [preview?.preview_version]);
  if (!state?.open) return null;
  const submitRecheck = () => onConfirm?.({
    scheduleAutomaticallyEligible: scheduleAutomatic,
    distinctChargeConfirmations: rows.filter(row => distinctSelections[row.transaction_id] && row.distinct_charge_review).map(row => ({
      transaction_id: row.transaction_id, row_version: row.row_version, fingerprint: row.distinct_charge_review.fingerprint, confirmed: true,
    })),
  });
  const labels = {
    distinct_charge_confirmation_required: "Separate-charge review required",
    distinct_charge_scheduled: "Separate charge scheduled",
    bind_existing_schedule: "Validate and bind · deadline unchanged",
    bound_existing_schedule: "Bound · deadline unchanged",
    already_valid: "Already valid · existing deadline",
    eligible_to_schedule: "Eligible to schedule",
    newly_scheduled: "Newly scheduled",
    ready_auto_post_off: "Ready · Auto-post off",
    already_scheduled: "Already scheduled",
    processing: "Actively processing",
    retry_scheduled: "Retry scheduled",
    reconciling: "Receipt confirmed / reconciling",
    blocked: "Blocked",
    returned_to_review: "Returned to Needs Review",
    categorized_requires_approval: "Categorized · approval required",
    manually_approved_scheduled: "Manually approved and scheduled",
    manually_approved_auto_post_off: "Approved · Auto-post off",
    hard_blocked: "Hard-blocked",
    skipped: "Skipped",
    failed: "Failed",
    conflicted: "Changed concurrently",
    vendor_rules_learned: "Vendor rules learned",
    learning_retries_queued: "Learning retries queued",
  };
  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/80 p-3 sm:p-4" role="presentation">
      <div role="dialog" aria-modal="true" aria-labelledby="posting-eligibility-title" className="flex max-h-[calc(100dvh-24px)] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-sky-300/25 bg-[#0c1012] shadow-2xl sm:max-h-[calc(100dvh-32px)]">
        <header className="shrink-0 border-b border-white/10 px-5 py-4">
          <h2 id="posting-eligibility-title" className="text-lg font-semibold text-white">Recheck Posting Eligibility</h2>
          <p className="mt-1 text-sm text-white/55">{businessName} · {formatMonth(month)}</p>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          {state.loading ? <div className="flex items-center gap-2 text-sm text-white/70"><Loader2 className="h-4 w-4 animate-spin" /> Building a read-only preview…</div> : null}
          {state.recovering ? <div role="status" className="text-sm text-white/70">Checking whether the recheck completed…</div> : null}
          {state.notice ? <div role="status" className={`rounded-xl border p-3 text-sm ${state.outcomeUnconfirmed ? "border-amber-300/25 bg-amber-950/20 text-amber-100" : "border-emerald-300/20 bg-emerald-950/25 text-emerald-100"}`}>{state.notice}</div> : null}
          {state.error ? <div className="rounded-xl border border-rose-300/25 bg-rose-950/30 p-3 text-sm text-rose-100"><div>{state.error}</div>{state.errorCode ? <div className="mt-2 font-mono text-xs text-rose-200/75">Code: {state.errorCode}</div> : null}{state.requestId ? <div className="mt-1 font-mono text-xs text-rose-200/75">Request: {state.requestId}</div> : null}</div> : null}
          {preview ? (
            <>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <SummaryMetric label="Examined" value={result?.examined ?? preview.examined ?? 0} />
                <SummaryMetric label="Auto-post" value={preview.auto_post_enabled ? "On" : "Off"} />
                {Object.entries(counts).map(([key, value]) => <SummaryMetric key={key} label={labels[key] || key.replaceAll("_", " ")} value={value || 0} />)}
              </div>
              <div className="mt-4 rounded-xl border border-white/10 bg-white/[0.035] p-3 text-xs leading-5 text-white/65">
                No QuickBooks or Plaid call occurs. Nothing posts immediately, selected GL accounts are unchanged, and final or posted transactions remain untouched. {preview.auto_post_enabled ? "Eligible Handled transactions will receive the normal future posting timestamp. Existing schedules and selected categories will remain unchanged." : "Eligible rows become Ready and remain unscheduled while Auto-post is off."}
              </div>
              {!result ? rows.filter(row => row.distinct_charge_review).map(row => (
                <section key={row.transaction_id} className="mt-4 rounded-xl border border-amber-300/25 p-4 text-sm text-white/80">
                  <h3 className="font-semibold">Verify separate charge · {row.description} · ${Math.abs(row.amount).toFixed(2)}</h3>
                  <p className="mt-2 text-xs">Source {row.transaction_id} · {row.date} · {row.selected_gl_account}</p>
                  {(row.distinct_charge_review.conflicts || [row.distinct_charge_review]).map(conflict => <p key={conflict.qbo_txn_id} className="mt-2 text-xs">Conflicting QuickBooks expense {conflict.qbo_txn_id} · ${conflict.amount} · {conflict.date} belongs to source {conflict.conflict_transaction_id}.</p>)}
                  <label className="mt-3 flex items-start gap-2 text-xs"><input type="checkbox" disabled={state.executing} checked={distinctSelections[row.transaction_id] === true} onChange={event => setDistinctSelections(current => ({ ...current, [row.transaction_id]: event.target.checked }))} />
                    I verified this is a separate purchase from every expense shown above. Keep those expenses unchanged and schedule this charge separately using its saved category.
                  </label>
                </section>
              )) : null}
              {hardBlocked.length ? <section className="mt-4 rounded-xl border border-rose-300/15 bg-rose-950/10 p-4"><h3 className="font-semibold text-rose-100">{hardBlocked.length} Posting issues · review recovery options</h3><div className="mt-2 space-y-2 text-xs text-white/65">{hardBlocked.map((row) => <div key={row.transaction_id} className="flex flex-wrap justify-between gap-2 border-t border-white/5 pt-2"><span>{row.date} · {row.description} · {row.selected_gl_account || "No GL account"}</span><span>{String(row.reason || "safety_review_required").replaceAll("_", " ")} · {postingEligibilityRemediation(row.reason)}</span>{onRecover && row.reason !== "already_posted" ? <button type="button" disabled={state.executing} onClick={() => onRecover(row)} className="rounded-lg border border-sky-300/30 px-3 py-2 text-sky-100 disabled:opacity-40">Review posting error</button> : null}</div>)}</div></section> : null}
              <div className="mt-4 space-y-2">
                {Object.entries(result?.reason_counts || preview.reason_counts || {}).map(([reason, total]) => (
                  <details key={reason} className="rounded-xl border border-white/10 bg-black/20 px-3 py-2">
                    <summary className="cursor-pointer text-sm text-white/80">{total} · {reason.replaceAll("_", " ")}</summary>
                    <div className="mt-2 overflow-x-auto">
                      <table className="min-w-[720px] w-full text-left text-xs text-white/60">
                        <tbody>{rows.filter((row) => row.reason === reason).map((row) => (
                          <tr key={row.transaction_id} className="border-t border-white/5">
                            <td className="py-2 pr-3">{row.date}</td><td className="py-2 pr-3 text-white/80">{row.description}</td><td className="py-2 pr-3">{row.amount}</td><td className="py-2 pr-3">{row.account_name}</td><td className="py-2">{row.selected_gl_account || "No GL account"}</td>
                          </tr>
                        ))}</tbody>
                      </table>
                    </div>
                  </details>
                ))}
              </div>
              {result ? <div className="mt-4 rounded-xl border border-emerald-300/20 bg-emerald-950/25 p-3 text-sm text-emerald-100">Persisted result · {result.executed_at} · Request {result.request_id}</div> : null}
            </>
          ) : null}
        </div>
        <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-white/10 px-5 py-4">
          {!result && preview ? <div className="mr-auto space-y-2 text-xs text-white/75"><label className="flex items-center gap-2"><input type="checkbox" checked={scheduleAutomatic} onChange={(event) => setScheduleAutomatic(event.target.checked)} /> Schedule automatically eligible transactions</label><p className="max-w-2xl text-white/50">Eligible Handled transactions will receive the normal future posting timestamp. Existing schedules and selected categories will remain unchanged.</p></div> : null}
          <button type="button" onClick={onClose} disabled={state.executing} className="rounded-xl border border-white/15 px-4 py-2 text-sm text-white/75 disabled:opacity-50">Close</button>
          {(state.error && !preview) || state.outcomeUnconfirmed ? <button type="button" onClick={onRetry} disabled={state.loading || state.executing} className="rounded-xl border border-white/15 px-4 py-2 text-sm text-white/75 disabled:opacity-50">{state.outcomeUnconfirmed ? "Refresh preview" : "Retry"}</button> : null}
          {!result ? <button type="button" onClick={submitRecheck} disabled={!preview || state.loading || state.executing || state.outcomeUnconfirmed || Number(preview?.examined || 0) === 0 || (!scheduleAutomatic && !Object.values(distinctSelections).some(Boolean))} className="inline-flex items-center gap-2 rounded-xl border border-sky-300/30 bg-sky-950/40 px-4 py-2 text-sm font-semibold text-sky-50 disabled:opacity-50">{state.executing ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />} Confirm recheck</button> : null}
        </footer>
      </div>
    </div>
  );
}

function SummaryMetric({ label, value }) {
  return <div className="rounded-xl border border-white/10 bg-white/[0.035] p-3"><div className="text-[11px] uppercase tracking-wide text-white/45">{label}</div><div className="mt-1 text-lg font-semibold text-white">{value}</div></div>;
}

function postingEligibilityRemediation(reason) {
  const actions = {
    pending_transaction_not_postable: "Wait for the transaction to settle.",
    possible_qbo_duplicate: "Review the displayed expenses and confirm whether this is a separate charge.",
    distinct_charge_candidate_changed: "Refresh and review all current duplicate candidates here.",
    matched_or_paired_transaction: "Review the existing match or pair.",
    incoming_deposit_resolution_required: "Complete the incoming-deposit workflow.",
    missing_final_qbo_account: "Select a valid GL account.",
    invalid_or_inactive_qbo_account: "Choose an active business QBO account.",
    missing_source_qbo_mapping: "Map the bank or card account.",
    provider_reconciliation_required: "Reconcile the provider outcome.",
    active_provider_operation: "Wait for the active operation to finish.",
    active_worker_lease: "Wait for the active posting lease to finish.",
    already_posted: "No action; the transaction is final.",
  };
  return actions[reason] || "Open recovery options to review the error and its required next step.";
}

function BookkeepingFeedMirrorPanels({
  feeds,
  loadingCounts,
  countsError,
  reconsideration,
  postingReview,
  postingReviewOptions,
  postingReviewAction,
  postingReviewProgress,
  postingReviewNotice,
  postingReviewItemActions,
  expandedPostingReviewGroup,
  onToggle,
  onLoadMore,
  onRefresh,
  onReconsider,
  onRecheckPostingEligibility,
  postingEligibilityRecheck,
  recheckAuthorized,
  recheckContextReady,
  onTogglePostingReview,
  onRefreshPostingReview,
  onPostingReviewOptionChange,
  onApprovePostingReviewGroup,
  onRetryPostingReviewItem,
  onTogglePostingReviewGroup,
  accounts,
  paymentAccountsLoaded,
  loadingPaymentAccounts,
  paymentAccountsError,
  busyAction,
  busyActions,
  rowErrors,
  learningPreferences,
  onLearningPreferenceChange,
  onApprove,
  onReclassify,
  onPost,
  onRetry,
  onRecover,
  onConfirmCcPaymentMatch,
  onMarkCcPayment,
  onRejectCcPayment,
  onConfirmLoanPaymentSplit,
  onConfirmSplitTransaction,
  onTreatLoanPaymentAsRegular,
  ccPaymentActionState,
  incomingDepositMatchActionState,
  onInspectIncomingDepositMatch,
  onConfirmIncomingDepositMatch,
  onRejectIncomingDepositMatch,
  onResolutionChange,
  onResolvePending,
  onCreateAccount,
  onCreatedAccountSelect,
  accountTypes,
}) {
  const handledCountLoaded = feeds?.handled?.totalCount !== null && feeds?.handled?.totalCount !== undefined;
  const recheckAvailability = derivePostingEligibilityRecheckAvailability({
    handledTotalCount: feeds?.handled?.totalCount,
    countLoaded: handledCountLoaded,
    countsError,
    loading: loadingCounts || postingEligibilityRecheck?.loading,
    executing: postingEligibilityRecheck?.executing,
    authorized: recheckAuthorized,
    contextReady: recheckContextReady,
  });
  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.035] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/10 pb-3">
        <div>
          <div className="text-xs uppercase tracking-[0.18em] text-emerald-100/70">Books Review Mirror</div>
          <h2 className="mt-1 text-lg font-semibold text-white">Needs Review / Handled / Pending</h2>
          <p className="mt-1 text-xs text-white/45">Selected-month transactions from the same bounded Books Review source.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onReconsider}
            disabled={reconsideration?.loading}
            className="inline-flex items-center gap-2 rounded-xl border border-emerald-400/20 bg-emerald-950/30 px-3 py-2 text-sm font-semibold text-emerald-50 hover:border-emerald-300/35 hover:bg-emerald-900/35 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {reconsideration?.loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
            Re-evaluate Needs Review
          </button>
          <button
            type="button"
            onClick={onRecheckPostingEligibility}
            disabled={recheckAvailability.disabled}
            title={recheckAvailability.title}
            className="inline-flex items-center gap-2 rounded-xl border border-sky-300/20 bg-sky-950/30 px-3 py-2 text-sm font-semibold text-sky-50 hover:border-sky-200/35 hover:bg-sky-900/35 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {postingEligibilityRecheck?.loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
            Recheck Posting Eligibility
          </button>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-2 rounded-xl border border-white/12 bg-white/[0.06] px-3 py-2 text-sm text-white/70 hover:bg-white/[0.1]"
          >
            <RefreshCcw className={`h-4 w-4 ${loadingCounts ? "animate-spin" : ""}`} />
            Refresh Feeds
          </button>
        </div>
      </div>
      {countsError ? (
        <div className="mt-3 rounded-xl border border-amber-300/20 bg-amber-300/[0.08] px-3 py-2 text-xs text-amber-100">
          {countsError}
        </div>
      ) : null}
      {reconsideration?.message ? (
        <div className="mt-3 rounded-xl border border-emerald-300/20 bg-emerald-300/[0.08] px-3 py-2 text-xs text-emerald-100">
          {reconsideration.message}
        </div>
      ) : null}
      {reconsideration?.error ? (
        <div className="mt-3 rounded-xl border border-rose-300/20 bg-rose-300/[0.08] px-3 py-2 text-xs text-rose-100">
          {reconsideration.error}
        </div>
      ) : null}
      {postingReviewNotice?.message ? (
        <div className="mt-3 inline-flex items-center gap-2 rounded-xl border border-emerald-300/20 bg-emerald-300/[0.08] px-3 py-2 text-xs font-semibold text-emerald-100 transition-opacity">
          <CheckCircle2 className="h-3.5 w-3.5" />
          {postingReviewNotice.message}
        </div>
      ) : null}
      <div className="mt-3 space-y-3">
        {Object.entries(BOOKKEEPING_FEED_CONFIG).map(([status, config]) => (
          <BookkeepingFeedMirrorSection
            key={status}
            status={status}
            config={config}
            feed={feeds?.[status]}
            loadingCounts={loadingCounts}
            onToggle={() => onToggle(status)}
            onLoadMore={() => onLoadMore(status)}
            onRetryLoad={onRefresh}
            accounts={accounts}
            paymentAccountsLoaded={paymentAccountsLoaded}
            loadingPaymentAccounts={loadingPaymentAccounts}
            paymentAccountsError={paymentAccountsError}
            busyAction={busyAction}
            busyActions={busyActions}
            rowErrors={rowErrors}
            learningPreferences={learningPreferences}
            onLearningPreferenceChange={onLearningPreferenceChange}
            onApprove={onApprove}
            onReclassify={onReclassify}
            onPost={onPost}
            onRetry={onRetry}
            onRecover={onRecover}
            onConfirmCcPaymentMatch={onConfirmCcPaymentMatch}
            onMarkCcPayment={onMarkCcPayment}
            onRejectCcPayment={onRejectCcPayment}
            onConfirmLoanPaymentSplit={onConfirmLoanPaymentSplit}
            onConfirmSplitTransaction={onConfirmSplitTransaction}
            onTreatLoanPaymentAsRegular={onTreatLoanPaymentAsRegular}
            ccPaymentActionState={ccPaymentActionState}
            incomingDepositMatchActionState={incomingDepositMatchActionState}
            onInspectIncomingDepositMatch={onInspectIncomingDepositMatch}
            onConfirmIncomingDepositMatch={onConfirmIncomingDepositMatch}
            onRejectIncomingDepositMatch={onRejectIncomingDepositMatch}
            onResolutionChange={onResolutionChange}
            onResolvePending={onResolvePending}
            onCreateAccount={onCreateAccount}
            onCreatedAccountSelect={onCreatedAccountSelect}
            accountTypes={accountTypes}
          />
        ))}
        <PostingReviewMirrorSection
          postingReview={postingReview}
          postingReviewOptions={postingReviewOptions}
          postingReviewAction={postingReviewAction}
          postingReviewProgress={postingReviewProgress}
          postingReviewItemActions={postingReviewItemActions}
          expandedPostingReviewGroup={expandedPostingReviewGroup}
          accounts={accounts}
          onToggle={onTogglePostingReview}
          onRefresh={onRefreshPostingReview}
          onOptionChange={onPostingReviewOptionChange}
          onApproveGroup={onApprovePostingReviewGroup}
          onRetryItem={onRetryPostingReviewItem}
          onToggleGroup={onTogglePostingReviewGroup}
        />
      </div>
    </section>
  );
}

function PostingReviewMirrorSection({
  postingReview,
  postingReviewOptions,
  postingReviewAction,
  postingReviewProgress,
  postingReviewItemActions,
  expandedPostingReviewGroup,
  accounts,
  onToggle,
  onRefresh,
  onOptionChange,
  onApproveGroup,
  onRetryItem,
  onToggleGroup,
}) {
  const [activeFilter, setActiveFilter] = useState("all");
  const [technicalGroup, setTechnicalGroup] = useState(null);
  const [confirmGroup, setConfirmGroup] = useState(null);
  const summary = postingReview?.summary || {};
  const labels = summary.labels || {};
  const buckets = summary.buckets || {};
  const headlineCount = Number(summary.selected_month_count ?? summary.headline_count ?? summary.total ?? 0);
  const bucketTotal = Number(summary.bucket_total ?? Object.values(buckets).reduce((sum, value) => sum + Number(value || 0), 0));
  const groups = Array.isArray(postingReview?.groups) ? postingReview.groups : [];
  const items = Array.isArray(postingReview?.items) ? postingReview.items : [];
  const filterOptions = POSTING_REVIEW_FILTERS
    .map((filter) => ({
      ...filter,
      count: filter.key === "all" ? headlineCount : Number(buckets[filter.bucket] || 0),
      label: filter.key === "all" ? "All" : filter.label || labels[filter.bucket] || titleCase(filter.bucket),
    }))
    .filter((filter) => filter.key === "all" || filter.count > 0);
  const selectedFilter = filterOptions.find((filter) => filter.key === activeFilter) ? activeFilter : "all";
  const activeBucket = POSTING_REVIEW_FILTERS.find((filter) => filter.key === selectedFilter)?.bucket || null;
  const visibleGroups = groups
    .map((group) => {
      if (!activeBucket) return group;
      const transactions = (group.transactions || []).filter((txn) => txn.bucket === activeBucket);
      return transactions.length ? { ...group, transactions, transaction_ids: transactions.map((txn) => txn.transaction_id), transaction_count: transactions.length } : null;
    })
    .filter(Boolean);
  const merchantRepresentedIds = new Set(
    visibleGroups.flatMap((group) => Array.isArray(group.transactions) ? group.transactions.map((txn) => txn.transaction_id) : [])
  );
  const visibleItems = items
    .filter((item) => {
      if (activeBucket) return item.bucket === activeBucket && !merchantRepresentedIds.has(item.transaction_id);
      return !merchantRepresentedIds.has(item.transaction_id);
    })
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || Math.abs(Number(b.amount || 0)) - Math.abs(Number(a.amount || 0)));
  const confirmOptions = confirmGroup ? buildPostingReviewApproval(confirmGroup, postingReviewOptions?.[postingReviewGroupStateKey(confirmGroup)]) : null;
  const confirmationAccount = confirmOptions
    ? accounts.find((acct) => String(acct.id || acct.Id) === String(confirmOptions.qboAccountId))
    : null;

  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.025]">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-3 px-4 py-4 text-left"
        aria-expanded={postingReview?.expanded === true}
      >
        <div className="flex min-w-0 items-center gap-3">
          {postingReview?.expanded ? <ChevronDown className="h-4 w-4 text-white/45" /> : <ChevronRight className="h-4 w-4 text-white/45" />}
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-white">Posting Review</h3>
            <p className="mt-1 text-xs text-white/45">
              Categorized transactions that haven’t posted to QuickBooks.
            </p>
          </div>
        </div>
        <span className="shrink-0 rounded-lg border border-white/10 bg-white/[0.05] px-3 py-1.5 text-sm font-semibold text-white">
          {postingReview?.loading && !postingReview?.loaded ? "Loading..." : `${headlineCount} transactions`}
        </span>
      </button>
      {postingReview?.expanded ? (
        <div className="space-y-4 border-t border-white/[0.06] px-4 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-white/45">
              Selected-month buckets total {bucketTotal} of {headlineCount}.
            </div>
            <button
              type="button"
              onClick={onRefresh}
              disabled={postingReview?.loading}
              className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/[0.05] px-3 py-1.5 text-xs font-semibold text-white/70 hover:bg-white/[0.09] disabled:opacity-50"
            >
              <RefreshCcw className={`h-3.5 w-3.5 ${postingReview?.loading ? "animate-spin" : ""}`} />
              Refresh Posting Review
            </button>
          </div>
          {postingReview?.error ? (
            <div className="rounded-xl border border-amber-300/20 bg-amber-300/[0.08] px-3 py-2 text-xs text-amber-100">
              {postingReview.error}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {filterOptions.map((filter) => (
              <button
                key={filter.key}
                type="button"
                onClick={() => setActiveFilter(filter.key)}
                className={`rounded-full border px-3 py-1.5 text-xs font-semibold transition focus:outline-none focus:ring-2 focus:ring-emerald-300/35 ${
                  selectedFilter === filter.key
                    ? "border-emerald-300/45 bg-emerald-300/[0.12] text-emerald-100"
                    : "border-white/10 bg-white/[0.035] text-white/60 hover:bg-white/[0.06]"
                }`}
              >
                {filter.label} <span className="text-white/45">{filter.count}</span>
              </button>
            ))}
          </div>
          {(visibleGroups.length || visibleItems.length) ? (
            <div className="space-y-4">
              {visibleItems.length && !activeBucket ? (
                <PostingReviewStatusSections items={visibleItems} labels={labels} actions={postingReviewItemActions} onRetryItem={onRetryItem} />
              ) : null}
              {visibleItems.length && activeBucket && !isMerchantPostingFilter(selectedFilter) ? (
                <PostingReviewItemList items={visibleItems} actions={postingReviewItemActions} onRetryItem={onRetryItem} />
              ) : null}
              {visibleGroups.length ? (
                <div className="space-y-3">
              {visibleGroups.map((group) => {
                const stateKey = postingReviewGroupStateKey(group);
                const options = postingReviewOptions?.[stateKey] || {};
                const selectedAccountId = options.qboAccountId || group.proposed_qbo_account_id || "";
                const selectedAccount = accounts.find((acct) => String(acct.id || acct.Id) === String(selectedAccountId));
                const excludedIds = options.excludedIds instanceof Set ? options.excludedIds : new Set();
                const includedTransactions = (group.transactions || []).filter((txn) => !excludedIds.has(txn.transaction_id));
                const leftInReview = Math.max(0, Number(group.transaction_count || 0) - includedTransactions.length);
                const primaryLabel = buildPostingReviewPrimaryLabel(selectedFilter, includedTransactions.length);
                const actionState = postingReviewAction?.[stateKey]?.uiState || "idle";
                const progressLabel = postingReviewProgress?.[stateKey] || "";
                const progressActive = ["submitting", "posting"].includes(actionState);
                const delayed = actionState === "delayed";
                const failed = ["retryable_failure", "terminal_failure"].includes(actionState);
                const controlsDisabled = progressActive || delayed;
                const isExpanded = expandedPostingReviewGroup === stateKey;
                const techExpanded = technicalGroup === stateKey;
                const warning = shouldWarnVariableMerchantGroup(group);
                return (
                  <div key={stateKey} className="rounded-xl border border-white/10 bg-black/20 p-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h4 className="truncate text-base font-semibold text-white">{group.display_merchant}</h4>
                        <p className="mt-1 text-xs text-white/45">
                          {group.transaction_count} transactions · {formatCurrency(group.total_amount)} · {group.date_range?.start || "n/a"} to {group.date_range?.end || "n/a"}
                        </p>
                        <p className="mt-1 text-xs text-white/40">
                          {formatPostingReviewSourceAccounts(group.source_accounts)}
                        </p>
                        {warning ? (
                          <p className="mt-2 rounded-lg border border-amber-300/18 bg-amber-300/[0.07] px-2.5 py-1.5 text-xs text-amber-100/90">
                            Review recommended: this merchant group contains different descriptions or purchase patterns.
                          </p>
                        ) : null}
                      </div>
                      <div className="flex min-w-[280px] flex-wrap justify-end gap-2">
                        <select
                          aria-label={`Pending category for ${group.display_merchant}`}
                          value={selectedAccountId}
                          onChange={(event) => onOptionChange(stateKey, { qboAccountId: event.target.value })}
                          disabled={controlsDisabled}
                          className="min-h-9 rounded-lg border border-white/10 bg-[#0f1115] px-2 text-xs text-white"
                        >
                          {accounts.map((acct) => (
                            <option key={acct.id || acct.Id} value={acct.id || acct.Id}>{acct.name || acct.Name}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => setConfirmGroup(group)}
                          disabled={controlsDisabled || includedTransactions.length === 0}
                          className="inline-flex min-w-[128px] items-center justify-center gap-2 rounded-lg bg-emerald-300 px-3 py-1.5 text-xs font-semibold text-[#06100c] hover:bg-emerald-200 disabled:opacity-50"
                        >
                          {progressActive ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                          {progressActive ? "Posting..." : primaryLabel}
                        </button>
                        <button
                          type="button"
                          disabled={controlsDisabled}
                          className="rounded-lg border border-white/10 px-3 py-1.5 text-xs font-semibold text-white/65 hover:bg-white/[0.06]"
                        >
                          Leave in review
                        </button>
                      </div>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-3 text-xs text-white/60">
                      {group.evidence?.reusable_rule_status === "active" ? (
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300/20 bg-emerald-300/[0.08] px-2.5 py-1 font-medium text-emerald-100">
                          Rule saved
                        </span>
                      ) : (
                        <label className="flex items-center gap-2">
                          <input type="checkbox" checked={options.rememberForFuture !== false} disabled={controlsDisabled} onChange={(event) => onOptionChange(stateKey, { rememberForFuture: event.target.checked })} />
                          {`Remember ${selectedAccount?.name || group.proposed_qbo_account_name || "this category"} for future matching ${group.display_merchant} transactions`}
                        </label>
                      )}
                      {group.transaction_count > 1 && excludedIds.size ? (
                        <span className="text-white/45">{leftInReview} left in review</span>
                      ) : null}
                    </div>
                    {delayed ? (
                      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-300/18 bg-amber-300/[0.07] px-3 py-2 text-xs text-amber-100/90">
                        <span>Posting is taking longer than expected. Bizzi is still waiting for an authoritative result; do not submit this transaction again yet.</span>
                        <button type="button" onClick={onRefresh} className="font-semibold text-amber-50 hover:text-white">
                          Check status
                        </button>
                      </div>
                    ) : null}
                    {failed && progressLabel ? (
                      <div className="mt-3 rounded-lg border border-rose-300/18 bg-rose-300/[0.07] px-3 py-2 text-xs text-rose-100/90">
                        {progressLabel}
                      </div>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onToggleGroup(isExpanded ? null : stateKey)}
                      className="mt-3 text-xs font-semibold text-emerald-200 hover:text-emerald-100"
                    >
                      {isExpanded ? "Hide transactions" : group.transaction_count === 1 ? "Review transaction" : `Review ${group.transaction_count} transactions`}
                    </button>
                    {isExpanded ? (
                      <div className="mt-3 space-y-2">
                        {group.transaction_count > 1 ? (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-white/[0.025] px-3 py-2 text-xs text-white/50">
                            <span>Checked rows are included. Rows left in review will not be category-authorized by this action.</span>
                            <button
                              type="button"
                              onClick={() => onOptionChange(stateKey, { excludedIds: new Set([...(options.excludedIds || []), ...includedTransactions.map((txn) => txn.transaction_id)]) })}
                              className="font-semibold text-white/70 hover:text-white"
                            >
                              Leave selected in review
                            </button>
                          </div>
                        ) : null}
                        <div className="overflow-hidden rounded-lg border border-white/10">
                        {group.transactions.slice(0, 20).map((txn) => (
                          <div key={txn.transaction_id} className="grid grid-cols-[auto_88px_84px_1fr_160px_140px] gap-2 border-b border-white/10 px-3 py-2 text-xs last:border-b-0">
                            {group.transaction_count > 1 ? (
                              <input
                                type="checkbox"
                                aria-label={`Include ${txn.description || txn.memo || txn.transaction_id}`}
                                checked={!excludedIds.has(txn.transaction_id)}
                                disabled={controlsDisabled}
                                onChange={(event) => {
                                  const next = new Set(excludedIds);
                                  if (event.target.checked) next.delete(txn.transaction_id);
                                  else next.add(txn.transaction_id);
                                  onOptionChange(stateKey, { excludedIds: next });
                                }}
                              />
                            ) : <span />}
                            <span className="text-white/45">{txn.date}</span>
                            <span className={Number(txn.amount || 0) < 0 ? "text-rose-300" : "text-emerald-300"}>{formatCurrency(txn.amount)}</span>
                            <span className="min-w-0 truncate text-white/80" title={`${txn.description || ""} ${txn.memo || ""}`}>{txn.description || txn.memo || "No description"}</span>
                            <span className="truncate text-white/45">{txn.source_account || "Mapped account"}</span>
                            <span className="truncate text-white/45">{txn.proposed_gl || "Current category"}</span>
                          </div>
                        ))}
                        </div>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => setTechnicalGroup(techExpanded ? null : stateKey)}
                      className="mt-3 text-xs font-semibold text-white/45 hover:text-white/75"
                    >
                      {techExpanded ? "Hide technical details" : "Technical details"}
                    </button>
                    {techExpanded ? (
                      <div className="mt-2 grid gap-2 rounded-lg border border-white/10 bg-white/[0.025] p-3 text-xs text-white/55 sm:grid-cols-2">
                        <div>Match type: {group.identity?.specificity || group.evidence?.match_specificity || "unknown"}</div>
                        <div>Provider merchant ID: {group.identity?.provider_merchant_id || group.identity?.merchant_entity_id || "n/a"}</div>
                        <div>Normalized merchant: {group.normalized_identity || "n/a"}</div>
                        <div>Fingerprint: {group.identity?.fingerprint || group.identity?.key || "n/a"}</div>
                        <div>Classification source: {Object.keys(group.classification_sources || {}).join(", ") || "n/a"}</div>
                        <div>Confidence/safety: {group.evidence?.confidence || "n/a"}</div>
                        <div>Rule state: {group.evidence?.reusable_rule_status || "n/a"}</div>
                        <div>Blockers: {(group.warnings || []).join(", ") || "none"}</div>
                        {postingReviewAction?.[stateKey]?.operationId ? (
                          <div className="sm:col-span-2">Operation: {postingReviewAction[stateKey].operationId}</div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-3 text-sm text-white/55">
              {contextualPostingReviewCopy(selectedFilter)}
            </div>
          )}
        </div>
      ) : null}
      {confirmGroup && confirmOptions ? (
        <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/70 px-4 py-6">
          <div className="w-full max-w-lg rounded-2xl border border-white/12 bg-[#111312] p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-white">
              Approve {confirmOptions.includedCount} {confirmGroup.display_merchant} {confirmOptions.includedCount === 1 ? "transaction" : "transactions"} as {confirmationAccount?.name || confirmGroup.proposed_qbo_account_name || "selected category"}?
            </h3>
            <p className="mt-3 text-sm leading-6 text-white/65">
              Bizzi will check each transaction for duplicates and posting safety. Passing transactions will be posted to QuickBooks.
              {confirmOptions.rememberForFuture
                ? ` This category will be remembered for future matching ${confirmGroup.display_merchant} transactions.`
                : " No reusable merchant rule will be created."}
            </p>
            <div className="mt-4 grid gap-2 text-xs text-white/55 sm:grid-cols-2">
              <div>Included: <span className="text-white">{confirmOptions.includedCount}</span></div>
              <div>Total: <span className="text-white">{formatCurrency(confirmOptions.includedTotal)}</span></div>
              <div>Left in review: <span className="text-white">{confirmOptions.leftInReview}</span></div>
              <div>Posting checks: <span className="text-white">{confirmOptions.includedCount}</span></div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setConfirmGroup(null)} className="rounded-lg border border-white/10 px-3 py-2 text-sm font-semibold text-white/70 hover:bg-white/[0.06]">
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  const approval = buildPostingReviewApproval(confirmGroup, postingReviewOptions?.[postingReviewGroupStateKey(confirmGroup)]);
                  setConfirmGroup(null);
                  await onApproveGroup(confirmGroup, approval);
                }}
                className="rounded-lg bg-emerald-300 px-3 py-2 text-sm font-semibold text-[#06100c] hover:bg-emerald-200"
              >
                {buildPostingReviewPrimaryLabel(selectedFilter, confirmOptions.includedCount)}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function PostingReviewStatusSections({ items = [], labels = {}, actions = {}, onRetryItem = null }) {
  const byBucket = new Map();
  items.forEach((item) => {
    if (!byBucket.has(item.bucket)) byBucket.set(item.bucket, []);
    byBucket.get(item.bucket).push(item);
  });
  const ordered = POSTING_REVIEW_FILTERS
    .filter((filter) => filter.bucket && byBucket.has(filter.bucket))
    .map((filter) => ({ ...filter, items: byBucket.get(filter.bucket) || [], label: filter.label || labels[filter.bucket] || titleCase(filter.bucket) }));
  return (
    <div className="space-y-3">
      {ordered.map((section) => (
        <div key={section.bucket} className="rounded-xl border border-white/10 bg-black/20">
          <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-3 py-2">
            <h4 className="text-sm font-semibold text-white">{section.label}</h4>
            <span className="text-xs text-white/45">{section.items.length} {section.items.length === 1 ? "transaction" : "transactions"}</span>
          </div>
          <PostingReviewItemList items={section.items} actions={actions} onRetryItem={onRetryItem} />
        </div>
      ))}
    </div>
  );
}

function PostingReviewItemList({ items = [], actions = {}, onRetryItem = null }) {
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[1280px] divide-y divide-white/[0.06]">
        {items.map((item) => (
          <div key={item.transaction_id} className="grid grid-cols-[96px_92px_minmax(260px,1fr)_180px_190px_300px_180px] gap-2 px-3 py-2 text-xs text-white/60">
            <span className="whitespace-nowrap text-white/45">{item.date || "n/a"}</span>
            <span className={`whitespace-nowrap ${Number(item.amount || 0) < 0 ? "text-rose-300" : "text-emerald-300"}`}>{formatCurrency(item.amount)}</span>
            <span className="min-w-0 truncate text-white/80" title={`${item.description || ""} ${item.memo || ""}`}>{item.merchant || item.description || "Transaction"}</span>
            <span className="truncate text-white/45">{item.proposed_gl || "Current category"}</span>
            <span className="truncate text-white/45">{item.source_account || "Mapped account"}</span>
            <span className="whitespace-nowrap text-white/70">{actions[item.transaction_id] || formatPostingReviewItemStatus(item)}</span>
            <span className="flex items-center justify-end gap-2">
              {item.bucket === "retry_scheduled" && onRetryItem ? (
                <button
                  type="button"
                  onClick={() => onRetryItem(item)}
                  disabled={Boolean(actions[item.transaction_id])}
                  className="rounded-lg border border-emerald-300/25 bg-emerald-300/[0.08] px-2.5 py-1 text-xs font-semibold text-emerald-100 hover:bg-emerald-300/[0.14] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Retry now
                </button>
              ) : null}
              <details className="text-right">
                <summary className="cursor-pointer list-none text-xs font-semibold text-white/45 hover:text-white/75">Technical details</summary>
                <div className="mt-2 rounded-lg border border-white/10 bg-black/30 p-2 text-left text-[11px] leading-5 text-white/55">
                  <div>Reason: {item.post_error || item.reason || "n/a"}</div>
                  <div>Last attempt: {formatDateTime(item.last_post_attempt_at)}</div>
                  <div>Next retry: {formatDateTime(item.next_post_attempt_at)}</div>
                  <div>Operation: {item.operation_id || "n/a"}</div>
                </div>
              </details>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function formatPostingReviewItemStatus(item = {}) {
  if (item.bucket === "scheduled_future" && item.post_after) return `Waiting to post ${formatDateTime(item.post_after)}`;
  if (item.bucket === "retry_scheduled") {
    const reason = item.post_error || item.reason || "Posting retry scheduled";
    const next = item.next_post_attempt_at ? ` · next ${formatDateTime(item.next_post_attempt_at)}` : "";
    return `Retry scheduled · ${reason}${next}`;
  }
  if (item.bucket === "active_posting") return "Posting to QuickBooks";
  if (item.bucket === "failed") return formatPostingFailureLabel(item.last_error_code || item.post_error || item.reason);
  return item.plain_status || item.reason || "Needs review";
}

function BookkeepingFeedMirrorSection({
  status,
  config,
  feed,
  loadingCounts,
  onToggle,
  onLoadMore,
  onRetryLoad,
  accounts,
  paymentAccountsLoaded,
  loadingPaymentAccounts,
  paymentAccountsError,
  busyAction,
  busyActions,
  rowErrors,
  learningPreferences,
  onLearningPreferenceChange,
  onApprove,
  onReclassify,
  onPost,
  onRetry,
  onRecover,
  onConfirmCcPaymentMatch,
  onMarkCcPayment,
  onRejectCcPayment,
  onConfirmLoanPaymentSplit,
  onConfirmSplitTransaction,
  onTreatLoanPaymentAsRegular,
  ccPaymentActionState,
  incomingDepositMatchActionState,
  onInspectIncomingDepositMatch,
  onConfirmIncomingDepositMatch,
  onRejectIncomingDepositMatch,
  onResolutionChange,
  onResolvePending,
  onCreateAccount,
  onCreatedAccountSelect,
  accountTypes,
}) {
  const rows = Array.isArray(feed?.rows) ? feed.rows : [];
  const totalCount = feed?.totalCount ?? 0;
  const hasMore = feed?.hasMore === true;
  const expanded = Boolean(feed?.expanded);
  const pendingCounts = status === "pending" ? feed?.resolutionCounts : null;
  return (
    <div id={`monthly-review-feed-${status}`} className="rounded-xl border border-white/10 bg-black/15">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left hover:bg-white/[0.04] focus:outline-none focus:ring-2 focus:ring-emerald-300/35"
      >
        <div className="flex min-w-0 items-center gap-3">
          {expanded ? <ChevronDown className="h-4 w-4 text-white/45" /> : <ChevronRight className="h-4 w-4 text-white/45" />}
          <div className="min-w-0">
            <div className="font-semibold text-white">{config.label}</div>
            <div className="truncate text-xs text-white/45">{config.description}</div>
          </div>
        </div>
        <div className="shrink-0 rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1 text-sm font-semibold text-white">
          {loadingCounts && totalCount === null ? "..." : Number(totalCount || 0).toLocaleString()} transactions
        </div>
      </button>
      {pendingCounts ? <div className="flex flex-wrap gap-2 border-t border-white/[0.06] px-4 py-2 text-[10px] text-white/50"><span>Recent {pendingCounts.recent_pending || 0}</span><span>Stale {pendingCounts.stale_pending || 0}</span><span>Replacement found {pendingCounts.replacement_found || 0}</span><span className="text-amber-100/75">Action required {pendingCounts.operator_action_required || 0}</span></div> : null}
      {expanded ? (
        <div className="space-y-3 border-t border-white/10 p-3">
          {feed?.error ? (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-300/20 bg-amber-300/[0.08] px-3 py-2 text-xs text-amber-100">
              <span>{feed.error}</span>
              <button type="button" onClick={onRetryLoad} disabled={feed?.loading} className="shrink-0 rounded-lg border border-amber-200/25 px-2.5 py-1 font-semibold hover:bg-amber-200/10 disabled:opacity-45">Retry</button>
            </div>
          ) : null}
          {feed?.loading && !feed?.loaded ? (
            <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.035] px-4 py-5 text-sm text-white/55">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading {config.label.toLowerCase()}...
            </div>
          ) : (
            <BookkeepingTransactionMirrorTable
              rows={rows}
              status={status}
              accounts={accounts}
              paymentAccountsLoaded={paymentAccountsLoaded}
              loadingPaymentAccounts={loadingPaymentAccounts}
              paymentAccountsError={paymentAccountsError}
              busyAction={busyAction}
              busyActions={busyActions}
              rowErrors={rowErrors}
              learningPreferences={learningPreferences}
              onLearningPreferenceChange={onLearningPreferenceChange}
              onApprove={onApprove}
              onReclassify={onReclassify}
              onPost={onPost}
              onRetry={onRetry}
              onRecover={onRecover}
              onConfirmCcPaymentMatch={onConfirmCcPaymentMatch}
              onMarkCcPayment={onMarkCcPayment}
              onRejectCcPayment={onRejectCcPayment}
              onConfirmLoanPaymentSplit={onConfirmLoanPaymentSplit}
              onConfirmSplitTransaction={onConfirmSplitTransaction}
              onTreatLoanPaymentAsRegular={onTreatLoanPaymentAsRegular}
              ccPaymentActionState={ccPaymentActionState}
              incomingDepositMatchActionState={incomingDepositMatchActionState}
              onInspectIncomingDepositMatch={onInspectIncomingDepositMatch}
              onConfirmIncomingDepositMatch={onConfirmIncomingDepositMatch}
              onRejectIncomingDepositMatch={onRejectIncomingDepositMatch}
              onResolutionChange={onResolutionChange}
              onResolvePending={onResolvePending}
              onCreateAccount={onCreateAccount}
              onCreatedAccountSelect={onCreatedAccountSelect}
              accountTypes={accountTypes}
              emptyMessage={`No selected-month ${config.label.toLowerCase()} transactions.`}
            />
          )}
          {hasMore ? (
            <button
              type="button"
              onClick={onLoadMore}
              disabled={feed?.loading}
              className="inline-flex items-center gap-2 rounded-xl border border-white/12 bg-white/[0.06] px-3 py-2 text-sm text-white/75 hover:bg-white/[0.1] disabled:opacity-50"
            >
              {feed?.loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Load more
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ConnectedAccountsPanel({ data, loading, error, onRefresh }) {
  const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
  const count = Number(data?.accounts_count ?? accounts.length ?? 0);
  const lastSync = latestConnectedAccountSync(accounts);

  return (
    <div className="rounded-2xl border border-white/10 bg-black/18 p-4">
      <div className="flex flex-col gap-3 border-b border-white/10 pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="text-xs uppercase tracking-[0.14em] text-emerald-200/75">Connected Accounts</div>
          <h3 className="mt-1 text-lg font-semibold text-white">{loading ? "Loading accounts..." : `${count} connected`}</h3>
          <p className="mt-1 text-xs text-white/45">
            Current Plaid connectivity for this business. Historical month selection does not change this list.
          </p>
          {lastSync ? <p className="mt-1 text-[11px] text-white/35">Last sync {formatDateTime(lastSync)}</p> : null}
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="inline-flex min-h-9 items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/[0.06] px-3 py-2 text-xs font-semibold text-white/70 hover:bg-white/[0.1] disabled:opacity-45"
        >
          <RefreshCcw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
      </div>

      {error ? (
        <div className="mt-3 rounded-xl border border-amber-300/18 bg-amber-300/[0.07] px-3 py-3 text-sm text-amber-100/90">
          {error}
        </div>
      ) : loading ? (
        <div className="mt-3 flex min-h-24 items-center justify-center rounded-xl border border-white/8 bg-white/[0.03] text-sm text-white/55">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          Loading connected accounts...
        </div>
      ) : accounts.length ? (
        <div className="mt-3 grid gap-2 md:grid-cols-2 xl:grid-cols-4">
          {accounts.map((account) => (
            <div key={`${account.plaid_item_id || "item"}-${account.plaid_account_id}`} className="rounded-xl border border-white/10 bg-white/[0.035] px-3 py-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-white">
                    {account.display_name || account.name || "Financial account"}
                    {account.mask ? <span className="font-normal text-white/45"> ••••{account.mask}</span> : null}
                  </div>
                  {account.official_name && account.official_name !== account.display_name ? (
                    <div className="mt-0.5 truncate text-[11px] text-white/38">{account.official_name}</div>
                  ) : null}
                </div>
                <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${account.connection_status === "error" ? "border-amber-300/30 bg-amber-300/[0.08] text-amber-100" : "border-emerald-300/24 bg-emerald-300/[0.09] text-emerald-100"}`}>
                  {account.connection_status === "error" ? "Attention" : "Active"}
                </span>
              </div>
              <div className="mt-2 text-xs text-white/55">{account.institution_name || "Institution unavailable"}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-white/40">
                <span>{formatFinancialAccountType(account)}</span>
                {account.mapped_to_qbo ? (
                  <>
                    <span className="h-1 w-1 rounded-full bg-white/25" />
                    <span>Mapped to QBO</span>
                  </>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-3 rounded-xl border border-white/8 bg-white/[0.03] px-4 py-6 text-center text-sm text-white/45">
          No currently connected bank or credit-card accounts were found for this business.
        </div>
      )}
    </div>
  );
}

function CanonicalCoaReviewPanel({ data, accounts = [], busyAction = "", onResolve }) {
  const summary = data?.summary || {};
  const review = Array.isArray(data?.needs_review) ? data.needs_review : [];
  const activity = Array.isArray(data?.this_month_activity) ? data.this_month_activity : [];
  const decisions = Array.isArray(data?.decisions) ? data.decisions : review;
  const [selectedExistingAccounts, setSelectedExistingAccounts] = useState({});
  const dropdownAccounts = useMemo(() => accounts.map(normalizeAccountForBooksDropdown), [accounts]);
  useEffect(() => {
    setSelectedExistingAccounts({});
  }, [decisions.map((decision) => decision.canonical_account_key).join("|")]);

  return (
    <div className="rounded-2xl border border-white/10 bg-black/18 p-4">
      <div className="flex flex-col gap-3 border-b border-white/10 pb-4 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="text-xs uppercase tracking-[0.14em] text-emerald-200/75">Chart of Accounts</div>
          <h3 className="mt-1 text-lg font-semibold text-white">Canonical Account Review</h3>
        </div>
        <div className="grid grid-cols-4 gap-2 text-center text-xs">
          <MiniStat label="Needs Approval" value={summary.needs_review_count || 0} />
          <MiniStat label="Created" value={summary.created_by_bizzi_count || 0} />
          <MiniStat label="Mapped" value={summary.mapped_existing_count || 0} />
        </div>
      </div>
      <div className="mt-3 text-xs uppercase tracking-[0.14em] text-amber-100/70">Needs Approval</div>
      {decisions.length ? (
        <div className="mt-2 space-y-2">
          {decisions.map((decision) => {
            const usage = decision.candidate_usage || {};
            const useBusy = busyAction === `canonical-coa:${decision.canonical_account_key}:use_existing`;
            const createBusy = busyAction === `canonical-coa:${decision.canonical_account_key}:create_preferred`;
            const selectedExistingId = selectedExistingAccounts[decision.canonical_account_key] || decision.candidate_qbo_account_id || "";
            const examples = Array.isArray(decision.selected_month_examples) ? decision.selected_month_examples : [];
            return (
              <div key={`${decision.realm_id || "realm"}-${decision.canonical_account_key}`} className="rounded-xl border border-amber-300/18 bg-amber-300/[0.06] px-3 py-3">
                <div className="grid gap-3 xl:grid-cols-[minmax(220px,0.95fr)_minmax(220px,0.9fr)_minmax(220px,1fr)_minmax(260px,1.1fr)]">
                  <div>
                    <div className="text-sm font-semibold text-white">{decision.bizzi_account_name || decision.canonical_account_key}</div>
                    <div className="mt-0.5 text-[11px] text-white/45">{decision.canonical_account_key}</div>
                    <div className="mt-2 text-xs text-white/65">
                      {decision.candidate_qbo_account_type || "Account"}
                      {decision.candidate_qbo_account_subtype ? ` · ${decision.candidate_qbo_account_subtype}` : ""}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-[0.12em] text-white/38">Existing status</div>
                    <div className="mt-1 text-xs text-white/75">{decision.candidate_qbo_account_name || "No existing candidate"}</div>
                    <div className="mt-1 text-[11px] text-white/45">{formatCoaStatus(decision.status)}</div>
                  </div>
                  <div className="text-xs text-white/65">
                    <div className="font-medium text-white/82">{Number(decision.selected_month_transaction_count || decision.affected_transaction_count || 0)} current-month transaction{Number(decision.selected_month_transaction_count || decision.affected_transaction_count || 0) === 1 ? "" : "s"}</div>
                    {examples.length ? (
                      <div className="mt-1 space-y-0.5">
                        {examples.map((example) => (
                          <div key={example.transaction_id} className="truncate text-[11px] text-white/50">
                            {formatShortDate(example.date)} · {example.merchant || "Transaction"}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="mt-1 text-[11px] text-white/42">No examples available.</div>
                    )}
                    <div className="mt-1 text-[11px] text-white/38">{Number(usage.transaction_count || 0)} prior account uses</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-amber-100/85">{decision.recommendation?.reason || decision.review_reason || "Human decision required."}</div>
                    {usage.earliest_transaction_date || usage.latest_transaction_date ? (
                      <div className="mt-0.5 text-[11px] text-white/40">
                        {formatShortDate(usage.earliest_transaction_date)} - {formatShortDate(usage.latest_transaction_date)}
                      </div>
                    ) : null}
                  </div>
                </div>
                <div className="mt-3 grid gap-2 md:grid-cols-[minmax(240px,1fr)_auto] md:items-center">
                  <CoaDropdown
                    value={selectedExistingId}
                    suggestedId={decision.candidate_qbo_account_id || ""}
                    suggestedName={decision.candidate_qbo_account_name || ""}
                    accounts={dropdownAccounts}
                    status="needs_review"
                    disabled={useBusy || createBusy || !dropdownAccounts.length}
                    onChange={(accountId) => setSelectedExistingAccounts((current) => ({ ...current, [decision.canonical_account_key]: accountId }))}
                  />
                  <div className="flex flex-wrap gap-2 md:justify-end">
                    <button
                      type="button"
                      onClick={() => onResolve?.({ ...decision, candidate_qbo_account_id: selectedExistingId }, "use_existing")}
                      disabled={!onResolve || Boolean(busyAction) || !selectedExistingId}
                      className="rounded-lg border border-white/12 bg-white/[0.06] px-2.5 py-1 text-xs text-white/80 hover:bg-white/[0.1] disabled:opacity-50"
                    >
                      {useBusy ? "Mapping..." : "Map Existing"}
                    </button>
                    <button
                      type="button"
                      onClick={() => onResolve?.(decision, "create_preferred")}
                      disabled={!onResolve || Boolean(busyAction)}
                      className="rounded-lg border border-emerald-300/18 bg-emerald-300/[0.09] px-2.5 py-1 text-xs font-semibold text-emerald-100 hover:bg-emerald-300/[0.14] disabled:opacity-50"
                    >
                      {createBusy ? "Creating..." : "Create Recommended Account"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="mt-2 rounded-xl border border-white/8 bg-white/[0.03] px-3 py-4 text-sm text-white/45">
          No current-month canonical account approvals are waiting.
        </div>
      )}
      <div className="mt-5 border-t border-white/8 pt-4">
        <div className="text-xs uppercase tracking-[0.14em] text-white/45">This Month&apos;s Account Activity</div>
      </div>
      {activity.length ? (
        <div className="mt-3 overflow-hidden rounded-xl border border-white/10">
          <div className="grid grid-cols-[1.1fr_1.1fr_120px_80px] gap-2 border-b border-white/8 bg-white/[0.04] px-3 py-2 text-[11px] uppercase tracking-[0.12em] text-white/40">
            <span>Bizzi Account</span>
            <span>QuickBooks Account</span>
            <span>Status</span>
            <span className="text-right">Month Uses</span>
          </div>
          <div className="divide-y divide-white/[0.06]">
            {activity.map((row) => (
              <div key={`${row.canonical_account_key}-${row.qbo_account_id || row.status}`} className="grid grid-cols-[1.1fr_1.1fr_120px_80px] gap-2 px-3 py-2 text-xs text-white/70">
                <span className="truncate font-medium text-white/85">{row.bizzi_account_name || row.canonical_account_key}</span>
                <span className="truncate">{row.qbo_account_name || "Needs review"}</span>
                <span className={row.status === "needs_review" ? "text-amber-200" : row.status === "created_by_bizzi" ? "text-emerald-200" : "text-white/60"}>
                  {formatCoaStatus(row.status)}
                </span>
                <span className="text-right">{row.selected_month_transaction_count || 0}</span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="mt-3 rounded-xl border border-white/8 bg-white/[0.03] px-3 py-4 text-sm text-white/45">
          No canonical account creation or mapping activity has been recorded for this month.
        </div>
      )}
    </div>
  );
}

function patchResolvedCanonicalVendor(detail, row, action, result = {}) {
  const vendorData = detail?.canonical_vendors;
  if (!vendorData || !row?.canonical_vendor_id) return detail;
  const vendorId = String(row.canonical_vendor_id);
  const withoutVendor = (rows) => (Array.isArray(rows) ? rows.filter((item) => String(item?.canonical_vendor_id) !== vendorId) : []);
  const mappedExisting = action === "use_existing";
  const mapping = result?.mapping || {};
  const resolved = {
    ...row,
    status: mappedExisting ? "mapped_existing" : "created_by_bizzi",
    qbo_vendor_id: mapping.qbo_vendor_id || result?.qbo_entity_id || row.candidate_qbo_vendor_id || row.qbo_vendor_id || null,
    qbo_display_name: mapping.qbo_display_name || result?.vendor_name || row.candidate_qbo_vendor_name || row.qbo_display_name || row.display_name,
    activity_at: new Date().toISOString(),
    mapped_at: mappedExisting ? new Date().toISOString() : row.mapped_at || null,
    created_at: mappedExisting ? row.created_at || null : new Date().toISOString(),
    review_reason: null,
    exception_type: null,
  };
  const previousAttention = Array.isArray(vendorData.needs_attention)
    ? vendorData.needs_attention.length
    : Array.isArray(vendorData.needs_review) ? vendorData.needs_review.length : 0;
  const nextAttention = Math.max(0, previousAttention - 1);
  const created = withoutVendor(vendorData.created_this_month);
  const mapped = withoutVendor(vendorData.mapped_existing);
  if (mappedExisting) mapped.unshift(resolved);
  else created.unshift(resolved);
  return {
    ...detail,
    canonical_vendors: {
      ...vendorData,
      rows: (Array.isArray(vendorData.rows) ? vendorData.rows : []).map((item) => String(item?.canonical_vendor_id) === vendorId ? resolved : item),
      needs_attention: withoutVendor(vendorData.needs_attention),
      needs_review: withoutVendor(vendorData.needs_review),
      created_this_month: created,
      mapped_existing: mapped,
      summary: {
        ...(vendorData.summary || {}),
        needs_attention_count: nextAttention,
        needs_review_count: nextAttention,
        created_this_month_count: created.length,
        created_by_bizzi_count: mappedExisting ? Number(vendorData.summary?.created_by_bizzi_count || 0) : Number(vendorData.summary?.created_by_bizzi_count || 0) + 1,
        mapped_existing_this_month_count: mapped.length,
        mapped_existing_count: mappedExisting ? Number(vendorData.summary?.mapped_existing_count || 0) + 1 : Number(vendorData.summary?.mapped_existing_count || 0),
      },
    },
  };
}

function CanonicalVendorReviewPanel({ data, busyAction = "", onResolve }) {
  const summary = data?.summary || {};
  const attention = Array.isArray(data?.needs_attention) ? data.needs_attention : Array.isArray(data?.needs_review) ? data.needs_review : [];
  const created = Array.isArray(data?.created_this_month) ? data.created_this_month : [];
  const mapped = Array.isArray(data?.mapped_existing) ? data.mapped_existing : [];

  return (
    <div className="rounded-2xl border border-white/10 bg-black/18 p-4">
      <div className="flex flex-col gap-3 border-b border-white/10 pb-4 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="text-xs uppercase tracking-[0.14em] text-emerald-200/75">Vendors</div>
          <h3 className="mt-1 text-lg font-semibold text-white">Vendor Activity</h3>
        </div>
        <div className="grid grid-cols-3 gap-2 text-center text-xs">
          <MiniStat label="Attention" value={summary.needs_attention_count ?? summary.needs_review_count ?? 0} />
          <MiniStat label="Created" value={summary.created_this_month_count ?? summary.created_by_bizzi_count ?? 0} />
          <MiniStat label="Mapped" value={summary.mapped_existing_this_month_count ?? summary.mapped_existing_count ?? 0} />
          <MiniStat label="Aliases" value={summary.new_aliases_learned_count || 0} />
        </div>
      </div>
      <div className="mt-3 text-xs uppercase tracking-[0.14em] text-amber-100/70">Needs Attention</div>
      {attention.length ? (
        <div className="mt-3 space-y-2">
          {attention.map((row) => {
            const useBusy = busyAction === `canonical-vendor:${row.canonical_vendor_id}:use_existing`;
            const createBusy = busyAction === `canonical-vendor:${row.canonical_vendor_id}:create_bizzi`;
            return (
              <div key={row.canonical_vendor_id} className="rounded-xl border border-amber-300/18 bg-amber-300/[0.06] px-3 py-2">
                <div className="grid gap-2 lg:grid-cols-[1fr_1fr_1.2fr]">
                  <div>
                    <div className="text-xs font-semibold text-white/90">{row.display_name}</div>
                    <div className="mt-0.5 text-[11px] text-white/45">{row.primary_evidence_type || "canonical vendor"}</div>
                  </div>
                  <div>
                    <div className="text-xs text-white/75">{row.candidate_qbo_vendor_name || row.qbo_display_name || "No candidate"}</div>
                    <div className="mt-0.5 text-[11px] text-white/45">QuickBooks Vendor</div>
                  </div>
                  <div className="text-[11px] text-amber-100/85">{row.review_reason || row.exception_type || "Human decision required."}</div>
                </div>
                {row.aliases?.length ? (
                  <div className="mt-2 truncate text-[11px] text-white/45">Aliases: {row.aliases.join(", ")}</div>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-2">
                  {row.candidate_qbo_vendor_id ? (
                    <button
                      type="button"
                      onClick={() => onResolve?.(row, "use_existing")}
                      disabled={!onResolve || Boolean(busyAction)}
                      className="rounded-lg border border-white/12 bg-white/[0.06] px-2.5 py-1 text-xs text-white/80 hover:bg-white/[0.1] disabled:opacity-50"
                    >
                      {useBusy ? "Saving..." : "Use Existing"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => onResolve?.(row, "create_bizzi")}
                    disabled={!onResolve || Boolean(busyAction)}
                    className="rounded-lg border border-white/12 bg-white/[0.06] px-2.5 py-1 text-xs text-white/80 hover:bg-white/[0.1] disabled:opacity-50"
                  >
                    {createBusy ? "Creating..." : "Create Bizzi Vendor"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="mt-2 rounded-xl border border-white/8 bg-white/[0.03] px-3 py-4 text-sm text-white/45">
          No vendor exceptions need accountant attention.
        </div>
      )}

      <div className="mt-5 grid gap-4 xl:grid-cols-2">
        <VendorAuditTable
          title="Created This Month"
          rows={created}
          empty="No QBO vendors were created by Bizzi this month."
          dateKey="created_at"
        />
        <VendorAuditTable
          title="Mapped to Existing"
          rows={mapped}
          empty="No existing QBO vendor mappings were recorded this month."
          dateKey="mapped_at"
        />
      </div>
    </div>
  );
}

function VendorAuditTable({ title, rows = [], empty, dateKey }) {
  return (
    <div>
      <div className="text-xs uppercase tracking-[0.14em] text-white/45">{title}</div>
      {rows.length ? (
        <div className="mt-2 overflow-hidden rounded-xl border border-white/10">
          <div className="grid grid-cols-[1.1fr_1.1fr_120px_80px] gap-2 border-b border-white/8 bg-white/[0.04] px-3 py-2 text-[11px] uppercase tracking-[0.12em] text-white/40">
            <span>Vendor</span>
            <span>QuickBooks Vendor</span>
            <span>Date</span>
            <span className="text-right">Aliases</span>
          </div>
          <div className="divide-y divide-white/[0.06]">
            {rows.map((row) => (
              <div key={row.canonical_vendor_id} className="grid grid-cols-[1.1fr_1.1fr_120px_80px] gap-2 px-3 py-2 text-xs text-white/70">
                <span className="truncate font-medium text-white/85" title={row.aliases?.length ? `Aliases: ${row.aliases.join(", ")}` : undefined}>
                  {row.display_name}
                </span>
                <span className="truncate">{row.qbo_display_name || "Unmapped"}</span>
                <span className="text-white/55">{formatShortDate(row[dateKey] || row.activity_at || row.updated_at)}</span>
                <span className="text-right" title={row.aliases?.length ? row.aliases.join(", ") : undefined}>{row.alias_count || 0}</span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="mt-3 rounded-xl border border-white/8 bg-white/[0.03] px-3 py-4 text-sm text-white/45">
          {empty}
        </div>
      )}
    </div>
  );
}

function SourceLedgerPanel({
  snapshot,
  loading,
  error,
  refreshing,
  refreshMessage,
  accountDetails,
  accounts,
  busyTransaction,
  businessId,
  month,
  accountSearch,
  onAccountSearch,
  onRefresh,
  onLoadAccountTransactions,
  onAccountChange,
  onCreateAccount,
  onAccountCreated,
  accountTypes,
}) {
  const snapshotAccounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : [];
  const accountDetailState = accountDetails || {};
  const [expandedAccountKeys, setExpandedAccountKeys] = useState(() => new Set());
  const [pnlAccountDrafts, setPnlAccountDrafts] = useState({});
  const [pnlReclassErrors, setPnlReclassErrors] = useState({});
  const [pnlReclassSuccesses, setPnlReclassSuccesses] = useState({});
  const filteredSnapshotAccounts = useMemo(() => {
    const query = String(accountSearch || "").trim().toLowerCase();
    return snapshotAccounts
      .filter((account) => !query || `${account.account_path || account.account_name || ""} ${account.account_type || ""}`.toLowerCase().includes(query))
      .sort((a, b) => Number(a.display_order || 0) - Number(b.display_order || 0) || Number(a.row_order || 0) - Number(b.row_order || 0) || String(a.account_name || "").localeCompare(String(b.account_name || "")));
  }, [accountSearch, snapshotAccounts]);
  const dropdownAccounts = useMemo(() => (accounts || []).map(normalizeAccountForBooksDropdown), [accounts]);
  const toggleAccountGroup = useCallback((account) => {
    const groupKey = getQboPnlAccountKey(account);
    let shouldLoad = false;
    setExpandedAccountKeys((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else {
        next.add(groupKey);
        const detail = accountDetailState[groupKey];
        const currentDetail = String(detail?.snapshotId || "") === String(snapshot?.id || "") ? detail : null;
        shouldLoad = !currentDetail?.loaded && !currentDetail?.loading;
      }
      return next;
    });
    if (shouldLoad) onLoadAccountTransactions?.(account, { reset: true });
  }, [accountDetailState, onLoadAccountTransactions, snapshot?.id]);

  useEffect(() => {
    setExpandedAccountKeys(new Set());
    setPnlAccountDrafts({});
    setPnlReclassErrors({});
    setPnlReclassSuccesses({});
  }, [businessId, month]);

  useEffect(() => {
    setPnlAccountDrafts({});
    setPnlReclassErrors({});
    setPnlReclassSuccesses({});
  }, [snapshot?.id]);

  const hasSnapshot = Boolean(snapshot?.id);
  const lastRefreshed = snapshot?.pulled_at ? formatDateTime(snapshot.pulled_at) : "";

  useEffect(() => {
    if (!hasSnapshot) return;
    filteredSnapshotAccounts.forEach((account) => {
      const key = getQboPnlAccountKey(account);
      const detail = accountDetailState[key];
      const currentDetail = String(detail?.snapshotId || "") === String(snapshot?.id || "") ? detail : null;
      if (expandedAccountKeys.has(key) && !currentDetail?.loaded && !currentDetail?.loading) {
        onLoadAccountTransactions?.(account, { reset: true });
      }
    });
  }, [accountDetailState, expandedAccountKeys, filteredSnapshotAccounts, hasSnapshot, onLoadAccountTransactions, snapshot?.id]);

  const handleRefresh = useCallback(async () => {
    await onRefresh?.();
  }, [onRefresh]);

  const handlePnlAccountDraftChange = useCallback((txn, accountId) => {
    const rowKey = getQboPnlTransactionKey(txn);
    if (!rowKey) return;
    const currentAccountId = String(txn?.qbo_account_id || "");
    const nextAccountId = String(accountId || "");
    setPnlReclassErrors((current) => {
      if (!current[rowKey]) return current;
      const next = { ...current };
      delete next[rowKey];
      return next;
    });
    setPnlReclassSuccesses((current) => {
      if (!current[rowKey]) return current;
      const next = { ...current };
      delete next[rowKey];
      return next;
    });
    setPnlAccountDrafts((current) => {
      const next = { ...current };
      if (!nextAccountId || nextAccountId === currentAccountId) delete next[rowKey];
      else next[rowKey] = nextAccountId;
      return next;
    });
  }, []);

  const handlePnlAccountDraftCancel = useCallback((txn) => {
    const rowKey = getQboPnlTransactionKey(txn);
    if (!rowKey) return;
    setPnlAccountDrafts((current) => {
      if (!current[rowKey]) return current;
      const next = { ...current };
      delete next[rowKey];
      return next;
    });
    setPnlReclassErrors((current) => {
      if (!current[rowKey]) return current;
      const next = { ...current };
      delete next[rowKey];
      return next;
    });
  }, []);

  const handlePnlConfirmReclass = useCallback(async (txn) => {
    const rowKey = getQboPnlTransactionKey(txn);
    const draftAccountId = rowKey ? pnlAccountDrafts[rowKey] : "";
    if (!rowKey || !draftAccountId || !txn?.bizzi_transaction_id) return;
    setPnlReclassErrors((current) => {
      if (!current[rowKey]) return current;
      const next = { ...current };
      delete next[rowKey];
      return next;
    });
    try {
      const result = await onAccountChange?.(txn, draftAccountId, {
        transactionId: txn.bizzi_transaction_id,
        requireBizziLinked: true,
        pnlOnly: true,
        throwOnError: true,
      });
      if (result?.ok) {
        setPnlAccountDrafts((current) => {
          if (!current[rowKey]) return current;
          const next = { ...current };
          delete next[rowKey];
          return next;
        });
        setPnlReclassSuccesses((current) => ({
          ...current,
          [rowKey]: result?.tax_workspace_update?.status === "pending"
            ? "Books saved; Tax update pending"
            : "Reclassified in QuickBooks and Bizzi · Tax deductions updating",
        }));
        setExpandedAccountKeys((current) => {
          const next = new Set(current);
          next.add(getQboPnlAccountKey({ qbo_account_id: draftAccountId, id: draftAccountId }));
          return next;
        });
      }
    } catch (e) {
      setPnlAccountDrafts((current) => {
        if (!current[rowKey]) return current;
        const next = { ...current };
        delete next[rowKey];
        return next;
      });
      setPnlReclassErrors((current) => ({
        ...current,
        [rowKey]: friendlyReclassificationError(e),
      }));
    }
  }, [onAccountChange, pnlAccountDrafts]);

  return (
    <div className="rounded-2xl border border-white/10 bg-black/18 p-4">
      <div className="flex flex-col gap-3 border-b border-white/10 pb-4 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="text-xs uppercase tracking-[0.14em] text-emerald-200/75">QuickBooks P&amp;L</div>
          <h3 className="mt-1 text-lg font-semibold text-white">Monthly P&amp;L Review</h3>
          <p className="mt-1 text-xs text-white/45">Live review of the selected month&apos;s QuickBooks Profit &amp; Loss.</p>
          {lastRefreshed ? <p className="mt-1 text-xs text-white/35">Last refreshed {lastRefreshed}</p> : null}
        </div>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={refreshing}
          className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/[0.06] px-3 py-2 text-sm text-white/75 hover:bg-white/[0.1] disabled:opacity-50"
        >
          <RefreshCcw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
          {refreshing ? "Refreshing..." : "Refresh from QuickBooks"}
        </button>
      </div>

      {error ? (
        <div className="mt-3 rounded-xl border border-amber-300/20 bg-amber-300/[0.08] px-3 py-2 text-xs text-amber-100">
          Refresh failed: {error}
        </div>
      ) : null}
      {refreshMessage ? (
        <div className="mt-3 rounded-xl border border-emerald-300/14 bg-emerald-300/[0.055] px-3 py-2 text-xs text-emerald-100/85">
          {refreshMessage}
        </div>
      ) : null}

      <QboPnlPreview snapshot={snapshot} />

      <div className="mt-4 flex flex-col gap-2 rounded-2xl border border-white/8 bg-black/18 p-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-white/10 bg-[#101216] px-3 py-2">
          <Search className="h-4 w-4 shrink-0 text-white/35" />
          <input
            value={accountSearch}
            onChange={(event) => onAccountSearch(event.target.value)}
            placeholder="Search QuickBooks P&L accounts by name or type"
            className="min-w-0 flex-1 bg-transparent text-sm text-white outline-none placeholder:text-white/35"
          />
        </div>
        <div className="text-xs text-white/45">{filteredSnapshotAccounts.length} P&amp;L accounts</div>
      </div>

      <div className="mt-4 max-h-[720px] space-y-2 overflow-y-auto pr-1">
        {loading ? (
          <div className="flex min-h-40 items-center justify-center rounded-xl border border-white/8 bg-white/[0.03] text-sm text-white/55">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading QuickBooks P&amp;L snapshot...
          </div>
        ) : !hasSnapshot ? (
          <div className="rounded-xl border border-white/8 bg-white/[0.03] px-4 py-8 text-center text-sm text-white/50">
            No QuickBooks P&amp;L snapshot has been pulled for {formatMonth(month)}.
            <div className="mt-3">
              <button
                type="button"
                onClick={handleRefresh}
                disabled={refreshing}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-emerald-300/20 bg-emerald-300/[0.09] px-3 py-2 text-xs font-semibold text-emerald-100 hover:bg-emerald-300/[0.14] disabled:opacity-45"
              >
                {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCcw className="h-4 w-4" />}
                {refreshing ? "Refreshing..." : "Refresh from QuickBooks"}
              </button>
            </div>
          </div>
        ) : filteredSnapshotAccounts.length ? (
          filteredSnapshotAccounts.map((account) => {
            const groupKey = getQboPnlAccountKey(account);
            const expanded = expandedAccountKeys.has(groupKey);
            const cachedDetail = accountDetailState[groupKey] || {};
            const detail = String(cachedDetail?.snapshotId || "") === String(snapshot?.id || "") ? cachedDetail : {};
            const rows = Array.isArray(detail.rows) ? detail.rows : [];
            const loadedCount = rows.length;
            const totalCount = Number(detail.totalCount ?? account.metadata?.transaction_count ?? loadedCount);
            const hasMore = detail.loaded && loadedCount < totalCount;
            return (
              <div key={groupKey} className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
                <button
                  type="button"
                  onClick={() => toggleAccountGroup(account)}
                  aria-expanded={expanded}
                  aria-controls={`monthly-review-qbo-pnl-${groupKey}`}
                  className="flex w-full flex-col gap-2 px-3 py-3 text-left transition hover:bg-white/[0.045] focus:outline-none focus:ring-2 focus:ring-emerald-300/45 md:grid md:grid-cols-[minmax(220px,1fr)_150px_150px] md:items-center"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {expanded ? <ChevronDown className="h-4 w-4 shrink-0 text-white/45" /> : <ChevronRight className="h-4 w-4 shrink-0 text-white/45" />}
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold leading-tight text-white">{account.account_path || account.account_name || "QuickBooks account"}</div>
                      <div className="text-[10px] uppercase tracking-[0.12em] text-white/35">{account.account_type || "P&L Account"}</div>
                    </div>
                  </div>
                  <div className="text-xs text-white/50 md:text-right">
                    {detail.loaded ? `${totalCount} transaction${totalCount === 1 ? "" : "s"}` : "Expand for transactions"}
                  </div>
                  <div className={`text-sm font-semibold md:text-right ${Number(account.total_amount || 0) < 0 ? "text-rose-200" : "text-emerald-100"}`}>
                    {formatCurrency(account.total_amount)}
                  </div>
                </button>

                {expanded ? (
                  <div id={`monthly-review-qbo-pnl-${groupKey}`} className="divide-y divide-white/[0.06] border-t border-white/8">
                    {detail.loading && !rows.length ? (
                      <div className="flex min-h-24 items-center justify-center px-3 py-5 text-sm text-white/50">
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Loading QuickBooks transactions...
                      </div>
                    ) : detail.error ? (
                      <div className="px-3 py-4 text-sm text-amber-100">{detail.error}</div>
                    ) : rows.length ? (
                      <>
                        {rows.map((txn) => {
                          const linked = Boolean(txn.bizzi_transaction_id);
                          const identityComplete = Boolean(txn.qbo_txn_id && txn.qbo_txn_type);
                          const supportedTxnType = QBO_PNL_RECLASSIFIABLE_TYPES.has(String(txn.qbo_txn_type || ""));
                          const editable = linked && identityComplete && supportedTxnType;
                          const docNumber = txn.metadata?.qbo_doc_number || "";
                          const rowKey = getQboPnlTransactionKey(txn);
                          const currentAccountId = String(txn.qbo_account_id || "");
                          const draftAccountId = rowKey ? pnlAccountDrafts[rowKey] : "";
                          const selectedAccountId = draftAccountId || currentAccountId;
                          const hasDraft = Boolean(draftAccountId && draftAccountId !== currentAccountId);
                          const rowError = rowKey ? pnlReclassErrors[rowKey] : "";
                          const rowSuccess = rowKey ? pnlReclassSuccesses[rowKey] : "";
                          const busy = Boolean(txn.bizzi_transaction_id) && busyTransaction === txn.bizzi_transaction_id;
                          const rowDropdownAccounts = filterPnlReclassTargetAccounts(dropdownAccounts, txn.qbo_txn_type, currentAccountId);
                          return (
                            <div key={txn.id || `${txn.qbo_txn_type}-${txn.qbo_txn_id}-${txn.txn_date}`} className="grid gap-2 px-3 py-2 text-xs xl:grid-cols-[76px_minmax(200px,1fr)_105px_110px_105px_minmax(210px,280px)] xl:items-center">
                              <div className="whitespace-nowrap text-white/45">{formatShortDate(txn.txn_date)}</div>
                              <div className="min-w-0">
                                <div className="truncate font-medium leading-tight text-white">{txn.entity_name || txn.payee_name || txn.vendor_name || txn.customer_name || txn.description || "QBO transaction"}</div>
                                <div className="truncate text-[11px] leading-tight text-white/38">{txn.memo || txn.description || txn.metadata?.qbo_split_account || txn.qbo_txn_id}</div>
                              </div>
                              <div className={`font-semibold xl:text-right ${Number(txn.amount || 0) < 0 ? "text-rose-200" : "text-emerald-100"}`}>
                                {formatCurrency(txn.amount)}
                              </div>
                              <span className="inline-flex w-fit rounded-full border border-sky-300/18 bg-sky-300/[0.08] px-2 py-0.5 text-[10px] font-medium text-sky-100">
                                {[txn.qbo_txn_type || "QBO", docNumber].filter(Boolean).join(" ")}
                              </span>
                              <span
                                className={`inline-flex w-fit rounded-full border px-2 py-0.5 text-[10px] font-medium ${linked ? "border-emerald-300/18 bg-emerald-300/[0.08] text-emerald-100" : "border-white/10 bg-white/[0.05] text-white/58"}`}
                                title={linked ? "Linked to a Bizzi bank transaction." : (identityComplete ? "This transaction exists in QuickBooks but is not linked to a Bizzi bank transaction." : "This QuickBooks report detail row lacks mutation-grade transaction identity and is read-only.")}
                              >
                                {linked ? "Bizzi linked" : (identityComplete ? "QBO only" : "QBO detail")}
                              </span>
                              <div className="flex items-center gap-2">
                                {editable ? (
                                  <div className="min-w-0 flex-1 space-y-1.5">
                                    <CoaDropdown
                                      value={selectedAccountId}
                                      suggestedId={currentAccountId}
                                      suggestedName={txn.qbo_account_name || ""}
                                      accounts={rowDropdownAccounts}
                                      onCreateAccount={onCreateAccount}
                                      onCreatedAccountSelect={(account) => {
                                        onAccountCreated?.(account);
                                        handlePnlAccountDraftChange(txn, String(account.id));
                                      }}
                                      accountTypes={accountTypes}
                                      creationContext={{
                                        amount: txn.amount,
                                        qboTxnType: txn.qbo_txn_type,
                                        allowedAccountTypes: allowedAccountTypesForPnlReclass(txn.qbo_txn_type),
                                      }}
                                      status="posted"
                                      onChange={(accountId) => handlePnlAccountDraftChange(txn, accountId)}
                                      disabled={busy || !rowDropdownAccounts.length}
                                    />
                                    {hasDraft ? (
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <button
                                          type="button"
                                          onClick={() => handlePnlConfirmReclass(txn)}
                                          disabled={busy}
                                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-300/18 bg-emerald-300/[0.09] px-2 py-1 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-300/[0.14] disabled:opacity-45"
                                        >
                                          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                                          Confirm Reclass
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => handlePnlAccountDraftCancel(txn)}
                                          disabled={busy}
                                          className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1 text-[11px] font-semibold text-white/58 hover:bg-white/[0.1] disabled:opacity-45"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    ) : busy ? (
                                      <div className="flex items-center gap-1.5 text-[11px] text-white/45">
                                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                        Reclassifying...
                                      </div>
                                    ) : null}
                                    {rowError ? <div className="text-[11px] text-amber-100">{rowError}</div> : null}
                                    {!rowError && rowSuccess ? <div className="text-[11px] text-emerald-100/85">{rowSuccess}</div> : null}
                                  </div>
                                ) : (
                                  <span className="text-[11px] text-white/42" title={linked && !supportedTxnType ? "This QuickBooks transaction type is read-only in Monthly Review." : "This transaction exists in QuickBooks but is not linked to a Bizzi bank transaction."}>
                                    Read-only
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                        {hasMore ? (
                          <div className="px-3 py-3">
                            <button
                              type="button"
                              onClick={() => onLoadAccountTransactions?.(account)}
                              disabled={detail.loading}
                              className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/[0.05] px-3 py-2 text-xs font-semibold text-white/70 hover:bg-white/[0.1] disabled:opacity-45"
                            >
                              {detail.loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                              Load More
                            </button>
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="px-3 py-5 text-center text-sm text-white/45">
                        {Number(account.total_amount || 0) !== 0 && account.metadata?.detail_status === "unavailable"
                          ? "QuickBooks detail could not be loaded for this account."
                          : `No QuickBooks transactions were returned for this account in ${formatMonth(month)}.`}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        ) : (
          <div className="rounded-xl border border-white/8 bg-white/[0.03] px-4 py-8 text-center text-sm text-white/45">
            No QuickBooks P&amp;L accounts found in this snapshot.
          </div>
        )}
      </div>
    </div>
  );
}

function QboPnlPreview({ snapshot }) {
  const rows = [
    ["Revenue", snapshot?.revenue],
    ["COGS", snapshot?.cogs],
    ["Expenses", snapshot?.expenses],
    ["Net Profit", snapshot?.net_profit],
  ];

  return (
    <div className="mt-4 rounded-2xl border border-white/8 bg-white/[0.035] p-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-white">QuickBooks P&amp;L Snapshot</div>
          <div className="mt-0.5 text-xs text-white/45">Authoritative totals from the selected month&apos;s QuickBooks Profit &amp; Loss.</div>
        </div>
        <div className={`text-lg font-semibold ${Number(snapshot?.net_profit || 0) < 0 ? "text-rose-200" : "text-emerald-100"}`}>
          {formatCurrency(snapshot?.net_profit)}
        </div>
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {rows.map(([label, value]) => (
          <MiniStat key={label} label={label} value={formatCurrency(value)} />
        ))}
      </div>
    </div>
  );
}

function OperatorResponsesPanel({
  data,
  accounts = [],
  busyAction,
  busyActions = {},
  rowErrors = {},
  onApprove,
  onCreateAccount,
  onAccountCreated,
  accountTypes,
}) {
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  const dropdownAccounts = useMemo(() => accounts.map(normalizeAccountForBooksDropdown), [accounts]);
  const rowIdKey = rows.map((row) => row.request_id).join("|");
  const [selectedAccounts, setSelectedAccounts] = useState({});
  useEffect(() => {
    const currentIds = new Set(rows.map((row) => String(row.request_id)));
    setSelectedAccounts((current) => Object.fromEntries(
      Object.entries(current || {}).filter(([requestId]) => currentIds.has(String(requestId)))
    ));
  }, [rowIdKey]);
  return (
    <div className="rounded-2xl border border-white/10 bg-black/18 p-4">
      <div className="flex flex-col gap-2 border-b border-white/10 pb-4 md:flex-row md:items-start md:justify-between">
        <div>
          <div className="text-xs uppercase tracking-[0.14em] text-emerald-200/75">Operator Responses</div>
          <h3 className="mt-1 text-lg font-semibold text-white">{Number(data?.count || rows.length)} awaiting review</h3>
        </div>
      </div>
      <div className="mt-4 space-y-3">
        {rows.length ? rows.map((row) => {
          const busy = Boolean(busyActions?.[row.request_id]) || busyAction === `operator-response:${row.request_id}`;
          const rowError = rowErrors?.[row.request_id] || "";
          const selectedAccountId = selectedAccounts[row.request_id] || row.suggested_qbo_account_id || row.current_qbo_account_id || "";
          return (
            <div key={row.request_id} className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <div className="grid gap-3 lg:grid-cols-[minmax(220px,0.95fr)_minmax(280px,1.25fr)_minmax(260px,340px)] lg:items-start">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="truncate text-sm font-semibold text-white">{row.merchant || row.description || "Transaction"}</div>
                    {row.taxonomy_type ? (
                      <span className="rounded-full border border-amber-300/18 bg-amber-300/[0.08] px-2 py-0.5 text-[10px] uppercase tracking-[0.1em] text-amber-100/85">
                        {formatTaxonomyLabel(row.taxonomy_type)}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-1 text-xs text-white/50">
                    {formatShortDate(row.date)} · {formatCurrency(row.amount)} · {row.source_account || "Bank account"}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-white/45">
                    <span>{row.status || "needs_review"}</span>
                    <QboSyncStatusBadge status={row.qbo_sync_status} compact />
                  </div>
                  {row.suggested_qbo_account_name ? (
                    <div className="mt-2 text-xs text-emerald-100/70">Bizzi suggestion: {row.suggested_qbo_account_name}</div>
                  ) : null}
                  {row.current_qbo_account_name ? (
                    <div className="mt-1 text-xs text-white/45">Current GL: {row.current_qbo_account_name}</div>
                  ) : null}
                  {row.bank_memo ? (
                    <details className="mt-2 text-xs text-white/45">
                      <summary className="cursor-pointer text-white/50">Bank memo</summary>
                      <div className="mt-1 whitespace-pre-wrap text-white/60">{row.bank_memo}</div>
                    </details>
                  ) : null}
                </div>
                <div className="rounded-lg border border-cyan-300/14 bg-cyan-300/[0.05] p-3">
                  <div className="text-[10px] uppercase tracking-[0.12em] text-cyan-100/70">Customer answer</div>
                  <div className="mt-1 whitespace-pre-wrap text-sm font-medium leading-snug text-white">{row.answer_text || "No response text"}</div>
                  <div className="mt-3 border-t border-white/10 pt-2 text-xs text-white/55">{row.prompt_text || "Question not recorded"}</div>
                  <div className="mt-2 text-xs text-white/45">
                    {row.selected_intent ? `${row.selected_intent} · ` : ""}Answered {formatDateTime(row.answered_at)}
                    {row.answered_by_display ? ` by ${row.answered_by_display}` : ""}
                  </div>
                </div>
                <div className="space-y-2">
                  <CoaDropdown
                    value={selectedAccountId}
                    suggestedId={row.suggested_qbo_account_id || ""}
                    suggestedName={row.suggested_qbo_account_name || ""}
                    accounts={dropdownAccounts}
                    onCreateAccount={onCreateAccount}
                    onCreatedAccountSelect={(account) => {
                      onAccountCreated?.(account);
                      setSelectedAccounts((current) => ({ ...current, [row.request_id]: String(account.id) }));
                    }}
                    accountTypes={accountTypes}
                    creationContext={{
                      amount: row.signed_amount ?? row.amount,
                      direction: row.direction,
                      qboTxnType: row.qbo_txn_type,
                    }}
                    status="needs_review"
                    disabled={busy || !dropdownAccounts.length}
                    onChange={(accountId) => setSelectedAccounts((current) => ({ ...current, [row.request_id]: accountId }))}
                  />
                  <button
                    type="button"
                    onClick={() => onApprove?.(row, selectedAccountId)}
                    disabled={busy || !selectedAccountId}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-300/18 bg-emerald-300/[0.09] px-3 py-2 text-xs font-semibold text-emerald-100 hover:bg-emerald-300/[0.14] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                    Approve
                  </button>
                  {rowError ? (
                    <div className="rounded-lg border border-amber-300/18 bg-amber-300/[0.06] px-3 py-2 text-xs font-medium text-amber-100/85">
                      {rowError}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          );
        }) : (
          <div className="rounded-xl border border-white/8 bg-white/[0.03] px-4 py-8 text-center text-sm text-white/45">
            No answered Operator Requests are awaiting accountant review.
          </div>
        )}
      </div>
    </div>
  );
}

function ReconciliationTracePanel({ ledger, loading }) {
  const rows = Array.isArray(ledger?.reconciliation_trace) ? ledger.reconciliation_trace : [];
  const totals = ledger?.reconciliation_totals || {};

  return (
    <div className="mt-5 rounded-2xl border border-white/10 bg-black/16 p-4">
      <div className="flex flex-col gap-2 border-b border-white/10 pb-4 md:flex-row md:items-start md:justify-between">
        <div>
          <div className="text-xs uppercase tracking-[0.14em] text-emerald-200/75">Plaid to QBO Reconciliation</div>
          <h3 className="mt-1 text-lg font-semibold text-white">Posting Trace</h3>
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
          <MiniStat label="Plaid Transactions" value={totals.plaid_transactions_count ?? totals.plaid_count ?? rows.length} />
          <MiniStat label="Needs Review" value={totals.needs_review_count ?? 0} />
          <MiniStat label="Handled · Not Posted" value={totals.handled_not_posted_count ?? 0} />
          <MiniStat label="Posted & Matched" value={totals.posted_matched_count ?? 0} />
          <MiniStat label="Exceptions" value={totals.exceptions_count ?? 0} />
        </div>
      </div>

      <div className="mt-4 overflow-hidden rounded-2xl border border-white/8">
        <div className="hidden grid-cols-[82px_minmax(220px,1.4fr)_150px_96px_minmax(150px,0.85fr)_154px] gap-3 border-b border-white/8 bg-white/[0.035] px-3 py-2 text-[10px] uppercase tracking-[0.12em] text-white/38 lg:grid">
          <div>Date</div>
          <div>Transaction</div>
          <div>Bank Account</div>
          <div className="text-right">Amount</div>
          <div>Category</div>
          <div>Pipeline Status</div>
        </div>
        <div className="max-h-[420px] divide-y divide-white/[0.06] overflow-y-auto">
          {loading ? (
            <div className="flex min-h-28 items-center justify-center px-4 py-8 text-sm text-white/50">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading reconciliation trace...
            </div>
          ) : rows.length ? (
            rows.map((row) => (
              <div key={row.id} className="grid gap-2 px-3 py-2 text-xs lg:grid-cols-[82px_minmax(220px,1.4fr)_150px_96px_minmax(150px,0.85fr)_154px] lg:items-center">
                <div className="whitespace-nowrap text-white/45">{formatShortDate(row.plaid_date)}</div>
                <div className="min-w-0">
                  <div className="truncate font-medium leading-tight text-white">{row.payee || row.description || "Plaid transaction"}</div>
                  <div className="truncate text-[11px] leading-tight text-white/38">{row.description || row.plaid_transaction_id}</div>
                </div>
                <div className="truncate text-xs text-white/50" title={row.bank_account || "Bank account"}>{row.bank_account || "Bank account"}</div>
                <div className={`text-right text-xs font-semibold ${Number(row.amount || 0) < 0 ? "text-rose-100" : "text-emerald-100"}`}>
                  {formatCurrency(row.amount)}
                </div>
                <div className="min-w-0">
                  <div className="truncate text-white/80">{row.bizzi_gl_account || "Uncategorized"}</div>
                </div>
                <PipelineStatusBadge status={row.pipeline_status} />
              </div>
            ))
          ) : (
            <div className="px-4 py-8 text-center text-sm text-white/45">
              No reconciliation trace rows found for this month.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function FinalizeConfirmModal({ open, month, businessName, finalizing, openItems, confirmOpenItems, onReviewOpenItems, onNavigate, onCancel, onConfirm }) {
  if (!open) return null;
  return (
    <div
      data-monthly-review-finalize-dialog
      className="bizzy-modal-main-backdrop fixed inset-0 z-[10000] flex min-h-[100dvh] items-center justify-center overflow-y-auto px-4 py-8"
      role="presentation"
    >
      <div role="dialog" aria-modal="true" aria-labelledby="monthly-review-finalize-title" className="relative max-h-[calc(100dvh-4rem)] overflow-y-auto w-full max-w-lg rounded-2xl border border-white/[0.13] bg-[rgba(13,16,17,0.96)] p-5 shadow-[0_32px_100px_rgba(0,0,0,0.72),0_0_0_1px_rgba(74,222,128,0.035)] backdrop-blur-xl sm:p-6">
        <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-emerald-300/45 to-transparent" aria-hidden="true" />
        <div className="flex items-start gap-3">
          <div className="mt-1 rounded-full border border-emerald-300/20 bg-emerald-300/[0.08] p-2 text-emerald-100">
            <ClipboardCheck className="h-4 w-4" />
          </div>
          <div>
            <h3 id="monthly-review-finalize-title" className="text-lg font-semibold text-white">Approve monthly books?</h3>
            <p className="mt-2 text-sm text-white/58">
              This will mark {businessName || "this customer"} as reviewed for {formatMonth(month)} and show the customer-facing Financials stamp.
            </p>
          </div>
        </div>
        <div className="mt-5 rounded-xl border border-amber-300/16 bg-amber-300/[0.07] px-3 py-2 text-xs text-amber-100/90">
          Existing backend close blockers, QBO safeguards, and stamp audit history still apply.
        </div>
        {openItems?.items?.length > 0 ? (
          <div className="mt-4 rounded-xl border border-amber-300/20 bg-amber-300/[0.07] p-3 text-sm text-amber-100" role="alert">
            <p>{confirmOpenItems ? `Confirm approval with these open items for ${businessName || "this customer"}, ${formatMonth(month)}.` : "This month has open items. Review them or explicitly approve with these exceptions."}</p>
            <div className="mt-2 flex flex-wrap gap-3">
              {[["pending", "Pending"], ["needs_review", "Needs Review"], ["handled", "Handled but not posted"]].map(([status, label]) => (
                <button key={status} type="button" className="underline underline-offset-2" onClick={() => onNavigate(status)}>{label}: {openItems.counts[status] || 0}</button>
              ))}
            </div>
            <p className="mt-2 text-xs">The open transactions will keep their current workflow state. Current P&amp;L and other close checks still apply.</p>
            {!confirmOpenItems ? <button type="button" disabled={finalizing} className="mt-3 rounded-lg border border-amber-200/30 px-3 py-2 font-semibold" onClick={onReviewOpenItems}>Approve with open items</button> : null}
          </div>
        ) : null}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={finalizing}
            className="rounded-xl border border-white/12 bg-white/[0.05] px-4 py-2 text-sm font-semibold text-white/70 hover:bg-white/[0.1] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={finalizing || (Boolean(openItems?.items?.length) && !confirmOpenItems)}
            className="inline-flex items-center gap-2 rounded-xl border border-emerald-300/25 bg-emerald-300/[0.12] px-4 py-2 text-sm font-semibold text-emerald-100 hover:bg-emerald-300/[0.18] disabled:opacity-50"
          >
            {finalizing ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
            {confirmOpenItems ? "Confirm approval with open items" : "Approve Books"}
          </button>
        </div>
      </div>
    </div>
  );
}

function SectionCard({ section, busy, onUpdate }) {
  const definition = section.definition || {};
  const summary = section.summary || {};
  const sourceReview = section.source_review || {};
  const metrics = Array.isArray(summary.metrics) ? summary.metrics : [];
  const warnings = Array.isArray(summary.warnings) ? summary.warnings : [];
  const sourceHref = summary.deep_link || definition.route || "";
  const [notes, setNotes] = useState(section.notes || "");

  useEffect(() => {
    setNotes(section.notes || "");
  }, [section.notes]);

  const done = ["reviewed", "not_applicable"].includes(section.status);

  return (
    <div className={`rounded-2xl border p-4 ${sectionToneClass(summary.tone)}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            {done ? <CheckCircle2 className="h-4 w-4 text-emerald-200" /> : <Circle className="h-4 w-4 text-white/35" />}
            <h3 className="truncate text-sm font-semibold text-white">{definition.label || section.section_key}</h3>
            {section.changed_since_snapshot ? (
              <span className="rounded-full border border-amber-300/20 bg-amber-300/[0.08] px-2 py-0.5 text-[10px] text-amber-100">
                Changed
              </span>
            ) : null}
          </div>
          <p className="mt-2 text-xs uppercase tracking-[0.12em] text-white/35">{summary.label || "Review area"}</p>
          <p className="mt-1 text-lg font-semibold text-white">{summary.value || "Manual review required"}</p>
          <p className="mt-1 text-sm text-white/52">{summary.detail || "Inspect source data before marking this section reviewed."}</p>
        </div>
        <StatusPill status={section.status} />
      </div>

      {metrics.length ? (
        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {metrics.map((item) => (
            <div key={`${section.section_key}-${item.label}`} className={`rounded-xl border px-3 py-2 ${metricToneClass(item.tone)}`}>
              <div className="truncate text-[10px] uppercase tracking-[0.12em] text-white/42">{item.label}</div>
              <div className="mt-1 truncate text-sm font-semibold text-white">{String(item.value ?? "—")}</div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <MiniStat label="Exceptions" value={sourceReview.exception_count ?? warnings.length} />
        <MiniStat label="Sync State" value={titleCase(sourceReview.sync_state || "clear")} />
        <MiniStat label="Source Check" value={String(sourceReview.pass_fail || "pass").toUpperCase()} />
        <MiniStat label="Refreshed" value={formatShortDate(sourceReview.last_refreshed_at)} />
      </div>

      {warnings.length ? (
        <div className="mt-3 space-y-1.5">
          {warnings.map((warning) => (
            <div key={warning} className="rounded-xl border border-amber-300/16 bg-amber-300/[0.07] px-3 py-2 text-xs text-amber-100/90">
              {warning}
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-3 rounded-xl border border-emerald-300/14 bg-emerald-300/[0.055] px-3 py-2 text-xs text-emerald-100/85">
          No exception evidence detected for this section.
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <select
          value={section.status}
          onChange={(event) => onUpdate(section, { status: event.target.value, notes })}
          disabled={busy}
          className={SELECT_CLASS}
        >
          {SECTION_STATUS_OPTIONS.map((option) => (
            <option key={option.value} value={option.value} className="bg-[#101216] text-white">
              {option.label}
            </option>
          ))}
        </select>
        {sourceHref ? (
          <a
            href={sourceHref}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-sm text-white/75 hover:bg-white/[0.1] hover:text-white"
          >
            Open source
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        ) : null}
        {busy ? <Loader2 className="h-4 w-4 animate-spin text-white/55" /> : null}
      </div>

      <textarea
        value={notes}
        onChange={(event) => setNotes(event.target.value)}
        onBlur={() => {
          if ((section.notes || "") !== notes) onUpdate(section, { notes });
        }}
        placeholder="Section notes, exceptions, or what you verified"
        rows={2}
        className={`mt-3 w-full ${INPUT_CLASS}`}
      />
    </div>
  );
}

function PnlPreview({ preview }) {
  const buckets = preview?.buckets || {};
  const rows = [
    ["Revenue", buckets.revenue],
    ["COGS", buckets.cogs],
    ["Expenses", buckets.expenses],
    ["Net Profit", buckets.net_profit],
  ];

  return (
    <div className="mt-4 rounded-2xl border border-white/8 bg-white/[0.035] p-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-white">Live P&L Preview</div>
          <div className="mt-0.5 text-xs text-white/45">Updates from the monthly source ledger after GL edits.</div>
        </div>
        <div className={`text-lg font-semibold ${Number(buckets.net_profit || 0) < 0 ? "text-rose-200" : "text-emerald-100"}`}>
          {formatCurrency(buckets.net_profit)}
        </div>
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {rows.map(([label, value]) => (
          <MiniStat key={label} label={label} value={formatCurrency(value)} />
        ))}
      </div>
    </div>
  );
}

function MaterialityFlags({ flags = [] }) {
  if (!Array.isArray(flags) || !flags.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {flags.map((flag) => {
        const cls = flag.tone === "danger"
          ? "border-rose-300/20 bg-rose-300/[0.08] text-rose-100"
          : flag.tone === "warning"
            ? "border-amber-300/20 bg-amber-300/[0.08] text-amber-100"
            : "border-white/10 bg-white/[0.05] text-white/58";
        return (
          <span key={`${flag.key}-${flag.label}`} title={flag.detail || flag.label} className={`rounded-full border px-2 py-0.5 text-[10px] ${cls}`}>
            {flag.label}
          </span>
        );
      })}
    </div>
  );
}

function FinalizationGuardPanel({ guard = {} }) {
  const blockers = Array.isArray(guard.blockers) ? guard.blockers : [];
  return (
    <div className="mt-3 rounded-xl border border-amber-300/20 bg-amber-300/[0.07] px-3 py-3">
      <div className="flex items-center gap-2 text-xs font-semibold text-amber-100">
        <AlertTriangle className="h-4 w-4" />
        Finalization blocked by {guard.blocker_count || blockers.length} source-data issue{(guard.blocker_count || blockers.length) === 1 ? "" : "s"}
      </div>
      <div className="mt-2 grid gap-1.5 text-[11px] text-amber-50/82">
        {blockers.slice(0, 8).map((blocker, index) => (
          <div key={`${blocker.transaction_id}-${blocker.type}-${index}`} className="rounded-lg border border-amber-300/12 bg-black/20 px-2 py-1.5">
            <span className="font-semibold">{formatEventType(blocker.type)}:</span> {blocker.label} · {blocker.message}
          </div>
        ))}
        {blockers.length > 8 ? <div className="text-amber-100/70">Showing 8 of {blockers.length} blockers. Use the source ledger above to resolve the rest.</div> : null}
      </div>
    </div>
  );
}

function TransactionHistoryDrawer({ state, onClose }) {
  if (!state.open) return null;
  const txn = state.transaction || {};
  return (
    <div className="bizzy-modal-main-backdrop fixed inset-0 z-50 flex justify-end">
      <button type="button" className="min-w-0 flex-1 cursor-default" onClick={onClose} aria-label="Close history" />
      <aside className="h-full w-full max-w-xl overflow-y-auto border-l border-white/10 bg-[#0d0f12] p-5 shadow-[-18px_0_50px_rgba(0,0,0,0.35)]">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-xs uppercase tracking-[0.14em] text-emerald-200/70">Transaction Audit Trail</div>
            <h3 className="mt-1 text-lg font-semibold text-white">{txn.payee || txn.description || "Transaction"}</h3>
            <div className="mt-1 text-sm text-white/45">{formatShortDate(txn.date)} · {formatCurrency(txn.amount)}</div>
          </div>
          <button type="button" onClick={onClose} className="rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-sm text-white/70 hover:bg-white/[0.1]">
            Close
          </button>
        </div>

        <div className="mt-5 space-y-3">
          {state.loading ? (
            <div className="flex min-h-32 items-center justify-center rounded-xl border border-white/8 bg-white/[0.03] text-sm text-white/55">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading history...
            </div>
          ) : state.rows.length ? (
            state.rows.map((row) => (
              <div key={row.id} className="rounded-2xl border border-white/10 bg-white/[0.035] p-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="text-sm font-semibold text-white">{formatEventType(row.event_type)}</div>
                  <div className="shrink-0 text-[11px] text-white/38">{formatShortDate(row.created_at)}</div>
                </div>
                <div className="mt-1 text-xs text-white/45">{row.actor_email || "System"}</div>
                {row.notes ? <div className="mt-2 text-sm text-white/65">{row.notes}</div> : null}
                <HistoryDiff previousValue={row.previous_value} nextValue={row.next_value} />
              </div>
            ))
          ) : (
            <div className="rounded-xl border border-white/8 bg-white/[0.03] px-3 py-6 text-center text-sm text-white/45">
              No transaction-specific history yet.
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}

function HistoryDiff({ previousValue, nextValue }) {
  const previousAccount = previousValue?.final_qbo_account_name || previousValue?.account_name || previousValue?.status || "";
  const nextAccount = nextValue?.final_qbo_account_name || nextValue?.account_name || nextValue?.qbo_update?.final_qbo_account_name || nextValue?.status || "";
  const qboResult = nextValue?.qbo_update?.ok
    ? `Updated QBO ${nextValue.qbo_update.qbo_txn_type || ""} ${nextValue.qbo_update.qbo_txn_id || ""}`.trim()
    : nextValue?.posting_summary
      ? "Queued through QBO posting job"
      : "";
  if (!previousAccount && !nextAccount && !qboResult) return null;
  return (
    <div className="mt-3 grid gap-2 text-xs">
      {previousAccount || nextAccount ? (
        <div className="rounded-xl border border-white/8 bg-black/20 px-3 py-2">
          <div className="text-white/38">GL change</div>
          <div className="mt-1 text-white/75">{previousAccount || "None"} → {nextAccount || "None"}</div>
        </div>
      ) : null}
      {qboResult ? (
        <div className="rounded-xl border border-emerald-300/14 bg-emerald-300/[0.055] px-3 py-2 text-emerald-100/85">
          {qboResult}
        </div>
      ) : null}
    </div>
  );
}

function MiniStat({ label, value }) {
  return (
    <div className="rounded-xl border border-white/8 bg-black/20 px-3 py-2">
      <div className="text-[10px] uppercase tracking-[0.12em] text-white/38">{label}</div>
      <div className="mt-1 text-sm font-semibold text-white">{value}</div>
    </div>
  );
}

function PipelineStatusBadge({ status }) {
  const normalized = status || { key: "needs_review", label: "Needs Review", tone: "warning", detail: "" };
  const tone = normalized.tone || "neutral";
  const cls = tone === "good"
    ? "border-emerald-300/22 bg-emerald-300/[0.09] text-emerald-100"
    : tone === "info"
      ? "border-sky-300/18 bg-sky-300/[0.08] text-sky-100"
      : tone === "warning"
        ? "border-amber-300/22 bg-amber-300/[0.08] text-amber-100"
        : tone === "danger"
          ? "border-rose-300/24 bg-rose-300/[0.1] text-rose-100"
          : "border-white/10 bg-white/[0.05] text-white/65";
  const title = [normalized.detail, normalized.exception_reason].filter(Boolean).join(" · ") || normalized.label;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span className={`inline-flex max-w-full rounded-full border px-2.5 py-1 text-[11px] font-medium ${cls}`} title={title}>
        <span className="truncate">{normalized.label}</span>
      </span>
      {Array.isArray(normalized.secondary_statuses) && normalized.secondary_statuses.some((item) => item?.key === "pending_bank_transaction") ? (
        <span className="inline-flex rounded-full border border-white/10 bg-white/[0.045] px-2 py-0.5 text-[10px] text-white/55">
          Pending
        </span>
      ) : null}
    </div>
  );
}

function QboSyncStatusBadge({ status, compact = false }) {
  const normalized = status || { key: "needs_review", label: "Needs Review", tone: "neutral", detail: "" };
  const cls = normalized.tone === "good"
    ? "border-emerald-300/20 bg-emerald-300/[0.09] text-emerald-100"
    : normalized.tone === "warning"
      ? "border-amber-300/22 bg-amber-300/[0.09] text-amber-100"
      : normalized.tone === "danger"
        ? "border-rose-300/24 bg-rose-300/[0.1] text-rose-100"
        : "border-white/10 bg-white/[0.05] text-white/58";

  return (
    <div className="min-w-0">
      <span
        className={`inline-flex max-w-full items-center rounded-full border ${compact ? "px-2 py-0.5 text-[10px]" : "px-2.5 py-1 text-[11px]"} font-medium ${cls}`}
        title={normalized.detail || normalized.label}
      >
        <span className="truncate">{normalized.label}</span>
      </span>
      {!compact && normalized.detail ? <div className="mt-1 truncate text-[10px] text-white/35">{normalized.detail}</div> : null}
    </div>
  );
}

function ReconciliationStatusBadge({ status }) {
  const normalized = status || { key: "not_yet_eligible", label: "Not yet eligible", tone: "neutral" };
  const tone = normalized.tone || "neutral";
  const cls = tone === "good"
    ? "border-emerald-300/20 bg-emerald-300/[0.09] text-emerald-100"
    : tone === "info"
      ? "border-sky-300/18 bg-sky-300/[0.08] text-sky-100"
      : tone === "warning"
        ? "border-amber-300/22 bg-amber-300/[0.09] text-amber-100"
        : tone === "danger"
          ? "border-rose-300/24 bg-rose-300/[0.1] text-rose-100"
          : "border-white/10 bg-white/[0.05] text-white/58";
  return (
    <span className={`inline-flex w-fit max-w-full rounded-full border px-2.5 py-1 text-[11px] font-medium ${cls}`} title={normalized.detail || normalized.label}>
      <span className="truncate">{normalized.label}</span>
    </span>
  );
}

function TimelinePanel({ title, rows = [] }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
      <div className="text-sm font-semibold text-white">{title}</div>
      <div className="mt-3 max-h-72 space-y-2 overflow-y-auto pr-1">
        {rows.length ? rows.map((row) => (
          <div key={row.id} className="rounded-xl border border-white/8 bg-white/[0.035] px-3 py-2">
            <div className="flex items-center justify-between gap-3">
              <div className="truncate text-xs font-semibold text-white">{formatEventType(row.event_type)}</div>
              <div className="shrink-0 text-[11px] text-white/38">{formatShortDate(row.created_at)}</div>
            </div>
            <div className="mt-1 text-[11px] text-white/45">
              {row.actor_email || "System"}{row.section_key ? ` · ${row.section_key}` : ""}
            </div>
            {row.notes ? <div className="mt-1 text-xs text-white/62">{row.notes}</div> : null}
          </div>
        )) : (
          <div className="rounded-xl border border-white/8 bg-white/[0.03] px-3 py-4 text-sm text-white/45">
            No audit events yet.
          </div>
        )}
      </div>
    </div>
  );
}

function ReminderPanel({ reminders = [] }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-black/20 p-4">
      <div className="text-sm font-semibold text-white">Reminders</div>
      <div className="mt-3 max-h-72 space-y-2 overflow-y-auto pr-1">
        {reminders.length ? reminders.map((row) => (
          <div key={row.id} className="rounded-xl border border-white/8 bg-white/[0.035] px-3 py-2">
            <div className="flex items-center justify-between gap-3">
              <div className="truncate text-xs font-semibold text-white">{row.assigned_reviewer_email || "Unassigned"}</div>
              <div className="shrink-0 text-[11px] text-white/38">{formatShortDate(row.created_at)}</div>
            </div>
            <div className="mt-1 text-xs text-white/62">{row.message || "Reminder created."}</div>
            {row.due_at ? <div className="mt-1 text-[11px] text-white/40">Due {formatShortDate(row.due_at)}</div> : null}
          </div>
        )) : (
          <div className="rounded-xl border border-white/8 bg-white/[0.03] px-3 py-4 text-sm text-white/45">
            No reminders created yet.
          </div>
        )}
      </div>
    </div>
  );
}

function sectionToneClass(tone) {
  if (tone === "good") return "border-emerald-300/14 bg-emerald-300/[0.035]";
  if (tone === "warning") return "border-amber-300/18 bg-amber-300/[0.035]";
  if (tone === "danger") return "border-rose-300/18 bg-rose-300/[0.04]";
  return "border-white/10 bg-black/18";
}

function metricToneClass(tone) {
  if (tone === "good") return "border-emerald-300/14 bg-emerald-300/[0.055]";
  if (tone === "warning") return "border-amber-300/16 bg-amber-300/[0.06]";
  if (tone === "danger") return "border-rose-300/18 bg-rose-300/[0.065]";
  return "border-white/8 bg-black/20";
}

function StatusPill({ status, label = null }) {
  const normalized = status || "not_started";
  const cls = normalized === "finalized" || normalized === "reviewed" || normalized === "ready_to_finalize"
    ? "border-emerald-300/25 bg-emerald-300/[0.1] text-emerald-100"
    : normalized === "blocked"
      ? "border-rose-300/25 bg-rose-300/[0.1] text-rose-100"
      : "border-white/12 bg-white/[0.06] text-white/65";

  return (
    <span className={`shrink-0 rounded-full border px-2 py-1 text-[11px] font-medium ${cls}`}>
      {label || STATUS_LABELS[normalized] || normalized}
    </span>
  );
}

function ReviewedStamp({ stamp = {}, month }) {
  return (
    <div className="mt-3 inline-flex flex-col rounded-xl border border-emerald-300/24 bg-emerald-300/[0.08] px-3 py-2 text-emerald-50">
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.12em]">
        <CheckCircle2 className="h-4 w-4" />
        {formatMonth(month)} Reviewed
      </div>
      <div className="mt-1 text-xs text-emerald-100/78">Reviewed by {formatReviewerName(stamp.reviewed_by || stamp.reviewer_user_id)}</div>
      <div className="mt-0.5 text-xs text-emerald-100/62">{formatStampDateTime(stamp.completed_at)}</div>
    </div>
  );
}

function getMonthlyCloseStatus(detail, business) {
  if (detail?.stamp || business?.review_status === "finalized" || detail?.run?.status === "finalized") {
    return { key: "reviewed", label: "Reviewed" };
  }
  const raw = detail?.run?.status || business?.review_status || "not_started";
  if (!raw || raw === "not_started") return { key: "not_started", label: "Not Started" };
  return { key: "in_progress", label: "In Progress" };
}

function getBusinessQueueSubtext(business = {}) {
  if (business.review_status === "finalized" || business.finalized_at) return `Reviewed ${formatShortDate(business.finalized_at)}`;
  if (business.review_status === "not_started") return "Not started";
  return "Month close in progress";
}

function getBusinessQueueProgress(business = {}) {
  if (business.review_status === "finalized" || business.finalized_at) return 100;
  if (business.review_status === "not_started") return 0;
  return 50;
}

function formatReviewerName(value) {
  const raw = String(value || "Internal staff").trim();
  if (!raw.includes("@")) return raw;
  const local = raw.split("@")[0].replace(/[._-]+/g, " ").trim();
  if (!local) return raw;
  return local.replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatStampDateTime(value) {
  if (!value) return "not recorded";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "not recorded";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

function buildMonthOptions(currentValue, availablePeriods = []) {
  const periods = (Array.isArray(availablePeriods) ? availablePeriods : [])
    .map((period) => {
      const value = String(period?.value || period?.month || "").slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(value)) return null;
      return {
        ...period,
        value,
        label: period?.label || formatMonth(value),
        isPartialStartMonth: period?.isPartialStartMonth === true || period?.isPartialStart === true,
      };
    })
    .filter(Boolean);
  if (periods.length) return periods;
  if (currentValue) return [{ value: currentValue, label: formatMonth(currentValue) }];
  const value = currentMonthValue();
  return [{ value, label: formatMonth(value) }];
}

function MonthDropdown({ value, options = [], disabled = false, onChange }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const selected = options.find((option) => option.value === value) || options[0] || null;

  useEffect(() => {
    if (!open) return undefined;
    const close = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);

  const selectOption = (nextValue) => {
    setOpen(false);
    if (nextValue && nextValue !== value) onChange?.(nextValue);
  };

  return (
    <div ref={rootRef} className="relative z-[10030] min-w-[220px] isolate">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        className="flex w-full items-center justify-between gap-3 rounded-xl border border-white/12 bg-[#101216] px-3 py-2 text-left text-sm text-white outline-none transition hover:border-white/22 hover:bg-white/[0.06] focus:border-emerald-300/45 focus:ring-2 focus:ring-emerald-300/20 disabled:cursor-not-allowed disabled:opacity-50"
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="truncate">{selected ? `${selected.label}${selected.isPartialStartMonth ? " - Partial" : ""}` : "Select month"}</span>
        <ChevronDown className={`h-4 w-4 shrink-0 text-white/55 transition ${open ? "rotate-180" : ""}`} />
      </button>
      {open ? (
        <div className="pointer-events-auto absolute left-0 top-full z-10 mt-2 max-h-72 w-full overflow-y-auto rounded-xl border border-white/12 bg-[#101216] p-1 opacity-100 shadow-[0_18px_45px_rgba(0,0,0,0.55)]" role="listbox">
          {options.map((option) => {
            const selectedOption = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={selectedOption}
                onClick={() => selectOption(option.value)}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition ${
                  selectedOption
                    ? "bg-emerald-300/[0.12] text-emerald-100"
                    : "text-white/78 hover:bg-white/[0.07] hover:text-white"
                }`}
              >
                <span className="truncate">{option.label}{option.isPartialStartMonth ? " - Partial" : ""}</span>
                {selectedOption ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-200" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function buildDemoReviewDetail(data, month) {
  const demo = getDemoData();
  const financials = demo?.financials || {};
  const sourceLedger = buildDemoSourceLedger({}, month);
  const demoReconciliationTotals = sourceLedger.reconciliation_totals || {};
  const demoPlaidTotal = sourceLedger.totals.transaction_count || demoReconciliationTotals.plaid_count || 0;
  const demoNeedsGl = sourceLedger.totals.needs_review_count || 0;
  const demoReconciled = demoReconciliationTotals.exceptions_count ? 0 : demoReconciliationTotals.posted_matched_count || 0;
  const demoPostedQbo = sourceLedger.totals.posted_count || demoReconciliationTotals.posted_matched_count || 0;
  const demoFailedPosting = demoReconciliationTotals.posting_failed_count || sourceLedger.totals.qbo_sync_counts?.failed || 0;
  const sections = [
    demoSection("forecasting", "Forecasting", "reviewed", {
      label: "Forecast vs actual",
      value: "+8.2% variance",
      detail: "Actual profit is ahead of forecast for the demo month.",
      tone: "good",
      metrics: [
        metricData("Forecast Profit", formatCurrency(financials?.forecastNext30d?.net || 17300), "neutral"),
        metricData("Actual Profit", formatCurrency(financials?.mtdProfit || 15700), "neutral"),
        metricData("Variance", "+$1.3k", "good"),
        metricData("Variance %", "+8.2%", "good"),
      ],
      warnings: [],
    }),
    demoSection("tax_liability", "Tax Liability", "reviewed", {
      label: "Tax snapshot",
      value: "Snapshot complete",
      detail: "Estimated YTD tax and taxable profit are available.",
      tone: "good",
      metrics: [
        metricData("YTD Tax", "$18,600", "neutral"),
        metricData("Profit YTD", "$312,000", "neutral"),
        metricData("Month Match", "Yes", "good"),
        metricData("Top Deductions", 4, "neutral"),
      ],
      warnings: [],
    }),
    demoSection("job_costing", "Job Costing", "reviewed", {
      label: "Job costing",
      value: "13 assigned",
      detail: "Demo job transactions are assigned to active job buckets.",
      tone: "good",
      metrics: [
        metricData("Assignments", 13, "good"),
        metricData("Jobs Touched", 4, "neutral"),
        metricData("Unassigned", 0, "good"),
        metricData("Posted", 13, "neutral"),
      ],
      warnings: [],
    }),
    demoSection("reconciliations", "Reconciliations", "reviewed", {
      label: "Reconciliation KPIs",
      value: `${demoReconciled}/${demoPlaidTotal} fully reconciled`,
      detail: `${demoPostedQbo} posted; ${demoNeedsGl} still need a GL category.`,
      tone: demoNeedsGl ? "warning" : "good",
      metrics: [
        metricData("Fully Reconciled", demoReconciled, demoReconciled === demoPlaidTotal && demoPlaidTotal > 0 ? "good" : "warning"),
        metricData("Plaid Total", demoPlaidTotal, "neutral"),
        metricData("Categorized", Math.max(0, demoPlaidTotal - demoNeedsGl), demoNeedsGl ? "warning" : "good"),
        metricData("Needs GL", demoNeedsGl, demoNeedsGl ? "warning" : "good"),
        metricData("Posted", demoPostedQbo, "good"),
        metricData("Failed Posting", demoFailedPosting, demoFailedPosting ? "danger" : "good"),
      ],
      warnings: demoNeedsGl ? [`${demoNeedsGl} demo transactions still need GL categorization.`] : [],
    }),
  ];

  return {
    ...data,
    demo_mode: true,
    sections,
    readiness: {
      score: 100,
      reviewed_required: 4,
      total_required: 4,
      warning_count: 0,
      blocked_count: 0,
      label: "Ready",
    },
    run: {
      ...(data?.run || {}),
      status: data?.stamp ? "finalized" : "ready_to_finalize",
      computed_readiness_score: 100,
    },
    pnl_report: {
      id: "demo-pnl-report",
      storage_path: "demo/pnl.pdf",
      monthly_review_published_at: new Date().toISOString(),
    },
    finalization_guard: sourceLedger.finalization_guard,
  };
}

function demoSection(key, label, status, summary) {
  return {
    id: `demo-${key}`,
    run_id: "demo-run",
    section_key: key,
    status,
    reviewed_at: new Date().toISOString(),
    notes: "",
    definition: { key, label },
    summary: {
      ...summary,
      deep_link: "",
      raw: {},
      exception_count: summary.warnings?.length || 0,
      generated_at: new Date().toISOString(),
    },
    source_review: {
      exception_count: summary.warnings?.length || 0,
      sync_state: summary.warnings?.length ? "attention" : "synced",
      last_refreshed_at: new Date().toISOString(),
      pass_fail: summary.warnings?.length ? "fail" : "pass",
    },
    changed_since_snapshot: false,
  };
}

function metricData(label, value, tone = "neutral") {
  return { label, value, tone };
}

function buildDemoSourceLedger(existing = {}, month) {
  const demo = getDemoData();
  const selectedMonth = String(month || "").slice(0, 7);
  const chartAccounts = [
    ["coa-income-sales", "Income - Sales", "income"],
    ["coa-income-services", "Income - Services", "income"],
    ["coa-income-reimburse", "Income - Reimbursements", "income"],
    ["coa-supplies", "Supplies", "expense"],
    ["coa-fuel", "Fuel", "expense"],
    ["coa-tools", "Tools & Equipment", "expense"],
    ["coa-advertising", "Advertising", "expense"],
    ["coa-meals", "Meals & Entertainment", "expense"],
    ["coa-prof-services", "Professional Services", "expense"],
    ["coa-software", "Software", "expense"],
    ["coa-travel", "Travel", "expense"],
    ["coa-rent", "Rent", "expense"],
    ["coa-other", "Other Expenses", "expense"],
    ["coa-equity-draws", "Owner Draws", "equity"],
    ["coa-equity-retained", "Retained Earnings", "equity"],
  ].map(([id, name, type]) => ({ id, name, type, active: true }));

  const demoTransactions = (demo?.bookkeeping?.transactions || [])
    .filter((txn) => txn?.id)
    .map((txn, index) => {
      const mappedAccount = resolveDemoAccount(txn, chartAccounts);
      const syncStatus = buildDemoQboSyncStatus(txn);
      const date = dateInReviewMonth(txn.date, selectedMonth, index);
      const reconciliationStatus = deriveTraceReconciliationStatus({ lifecycle: syncStatus });
      const cat = {
        status: txn.status || (txn.qbo_txn_id ? "posted" : "needs_review"),
        qbo_txn_id: txn.qbo_txn_id || null,
        qbo_txn_type: txn.qbo_txn_type || (Number(txn.amount || 0) > 0 ? "Deposit" : "Expense"),
        post_after: syncStatus.key === "queued" ? `${date}T18:00:00.000Z` : null,
        post_error: syncStatus.key === "failed" ? "Demo QBO mapping failure." : null,
        last_post_attempt_at: syncStatus.key === "failed" ? `${date}T18:05:00.000Z` : null,
        meta: {},
      };
      const pipelineStatus = derivePipelineStatus({
        bank: { pending: txn.pending === true },
        cat,
      });
      return {
        id: txn.id,
        plaid_transaction_id: txn.plaid_transaction_id || `plaid-${txn.id}`,
        plaid_account_id: txn.plaid_account_id || txn.accountId || txn.account_id || "",
        bank_account: txn.currentAccount || demoBankAccountName(txn.accountId),
        date,
        description: txn.description || txn.vendor || "Demo transaction",
        payee: txn.vendor || "",
        amount: Number(txn.amount || 0),
        status: cat.status,
        posted: syncStatus.key === "posted",
        qbo_txn_id: txn.qbo_txn_id || null,
        qbo_txn_type: cat.qbo_txn_type,
        posted_at: txn.posted_at || (syncStatus.key === "posted" ? `${date}T15:30:00.000Z` : null),
        post_after: cat.post_after,
        confidence: txn.confidence || "demo",
        reason: txn.reason || "Demo monthly review source data.",
        post_error: cat.post_error,
        last_post_attempt_at: cat.last_post_attempt_at,
        qbo_sync_status: syncStatus,
        qbo_lifecycle_status: syncStatus,
        reconciliation_status: reconciliationStatus,
        pipeline_status: pipelineStatus,
        pipeline_status_key: pipelineStatus.key,
        pipeline_status_label: pipelineStatus.label,
        final_qbo_account_id: mappedAccount?.id || null,
        final_qbo_account_name: mappedAccount?.name || "",
        effective_account_id: mappedAccount?.id || null,
        effective_account_name: mappedAccount?.name || "Uncategorized",
        materiality_flags: buildDemoMaterialityFlags(txn),
      };
    });

  const transactions = demoTransactions;

  const groupsByAccount = new Map();
  transactions.forEach((txn) => {
    const key = txn.effective_account_id || txn.effective_account_name || "uncategorized";
    if (!groupsByAccount.has(key)) {
      const account = chartAccounts.find((item) => item.id === txn.effective_account_id);
      groupsByAccount.set(key, {
        account_id: txn.effective_account_id,
        account_name: txn.effective_account_name || "Uncategorized",
        account_type: account?.type || inferDemoAccountType(txn.effective_account_name),
        pnl_order: accountSortRank(account?.type, txn.effective_account_name),
        transaction_count: 0,
        total_amount: 0,
        previous_month_amount: 0,
        materiality_flags: [],
        transactions: [],
      });
    }
    const group = groupsByAccount.get(key);
    group.transaction_count += 1;
    group.total_amount += Number(txn.amount || 0);
    group.transactions.push(txn);
  });

  const account_groups = Array.from(groupsByAccount.values())
    .map((group) => ({ ...group, total_amount: roundCurrency(group.total_amount) }))
    .sort((a, b) => a.pnl_order - b.pnl_order || String(a.account_name).localeCompare(String(b.account_name)));

  const totals = account_groups.reduce((acc, group) => {
    acc.transaction_count += group.transaction_count;
    acc.total_amount = roundCurrency(acc.total_amount + Number(group.total_amount || 0));
    group.transactions.forEach((txn) => {
      if (txn.materiality_flags?.length) acc.materiality_count += 1;
      if (!txn.effective_account_id) acc.uncategorized_count += 1;
      if (String(txn.status || "").toLowerCase() === "needs_review") acc.needs_review_count += 1;
      if (txn.post_error) acc.post_error_count += 1;
      const syncKey = txn.qbo_lifecycle_status?.key || txn.qbo_sync_status?.key || "needs_review";
      if (syncKey === "posted") acc.posted_count += 1;
      if (acc.qbo_sync_counts[syncKey] !== undefined) acc.qbo_sync_counts[syncKey] += 1;
      else acc.qbo_sync_counts.needs_review += 1;
    });
    return acc;
  }, {
    transaction_count: 0,
    total_amount: 0,
    needs_review_count: 0,
    post_error_count: 0,
    posted_count: 0,
    uncategorized_count: 0,
    materiality_count: 0,
    qbo_sync_counts: { posted: 0, queued: 0, failed: 0, handled_not_posted: 0, needs_review: 0 },
  });

  const reconciliation_trace = transactions
    .slice()
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
    .map((txn) => ({
      id: `recon-${txn.id}`,
      transaction_id: txn.id,
      plaid_transaction_id: txn.plaid_transaction_id,
      plaid_date: txn.date,
      payee: txn.payee,
      description: txn.description,
      amount: txn.amount,
      bank_account: txn.bank_account,
      bizzi_gl_account: txn.effective_account_name,
      qbo_txn_id: txn.qbo_txn_id,
      qbo_lifecycle_status: txn.qbo_lifecycle_status || txn.qbo_sync_status,
      qbo_sync_status: txn.qbo_sync_status,
      reconciliation_status: txn.reconciliation_status,
      pipeline_status: txn.pipeline_status,
      pipeline_status_key: txn.pipeline_status_key,
      pipeline_status_label: txn.pipeline_status_label,
    }));

  const reconciliation_totals = finalizePipelineTotals(summarizePipelineStatuses(reconciliation_trace));

  const finalizationGuard = buildDemoFinalizationGuard(transactions);

  return {
    ...existing,
    ok: true,
    demo_mode: true,
    totals,
    warnings: [],
    chart_accounts: chartAccounts,
    account_groups,
    reconciliation_trace,
    reconciliation_totals,
    pnl_preview: buildDemoPnlPreview(account_groups),
    finalization_guard: finalizationGuard,
  };
}

function resolveDemoAccount(txn = {}, chartAccounts = []) {
  const id = txn.final_qbo_account_id || txn.glAccountId;
  if (id) return chartAccounts.find((account) => account.id === id) || { id, name: txn.final_qbo_account_name || txn.glAccountName || txn.suggestedCategory, type: inferDemoAccountType(txn.final_qbo_account_name || txn.glAccountName || txn.suggestedCategory) };
  const category = String(txn.suggestedCategory || "").toLowerCase();
  if (/fuel/.test(category)) return chartAccounts.find((account) => account.id === "qbo-exp-fuel");
  if (/material/.test(category)) return chartAccounts.find((account) => account.id === "qbo-cogs-materials");
  if (/tool|equipment/.test(category)) return chartAccounts.find((account) => account.id === "qbo-exp-tools");
  if (/income|sales|construction/.test(category)) return chartAccounts.find((account) => account.id === "qbo-income-construction");
  if (/labor|payroll/.test(category)) return chartAccounts.find((account) => account.id === "qbo-cogs-labor");
  if (/supply|supplies/.test(category)) return chartAccounts.find((account) => account.id === "qbo-cogs-supplies");
  if (/subcontract/.test(category)) return chartAccounts.find((account) => account.id === "qbo-cogs-subcontractors");
  return null;
}

function buildDemoQboSyncStatus(txn = {}) {
  const status = String(txn.status || "").toLowerCase();
  const normalized = {
    ...txn,
    status,
    qbo_txn_type: txn.qbo_txn_type || (Number(txn.amount || 0) > 0 ? "Deposit" : "Expense"),
    post_after: ["approved", "handled"].includes(status) && !txn.qbo_txn_id && !txn.post_error
      ? txn.post_after || "2026-08-24T18:00:00.000Z"
      : txn.post_after,
  };
  return deriveQboPostingLifecycle(normalized);
}

function buildDemoMaterialityFlags(txn = {}) {
  const flags = [];
  const amount = Math.abs(Number(txn.amount || 0));
  if (amount >= 3000) flags.push({ key: "large", label: "Large", tone: "warning", detail: "Large demo transaction." });
  if (txn.flagged) flags.push({ key: "flagged", label: "Review", tone: "warning", detail: "Flagged in Books Review mock data." });
  if (String(txn.status || "").toLowerCase() === "uncategorized") flags.push({ key: "uncategorized", label: "Uncategorized", tone: "danger", detail: "Missing final GL account." });
  return flags;
}

function buildDemoFinalizationGuard(transactions = []) {
  const blockers = [];
  transactions.forEach((txn) => {
    if (!txn.effective_account_id) {
      blockers.push({
        type: "missing_gl_category",
        transaction_id: txn.id,
        label: txn.payee || txn.description || "Transaction",
        message: "Missing a final GL category.",
      });
    }
    if (["failed", "queued", "handled_not_posted"].includes(txn.qbo_lifecycle_status?.key || txn.qbo_sync_status?.key)) {
      const qboKey = txn.qbo_lifecycle_status?.key || txn.qbo_sync_status?.key;
      blockers.push({
        type: qboKey === "handled_not_posted" ? "qbo_not_posted" : `qbo_${qboKey}`,
        transaction_id: txn.id,
        label: txn.payee || txn.description || "Transaction",
        message: txn.qbo_lifecycle_status?.detail || txn.qbo_sync_status?.detail || "QBO sync is not complete.",
      });
    }
  });
  return {
    can_finalize: blockers.length === 0,
    blocker_count: blockers.length,
    blockers,
    counts: {
      missing_gl_category: blockers.filter((blocker) => blocker.type === "missing_gl_category").length,
      qbo_failed: blockers.filter((blocker) => blocker.type === "qbo_failed").length,
      qbo_queued: blockers.filter((blocker) => blocker.type === "qbo_queued").length,
      qbo_not_posted: blockers.filter((blocker) => blocker.type === "qbo_not_posted").length,
    },
  };
}

function dateInReviewMonth(value, selectedMonth, index = 0) {
  const month = /^\d{4}-\d{2}$/.test(String(selectedMonth || "")) ? selectedMonth : currentMonthValue();
  const [, yearPart, monthPart] = month.match(/^(\d{4})-(\d{2})$/) || [];
  const year = Number(yearPart);
  const monthIndex = Number(monthPart) - 1;
  const originalDay = Number(String(value || "").slice(8, 10));
  const fallbackDay = Math.max(1, 28 - (index % 24));
  const lastDay = new Date(year, monthIndex + 1, 0).getDate();
  const day = Math.min(lastDay, Math.max(1, originalDay || fallbackDay));
  return `${month}-${String(day).padStart(2, "0")}`;
}

function demoBankAccountName(accountId) {
  if (accountId === "acct-cc-1234") return "Credit Card 1234";
  if (accountId === "acct-ch-5678") return "Checking 5678";
  if (accountId === "acct-sv-9012") return "Savings 9012";
  return "Bank account";
}

function buildDemoPnlPreview(groups = []) {
  const buckets = { revenue: 0, cogs: 0, gross_profit: 0, expenses: 0, other_income: 0, other_expense: 0, net_profit: 0 };
  const lines = groups.map((group) => {
    const rank = accountSortRank(group.account_type, group.account_name);
    const amount = Number(group.total_amount || 0);
    if (rank === 10) buckets.revenue += amount;
    else if (rank === 20) buckets.cogs += amount;
    else if (rank === 30) buckets.expenses += amount;
    return { account_id: group.account_id, account_name: group.account_name, account_type: group.account_type, amount, transaction_count: group.transaction_count };
  });
  buckets.gross_profit = roundCurrency(buckets.revenue + buckets.cogs);
  buckets.net_profit = roundCurrency(
    buckets.gross_profit - Math.abs(buckets.expenses) + buckets.other_income - Math.abs(buckets.other_expense)
  );
  return { buckets, lines };
}

function inferDemoAccountType(name = "") {
  const normalized = String(name).toLowerCase();
  if (/income|revenue|sales/.test(normalized)) return "Income";
  if (/materials|labor|subcontract|job/.test(normalized)) return "Cost of Goods Sold";
  return "Expense";
}

function roundCurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(number * 100) / 100;
}

function currentMonthValue() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function initialMonthValue() {
  if (typeof window === "undefined") return currentMonthValue();
  try {
    const value = new URL(window.location.href).searchParams.get("review_month");
    if (/^\d{4}-\d{2}$/.test(String(value || ""))) return value;
  } catch {
    // Ignore malformed browser URLs and fall back to the current month.
  }
  return currentMonthValue();
}

function initialBusinessIdValue() {
  if (typeof window === "undefined") return "";
  try {
    return new URL(window.location.href).searchParams.get("business_id") || "";
  } catch {
    return "";
  }
}

function updateReviewUrl({ businessId, month }) {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (businessId) url.searchParams.set("business_id", businessId);
    else url.searchParams.delete("business_id");
    if (month) url.searchParams.set("review_month", month);
    window.history.replaceState({}, "", url);
  } catch {
    // URL persistence is a convenience; it should never block the review workflow.
  }
}

function isAllowedAdminViewReturnOrigin(origin) {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return (
      url.origin === window.location.origin ||
      url.hostname === "app.bizzios.com" ||
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1"
    );
  } catch {
    return false;
  }
}

function normalizeMonthlyReviewReturnUrl(returnUrl) {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(returnUrl || window.location.href, window.location.href);
    const current = new URL(window.location.href);
    const sameOrigin = url.origin === current.origin;
    const adminHost = url.hostname === "admin.bizzios.com" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (!sameOrigin && !adminHost) return null;
    url.searchParams.delete("token");
    url.searchParams.delete("handoff");
    url.searchParams.delete("admin_view_session");
    return url.toString();
  } catch {
    return window.location.href;
  }
}

function buildMonthlyReviewReturnUrl({ businessId, month }) {
  if (typeof window === "undefined") return "/monthly-review";
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete("token");
    if (businessId) url.searchParams.set("business_id", businessId);
    if (month) url.searchParams.set("review_month", month);
    return url.toString();
  } catch {
    const params = new URLSearchParams();
    if (businessId) params.set("business_id", businessId);
    if (month) params.set("review_month", month);
    const suffix = params.toString();
    return `/monthly-review${suffix ? `?${suffix}` : ""}`;
  }
}

function buildDisplayBusiness(business) {
  if (!business) return business;
  if (!shouldUseDemoData(business)) return business;
  const reviewedSections = Number(business.reviewed_sections || 0);
  const totalSections = Number(business.total_sections || 6);
  const isFinalized = business.review_status === "finalized" || Boolean(business.finalized_at);
  return {
    ...business,
    demo_mode: true,
    review_status: isFinalized ? "finalized" : "ready_to_finalize",
    readiness_score: 100,
    reviewed_sections: Math.max(reviewedSections, totalSections || 6),
    total_sections: totalSections || 6,
    blocked_sections: 0,
    last_review_updated_at: business.last_review_updated_at || business.finalized_at || business.updated_at || business.created_at || null,
  };
}

function formatShortDate(value) {
  return formatShortCalendarDate(value);
}

function formatEventType(value) {
  return String(value || "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function titleCase(value) {
  return formatEventType(value);
}

const POSTING_REVIEW_FILTERS = [
  { key: "all", label: "All", bucket: null },
  { key: "merchant_review", label: "Merchant review", bucket: "merchant_approval_needed" },
  { key: "ready_to_post", label: "Ready to post", bucket: "ready_to_release" },
  { key: "scheduled", label: "Scheduled", bucket: "scheduled_future" },
  { key: "posting", label: "Posting", bucket: "active_posting" },
  { key: "retry_scheduled", label: "Retry scheduled", bucket: "retry_scheduled" },
  { key: "needs_attention", label: "Needs attention", bucket: "needs_operator_attention" },
  { key: "income_matches", label: "Income matches", bucket: "protected_income_match" },
  { key: "payment_matches", label: "Payment matches", bucket: "protected_credit_card_payment" },
  { key: "transfer_matches", label: "Transfer matches", bucket: "protected_transfer" },
  { key: "checks", label: "Checks", bucket: "protected_check" },
  { key: "protected", label: "Protected", bucket: "protected_other" },
  { key: "failed", label: "Failed", bucket: "failed" },
  { key: "missing_mapping", label: "Missing mapping", bucket: "missing_mapping" },
];

const MERCHANT_POSTING_FILTERS = new Set(["all", "merchant_review", "ready_to_post"]);
const BROAD_MERCHANT_NAMES = new Set(["amazon", "apple", "paypal", "target", "walmart"]);
const EXACT_MEMORY_SPECIFICITIES = new Set([
  "exact_provider_merchant_id",
  "exact_merchant_entity_id",
  "exact_normalized_merchant",
  "exact_descriptor_fingerprint",
  "memo_fingerprint",
  "exact_memo_fingerprint",
]);

function isMerchantPostingFilter(filterKey) {
  return MERCHANT_POSTING_FILTERS.has(filterKey || "all");
}

function shouldDefaultMerchantMemoryOn(group = {}) {
  const specificity = group.identity?.specificity || group.evidence?.match_specificity || "";
  const merchant = String(group.display_merchant || group.normalized_identity || "").trim().toLowerCase();
  if (!EXACT_MEMORY_SPECIFICITIES.has(specificity)) return false;
  if (BROAD_MERCHANT_NAMES.has(merchant) && !["exact_provider_merchant_id", "exact_merchant_entity_id", "exact_descriptor_fingerprint", "exact_memo_fingerprint"].includes(specificity)) {
    return false;
  }
  return !shouldWarnVariableMerchantGroup(group);
}

function shouldWarnVariableMerchantGroup(group = {}) {
  const txns = Array.isArray(group.transactions) ? group.transactions : [];
  if (txns.length <= 1) {
    const merchant = String(group.display_merchant || group.normalized_identity || "").trim().toLowerCase();
    return BROAD_MERCHANT_NAMES.has(merchant) && !["exact_provider_merchant_id", "exact_merchant_entity_id", "exact_descriptor_fingerprint", "exact_memo_fingerprint"].includes(group.identity?.specificity || group.evidence?.match_specificity || "");
  }
  const descriptions = new Set(txns.map((txn) => normalizeCompactText(txn.description || txn.memo)).filter(Boolean));
  const amounts = new Set(txns.map((txn) => Math.round(Number(txn.amount || 0) * 100)));
  const buckets = new Set(txns.map((txn) => txn.bucket).filter(Boolean));
  const merchant = String(group.display_merchant || group.normalized_identity || "").trim().toLowerCase();
  return descriptions.size > 1 || amounts.size > Math.min(3, txns.length) || buckets.size > 1 || BROAD_MERCHANT_NAMES.has(merchant);
}

function normalizeCompactText(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function formatPostingReviewSourceAccounts(accounts = []) {
  const names = (Array.isArray(accounts) ? accounts : [])
    .map((acct) => acct.name || acct.id)
    .filter(Boolean);
  return names.length ? names.join(", ") : "Mapped source account";
}

function buildPostingReviewApproval(group = {}, options = {}) {
  const excludedIds = options.excludedIds instanceof Set ? options.excludedIds : new Set();
  const transactions = Array.isArray(group.transactions) ? group.transactions : [];
  const included = transactions.filter((txn) => !excludedIds.has(txn.transaction_id));
  return {
    qboAccountId: options.qboAccountId || group.proposed_qbo_account_id || "",
    rememberForFuture: options.rememberForFuture === true,
    transactionIds: included.map((txn) => txn.transaction_id),
    exclusionIds: Array.from(excludedIds),
    includedCount: included.length,
    includedTotal: included.reduce((sum, txn) => sum + Number(txn.amount || 0), 0),
    leftInReview: Math.max(0, transactions.length - included.length),
  };
}

function buildPostingReviewPrimaryLabel(filterKey = "all", includedCount = 0) {
  if (includedCount <= 0) return filterKey === "ready_to_post" ? "Schedule posting" : "Approve & post";
  if (filterKey === "ready_to_post") return includedCount === 1 ? "Schedule posting" : `Schedule ${includedCount}`;
  return includedCount === 1 ? "Approve & post" : `Approve & post ${includedCount}`;
}

function contextualPostingReviewCopy(filterKey) {
  if (filterKey === "failed") return "Failed rows can be retried from the relevant transaction after the safe error is reviewed.";
  if (filterKey === "missing_mapping") return "Rows missing account mappings need their Plaid-to-QBO account mapping fixed before posting.";
  if (filterKey === "income_matches") return "Income matches stay in their protected matching workflow.";
  if (filterKey === "payment_matches") return "Credit-card payments stay in the payment matching workflow.";
  if (filterKey === "transfer_matches") return "Transfers stay in transfer review.";
  if (filterKey === "checks") return "Checks stay in check review.";
  if (filterKey === "protected") return "Protected workflows require their specific review path before posting.";
  if (filterKey === "scheduled") return "Scheduled rows are already waiting for the normal posting worker.";
  if (filterKey === "retry_scheduled") return "Retry scheduled rows are waiting for their next bounded worker attempt.";
  if (filterKey === "needs_attention") return "Rows needing attention have a blocker that must be resolved before posting.";
  if (filterKey === "posting") return "Rows in posting are already being handled by the normal worker.";
  return "No grouped transaction cards are available for this filter.";
}

function formatShortTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function formatDateTime(value) {
  if (!value) return "not recorded";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "not recorded";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function formatCurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "$0";
  return number.toLocaleString(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  });
}

function formatMonth(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})/);
  if (!match) return "Selected month";
  return new Date(Number(match[1]), Number(match[2]) - 1, 1).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

function formatMonthShort(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})/);
  if (!match) return "Month";
  return new Date(Number(match[1]), Number(match[2]) - 1, 1).toLocaleDateString(undefined, {
    month: "long",
  });
}

function formatDate(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "the first imported transaction";
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

function accountSortRank(type = "", name = "") {
  const normalizedType = String(type || "").toLowerCase();
  const normalizedName = String(name || "").toLowerCase();
  if (normalizedType.includes("income") || normalizedName.includes("revenue") || normalizedName.includes("sales")) return 10;
  if (normalizedType.includes("cost of goods") || normalizedType.includes("cogs") || normalizedName.includes("cogs")) return 20;
  if (normalizedType.includes("expense")) return 30;
  if (normalizedType.includes("other income")) return 40;
  if (normalizedType.includes("other expense")) return 50;
  if (normalizedType.includes("asset")) return 70;
  if (normalizedType.includes("liability")) return 80;
  if (normalizedType.includes("equity")) return 90;
  return 100;
}

function getAccountGroupKey(group = {}) {
  if (group.account_id) return `account:${group.account_id}`;
  const name = String(group.account_name || "Uncategorized").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const type = String(group.account_type || "account").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  return `account-name:${name || "uncategorized"}:${type || "account"}`;
}

function getQboPnlAccountKey(account = {}) {
  if (account.qbo_account_id) return `qbo-account:${account.qbo_account_id}`;
  if (account.id) return `snapshot-account:${account.id}`;
  const name = String(account.account_path || account.account_name || "unresolved").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  return `qbo-account-name:${name || "unresolved"}`;
}

function getQboPnlEndpointAccountId(account = {}) {
  return account.qbo_account_id || account.id || "";
}

function getQboPnlTransactionKey(transaction = {}) {
  if (transaction.id) return `snapshot-transaction:${transaction.id}`;
  if (transaction.qbo_txn_id && transaction.qbo_txn_type) return `qbo-transaction:${transaction.qbo_txn_type}:${transaction.qbo_txn_id}`;
  return `qbo-detail:${transaction.qbo_account_id || "unresolved"}:${transaction.txn_date || "no-date"}:${transaction.amount || 0}:${transaction.row_order ?? ""}`;
}

function patchQboPnlSnapshotForReclass(snapshot, { transaction = {}, nextTransaction = {}, targetAccount = {}, amount = 0 } = {}) {
  if (!snapshot?.id || !Array.isArray(snapshot.accounts)) return snapshot;
  const oldAccountId = String(transaction.qbo_account_id || "");
  const targetAccountId = String(targetAccount.id || "");
  if (!oldAccountId || !targetAccountId || oldAccountId === targetAccountId) return snapshot;
  let sawOld = false;
  let sawTarget = false;
  const accounts = snapshot.accounts.map((account) => {
    const accountId = String(account.qbo_account_id || account.id || "");
    if (accountId === oldAccountId) {
      sawOld = true;
      return patchQboPnlAccountTotals(account, -amount, -1);
    }
    if (accountId === targetAccountId) {
      sawTarget = true;
      return patchQboPnlAccountTotals(account, amount, 1);
    }
    return account;
  });
  if (!sawOld) return snapshot;
  if (!sawTarget) {
    accounts.push(buildTemporaryQboPnlAccount(targetAccount, nextTransaction, amount));
  }
  return {
    ...patchQboPnlSummaryTotals(snapshot, transaction, targetAccount, amount),
    accounts: accounts
      .filter((account) => Number(account.total_amount || 0) !== 0 || Number(account.metadata?.transaction_count || 0) > 0)
      .sort((a, b) => Number(a.display_order || 0) - Number(b.display_order || 0) || Number(a.row_order || 0) - Number(b.row_order || 0) || String(a.account_name || "").localeCompare(String(b.account_name || ""))),
  };
}

function buildExpectedPnlReclassState(snapshot, transaction = {}, targetAccount = {}) {
  const amount = Number(transaction.amount || 0);
  const oldAccountId = String(transaction.qbo_account_id || "");
  const targetAccountId = String(targetAccount.id || "");
  if (!snapshot?.id || !oldAccountId || !targetAccountId || oldAccountId === targetAccountId || !Number.isFinite(amount)) return null;
  const oldAccount = findQboPnlSnapshotAccount(snapshot, oldAccountId);
  const targetSnapshotAccount = findQboPnlSnapshotAccount(snapshot, targetAccountId);
  return {
    old_account_id: oldAccountId,
    target_account_id: targetAccountId,
    old_total_after: oldAccount ? roundCurrency(Number(oldAccount.total_amount || 0) - amount) : null,
    target_total_after: roundCurrency(Number(targetSnapshotAccount?.total_amount || 0) + amount),
  };
}

function qboPnlSnapshotReflectsReclass(snapshot, expected = null) {
  if (!expected || !snapshot?.id) return true;
  const oldAccount = findQboPnlSnapshotAccount(snapshot, expected.old_account_id);
  const targetAccount = findQboPnlSnapshotAccount(snapshot, expected.target_account_id);
  const oldMatches = expected.old_total_after === null || amountsEqual(Number(oldAccount?.total_amount || 0), expected.old_total_after);
  const targetMatches = Boolean(targetAccount) && amountsEqual(Number(targetAccount.total_amount || 0), expected.target_total_after);
  return oldMatches && targetMatches;
}

function findQboPnlSnapshotAccount(snapshot = {}, qboAccountId = "") {
  return (Array.isArray(snapshot.accounts) ? snapshot.accounts : []).find((account) => String(account.qbo_account_id || account.id || "") === String(qboAccountId || "")) || null;
}

function patchQboPnlAccountTotals(account = {}, amountDelta = 0, countDelta = 0) {
  const currentCount = Number(account.metadata?.transaction_count || 0);
  return {
    ...account,
    total_amount: roundCurrency(Number(account.total_amount || 0) + amountDelta),
    metadata: {
      ...(account.metadata || {}),
      transaction_count: Math.max(0, currentCount + countDelta),
      presentation_pending_qbo_refresh: true,
    },
  };
}

function buildTemporaryQboPnlAccount(targetAccount = {}, transaction = {}, amount = 0) {
  const rawType = targetAccount.type || targetAccount.accountType || targetAccount.account_type || transaction.qbo_account_type || "P&L Account";
  return {
    id: `presentation-qbo-account-${targetAccount.id}`,
    qbo_account_id: String(targetAccount.id || ""),
    account_name: targetAccount.name || targetAccount.fullyQualifiedName || targetAccount.FullyQualifiedName || "Reclassified account",
    account_path: targetAccount.fullyQualifiedName || targetAccount.FullyQualifiedName || targetAccount.name || "Reclassified account",
    account_type: rawType,
    account_subtype: targetAccount.subType || targetAccount.subtype || targetAccount.account_subtype || "",
    total_amount: roundCurrency(amount),
    display_order: accountSortRank(rawType, targetAccount.name),
    row_order: 9999,
    metadata: {
      transaction_count: 1,
      presentation_pending_qbo_refresh: true,
    },
  };
}

function patchQboPnlSummaryTotals(snapshot = {}, transaction = {}, targetAccount = {}, amount = 0) {
  const fromBucket = qboPnlSummaryBucket(transaction.qbo_account_type || transaction.account_type || transaction.qbo_account_name);
  const toBucket = qboPnlSummaryBucket(targetAccount.type || targetAccount.accountType || targetAccount.account_type || targetAccount.name);
  if (!fromBucket || !toBucket || fromBucket === toBucket) {
    return { ...snapshot, metadata: { ...(snapshot.metadata || {}), presentation_pending_qbo_refresh: true } };
  }
  const next = { ...snapshot };
  next[fromBucket] = roundCurrency(Number(next[fromBucket] || 0) - amount);
  next[toBucket] = roundCurrency(Number(next[toBucket] || 0) + amount);
  next.net_profit = roundCurrency(Number(next.revenue || 0) - Number(next.cogs || 0) - Number(next.expenses || 0));
  next.metadata = { ...(snapshot.metadata || {}), presentation_pending_qbo_refresh: true };
  return next;
}

function qboPnlSummaryBucket(type = "") {
  const normalized = normalizeAccountTypeKey(type);
  if (normalized === "income" || normalized === "revenue" || normalized === "otherincome") return "revenue";
  if (normalized === "costofgoodssold" || normalized === "cogs") return "cogs";
  if (normalized === "expense" || normalized === "otherexpense") return "expenses";
  return "";
}

function patchQboPnlDetailCachesForReclass(current = {}, { snapshotId, transaction = {}, nextTransaction = {}, oldAccountId = "", targetAccount = {}, amount = 0 } = {}) {
  const oldKey = getQboPnlAccountKey({ qbo_account_id: oldAccountId });
  const targetAccountForKey = { qbo_account_id: targetAccount.id, id: targetAccount.id };
  const targetKey = getQboPnlAccountKey(targetAccountForKey);
  const rowKey = getQboPnlTransactionKey(transaction);
  const next = { ...current };
  const oldDetail = next[oldKey];
  if (oldDetail) {
    const rows = (Array.isArray(oldDetail.rows) ? oldDetail.rows : []).filter((row) => getQboPnlTransactionKey(row) !== rowKey);
    next[oldKey] = {
      ...oldDetail,
      rows,
      totalCount: Math.max(0, Number(oldDetail.totalCount || 0) - 1),
      loaded: oldDetail.loaded,
      snapshotId: oldDetail.snapshotId || snapshotId,
      syncing: true,
    };
  }
  const targetDetail = next[targetKey] || {
    rows: [],
    totalCount: 0,
    page: 1,
    pageSize: QBO_PNL_DETAIL_PAGE_SIZE,
    loading: false,
    error: "",
    loaded: true,
    snapshotId,
  };
  const existingRows = Array.isArray(targetDetail.rows) ? targetDetail.rows : [];
  const movedRow = {
    ...nextTransaction,
    qbo_account_id: String(targetAccount.id || ""),
    qbo_account_name: targetAccount.name || targetAccount.fullyQualifiedName || targetAccount.FullyQualifiedName || nextTransaction.qbo_account_name,
    amount: Number.isFinite(amount) ? amount : nextTransaction.amount,
  };
  next[targetKey] = {
    ...targetDetail,
    rows: [movedRow, ...existingRows.filter((row) => getQboPnlTransactionKey(row) !== rowKey)],
    totalCount: Number(targetDetail.totalCount || existingRows.length || 0) + 1,
    loaded: true,
    loading: false,
    error: "",
    snapshotId: targetDetail.snapshotId || snapshotId,
    syncing: true,
  };
  return next;
}

function amountsEqual(left, right) {
  return Math.abs(roundCurrency(left) - roundCurrency(right)) <= 0.01;
}

function normalizeAccountForBooksDropdown(account = {}) {
  const rawType = account.type || account.accountType || account.account_type || "";
  return {
    ...account,
    id: account.id,
    name: account.name,
    qboAccountType: rawType,
    type: normalizeBooksDropdownType(rawType),
  };
}

function filterPnlReclassTargetAccounts(accounts = [], qboTxnType = "", currentAccountId = "") {
  const txnType = normalizeQboTxnTypeForUi(qboTxnType);
  return (accounts || []).filter((account) => {
    if (currentAccountId && String(account.id || "") === String(currentAccountId)) return true;
    const typeKey = normalizeAccountTypeKey(account.qboAccountType || account.accountType || account.account_type || account.type);
    if (txnType === "Purchase" || txnType === "CreditCardCharge") {
      return EXPENSE_SIDE_RECLASS_ACCOUNT_TYPES.has(typeKey);
    }
    if (txnType === "Deposit") {
      return DEPOSIT_RECLASS_ACCOUNT_TYPES.has(typeKey);
    }
    return false;
  });
}

function allowedAccountTypesForPnlReclass(qboTxnType = "") {
  const txnType = normalizeQboTxnTypeForUi(qboTxnType);
  if (txnType === "Purchase" || txnType === "CreditCardCharge") return ["Expense", "Cost of Goods Sold"];
  if (txnType === "Deposit") return ["Income", "Other Income"];
  return ["Income", "Other Income", "Expense", "Cost of Goods Sold"];
}

function normalizeQboTxnTypeForUi(value = "") {
  const normalized = String(value || "").replace(/[\s_-]+/g, "").toLowerCase();
  if (normalized === "purchase") return "Purchase";
  if (normalized === "deposit") return "Deposit";
  if (normalized === "creditcardcharge" || normalized === "creditcardexpense") return "CreditCardCharge";
  return value ? String(value) : "";
}

function normalizeAccountTypeKey(value = "") {
  return String(value || "").replace(/[\s_-]+/g, "").toLowerCase();
}

function friendlyReclassificationError(error) {
  const code = error?.body?.error || error?.body?.message || error?.message || "";
  if (code === "target_account_not_valid_for_purchase_reclassification") {
    return "Choose an expense or cost-of-goods-sold account for this purchase.";
  }
  if (code === "target_account_not_valid_for_credit_card_charge_reclassification") {
    return "Choose an expense or cost-of-goods-sold account for this credit card charge.";
  }
  if (code === "target_account_not_valid_for_deposit_reclassification") {
    return "Choose an income account for this deposit.";
  }
  return error?.body?.message || error?.message || "Could not update transaction GL account.";
}

function formatFinancialAccountType(account = {}) {
  const type = String(account.type || "").replace(/[_-]+/g, " ").trim();
  const subtype = String(account.subtype || "").replace(/[_-]+/g, " ").trim();
  const normalized = `${type} ${subtype}`.toLowerCase();
  if (normalized.includes("credit card")) return "Credit card";
  if (normalized.includes("checking")) return "Checking";
  if (normalized.includes("savings")) return "Savings";
  if (subtype) return titleCase(subtype);
  if (type) return titleCase(type);
  return "Financial account";
}

function latestConnectedAccountSync(accounts = []) {
  let latest = null;
  for (const account of accounts) {
    const value = account?.last_sync_at || null;
    if (!value) continue;
    const ts = Date.parse(value);
    if (Number.isNaN(ts)) continue;
    if (!latest || ts > latest.ts) latest = { value, ts };
  }
  return latest?.value || null;
}

function formatCoaStatus(status = "") {
  const normalized = String(status || "").toLowerCase();
  if (normalized === "existing_exact") return "Existing";
  if (normalized === "existing_approved_equivalent") return "Mapped Equivalent";
  if (normalized === "created_by_bizzi") return "Created by Bizzi";
  if (normalized === "needs_review") return "Needs Review";
  if (normalized === "rejected") return "Rejected";
  if (normalized === "disabled") return "Disabled";
  return "Needs Review";
}

function formatTaxonomyLabel(value = "") {
  return String(value || "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeBooksDropdownType(type = "") {
  const normalized = String(type || "").toLowerCase();
  if (normalized.includes("income") || normalized.includes("revenue")) return "income";
  if (normalized.includes("expense") || normalized.includes("cost of goods") || normalized.includes("cogs")) return "expense";
  if (normalized.includes("equity")) return "equity";
  return "other";
}

import { useFinancialConnectionAccess } from '../../context/FinancialConnectionAccess.jsx';
import { moduleSessionIdentity } from '../../services/modules/moduleSessionCache.js';
// File: /src/pages/Accounting/AccountingDashboard.jsx
import React, { lazy, Suspense, useMemo, useEffect, useState, useRef, useCallback } from 'react';
import { useBusiness } from '../../context/BusinessContext';
import { useAdminView } from '../../context/AdminViewContext.jsx';
import useModuleTheme from '../../hooks/useModuleTheme';
import { useNavigate } from 'react-router-dom';
import AgendaWidget from '../Calendar/AgendaWidget.jsx';

import Tooltip from '../../components/common/Tooltip.jsx';
import '../../components/Accounting/OperatingForecast.css';
import '../../components/Accounting/FinancialHealth.css';

import FinancialKPICards from '../../components/Accounting/FinancialKPICards';
import MonthlyBriefCard from '../../components/Accounting/MonthlyBriefCard';
import useIntegrationManager from '../../hooks/useIntegrationManager.js';
import { safeFetch } from '../../utils/safeFetch.js';
import { RefreshCcw, ChevronDown } from 'lucide-react';
import useFinancialPeriod from '../../hooks/useFinancialPeriod.js';
import ReconciliationStatusWidget from '../../components/Accounting/ReconciliationStatusWidget.jsx';

const RevenueChart = lazy(() => import('../../components/Accounting/RevenueChart'));
const NetProfitChart = lazy(() => import('../../components/Accounting/NetProfitChart'));
const ExpenseBreakdownChart = lazy(() => import('../../components/Accounting/ExpenseBreakdownChart'));

// ✅ publish right-rail extras to the layout
import { useRightExtras } from '../../insights/RightExtrasContext';
import LiveModePlaceholder from '../../components/common/LiveModePlaceholder.jsx';
import { shouldUseDemoData } from '../../services/demo/demoClient.js';

/* ------------------ Skeleton ------------------ */
const CardSkeleton = ({ h = "h-56", lines = 3 }) => (
  <div
    className={`forecast-chart-surface ${h} p-4 health-skeleton`} role="status" aria-label="Loading financial section"
  >
    <div className="space-y-3">
      <div className="h-3 w-24 bg-white/15 rounded-full" />
      <div className="h-5 w-40 bg-white/18 rounded-md" />
      {Array.from({ length: lines }).map((_, idx) => (
        <div
          key={idx}
          className="h-3 w-full bg-white/10 rounded-full"
          style={{ opacity: 0.7 - idx * 0.12 }}
        />
      ))}
    </div>
  </div>
);

/* ------------------ Helpers ------------------ */
const RowGap = ({ children }) => <div className="health-workspace-content">{children}</div>;
const padMonth = (m) => String(m).padStart(2, '0');
const DEFAULT_HEALTH_HISTORY_YEARS = 3;

function buildCalendarMonthOptions({
  availableMonths = [],
  selectedYear,
  selectedMonth,
  now = new Date(),
  historyYears = DEFAULT_HEALTH_HISTORY_YEARS,
} = {}) {
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;
  const availableByValue = new Map(availableMonths.map((entry) => [entry.value, entry]));
  const startYear = currentYear - Math.max(0, Number(historyYears || DEFAULT_HEALTH_HISTORY_YEARS) - 1);
  const options = [];

  for (let year = currentYear; year >= startYear; year -= 1) {
    const lastMonth = year === currentYear ? currentMonth : 12;
    for (let month = lastMonth; month >= 1; month -= 1) {
      const value = `${year}-${padMonth(month)}`;
      const imported = availableByValue.get(value) || null;
      const isCurrent = year === currentYear && month === currentMonth;
      const baseLabel = new Date(year, month - 1, 1).toLocaleString(undefined, { month: 'short', year: 'numeric' });
      options.push({
        value,
        label: isCurrent ? `${baseLabel} · Month to date` : baseLabel,
        statusLabel: imported ? "Imported" : "Import required",
        selectable: true,
        hasActivity: imported?.hasActivity === true,
        imported: Boolean(imported),
        lastRefreshedAt: imported?.lastRefreshedAt || null,
      });
    }
  }

  const selectedValue = selectedYear && selectedMonth ? `${selectedYear}-${padMonth(selectedMonth)}` : null;
  if (selectedValue && !options.some((option) => option.value === selectedValue)) {
    const imported = availableByValue.get(selectedValue) || null;
    const label = new Date(Number(selectedYear), Number(selectedMonth) - 1, 1).toLocaleString(undefined, { month: 'short', year: 'numeric' });
    options.push({
      value: selectedValue,
      label,
      statusLabel: imported ? "Imported" : "Outside supported range",
      selectable: Boolean(imported),
      hasActivity: imported?.hasActivity === true,
      imported: Boolean(imported),
      lastRefreshedAt: imported?.lastRefreshedAt || null,
    });
  }

  return options;
}

/** ⛑️ Temporary client mock (remove when API returns hero) */
const TEMP_DEBUG_MOCK_HERO = {
  id: 'debug-fin-hero',
  title: 'Revenue up 15% vs last month',
  summary: '',
  metric: '$48,200',
  severity: 'good',
  dismissible: true,
};

function AccountingDashboard() {
  const { currentBusiness, loading } = useBusiness();
  const adminView = useAdminView();
  const { readOnly: connectionReadOnly, savedHistory } = useFinancialConnectionAccess();
  const businessId =
    currentBusiness?.id ||
    (typeof localStorage !== "undefined" ? localStorage.getItem("currentBusinessId") : "") ||
    (typeof localStorage !== "undefined" ? localStorage.getItem("business_id") : "") ||
    "";
  const theme = useModuleTheme('accounting');
  const navigate = useNavigate();
  const { setRightExtras } = useRightExtras();
  const { year, month, setYearMonth } = useFinancialPeriod(businessId);

  const [refreshing, setRefreshing] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [financialRefreshVersion, setFinancialRefreshVersion] = useState(0);
  const [dataLoadError, setDataLoadError] = useState("");
  const [availableMonths, setAvailableMonths] = useState([]);
  const [monthAvailabilityError, setMonthAvailabilityError] = useState("");
  const [kpiLoading, setKpiLoading] = useState(true);
  const [emptyMonth, setEmptyMonth] = useState(false);
  const [fallbackTag, setFallbackTag] = useState(false);
  const refreshInFlightRef = useRef(false);
  const [hasMetrics, setHasMetrics] = useState(false);
  const [snapshotAvailability, setSnapshotAvailability] = useState(null);
  const snapshotScope = `${businessId}:${year}:${month}:${financialRefreshVersion}`;
  const [backfillStatus, setBackfillStatus] = useState(null);
  const [backfillWarning, setBackfillWarning] = useState("");
  const [windowCoverage, setWindowCoverage] = useState(null);
  const [windowCoverageError, setWindowCoverageError] = useState("");
  const [historyImportLoading, setHistoryImportLoading] = useState(false);
  const [lastRefreshed, setLastRefreshed] = useState(null);
  const [periodOpen, setPeriodOpen] = useState(false);
  const periodMenuRef = useRef(null);
  const formatElapsed = useCallback((ts) => {
    if (!ts) return "";
    const diff = Date.now() - ts;
    if (diff < 60_000) return "just now";
    const mins = Math.floor(diff / 60_000);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }, []);

  const bgColor   = theme?.bgClass   || 'bg-app';
  const textColor = theme?.textClass || 'text-primary';

  const userId = useMemo(
    () => (adminView.active ? "admin_view" : (localStorage.getItem('user_id') || '')),
    [adminView.active]
  );
  const usingDemo = useMemo(() => shouldUseDemoData(currentBusiness), [currentBusiness]);
  const integrationManager = useIntegrationManager({ businessId });
  const qbState = integrationManager?.getStatus?.('quickbooks') || {};
  const qbStatus = qbState?.status || (adminView.active ? 'loading' : 'disconnected');
  const qbStatusLoading = adminView.active && ['loading', 'connecting'].includes(qbStatus);
  // History setup follows today's month, independently of the month being viewed.
  const historyNow = new Date();
  const historyYear = historyNow.getFullYear();
  const historyMonth = historyNow.getMonth() + 1;
  const historyPeriodLabel = historyNow.toLocaleString(undefined, { month: 'short', year: 'numeric' });
  const periodValue = `${year || new Date().getFullYear()}-${padMonth(month || new Date().getMonth() + 1)}`;
  const periodLabel = useCallback(
    () => {
      if (!year || !month) return "";
      return new Date(year, month - 1, 1).toLocaleString(undefined, { month: 'short', year: 'numeric' });
    },
    [year, month]
  );
  const showingLatestAvailable = useMemo(() => {
    if (!availableMonths.length || !periodValue) return fallbackTag;
    const now = new Date();
    const currentValue = `${now.getFullYear()}-${padMonth(now.getMonth() + 1)}`;
    const currentHasData = availableMonths.some((entry) => entry.value === currentValue && entry.hasActivity);
    return !currentHasData && periodValue === availableMonths[0]?.value && periodValue !== currentValue;
  }, [availableMonths, fallbackTag, periodValue]);
  const prevMonth = useCallback(() => {
    if (!year || !month) return;
    const d = new Date(year, month - 2, 1);
    setYearMonth(d.getFullYear(), d.getMonth() + 1);
  }, [year, month, setYearMonth]);

  const selectedMonthMeta = useMemo(
    () => availableMonths.find((entry) => entry.value === periodValue) || null,
    [availableMonths, periodValue]
  );
  const formatCoverageMonth = useCallback((monthKey) => {
    const [y, m] = String(monthKey || "").split("-");
    if (!y || !m) return monthKey;
    return new Date(Number(y), Number(m) - 1, 1).toLocaleString(undefined, { month: "short", year: "numeric" });
  }, []);
  const monthOptions = useMemo(() => {
    return buildCalendarMonthOptions({
      availableMonths,
      selectedYear: year,
      selectedMonth: month,
    });
  }, [availableMonths, year, month]);

  useEffect(() => {
    if (!selectedMonthMeta?.lastRefreshedAt) return;
    const parsed = Date.parse(selectedMonthMeta.lastRefreshedAt);
    if (Number.isFinite(parsed)) setLastRefreshed(parsed);
  }, [selectedMonthMeta?.lastRefreshedAt]);

  useEffect(() => {
    if (!periodOpen) return undefined;
    const closeOnOutside = (event) => {
      if (periodMenuRef.current && !periodMenuRef.current.contains(event.target)) {
        setPeriodOpen(false);
      }
    };
    const closeOnEscape = (event) => {
      if (event.key === "Escape") setPeriodOpen(false);
    };
    document.addEventListener("mousedown", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [periodOpen]);

  useEffect(() => {
    let alive = true;
    async function loadAvailableMonths() {
      if (!businessId) return;
      try {
        const res = await safeFetch(`/api/accounting/health/available-months?business_id=${encodeURIComponent(businessId)}`, {
          cache: "no-store",
        });
        if (!alive) return;
        const months = (res?.months || []).map((row) => {
          const [y, m] = String(row.month || "").split("-");
          const value = `${y}-${m}`;
          return {
            value,
            label: new Date(Number(y), Number(m) - 1, 1).toLocaleString(undefined, { month: "short", year: "numeric" }),
            hasActivity: row.has_activity === true,
            lastRefreshedAt: row.last_refreshed_at || null,
          };
        }).filter((row) => /^\d{4}-\d{2}$/.test(row.value));
        setAvailableMonths(months);
        setMonthAvailabilityError("");


      } catch (e) {
        if (!alive) return;
        setMonthAvailabilityError(e?.message || "Unable to load available financial months.");
      }
    }
    loadAvailableMonths();
    return () => { alive = false; };
  }, [businessId, periodValue, setYearMonth, financialRefreshVersion]);

  // 🧠 Publish AgendaWidget to the right rail
  useEffect(() => {
    if (!businessId) return;
    setRightExtras(
      <AgendaWidget
        businessId={businessId}
        module="financials"
        onOpenCalendar={() => navigate('/dashboard/calendar')}
      />
    );
    return () => setRightExtras(null);
  }, [businessId, navigate, setRightExtras]);

  // Lightweight check to see if metrics exist; treat as "connected enough"
  useEffect(() => {
    let alive = true;
    async function checkMetrics() {
      if (!businessId || !year || !month) {
        if (alive) setHasMetrics(false);
        return;
      }
      try {
        const userParam = userId ? `&user_id=${encodeURIComponent(userId)}` : "";
        const resp = await safeFetch(
          `/api/accounting/health/monthly-summary?business_id=${encodeURIComponent(businessId)}${userParam}&year=${encodeURIComponent(year)}&month=${encodeURIComponent(month)}`,
          { method: "GET", cache: "no-store" }
        );
        const m = resp?.metrics || {};
        const has =
          resp?.data_status === "available" ||
          Number(m.totalRevenue ?? m.total_revenue ?? 0) !== 0 ||
          Number(m.totalExpenses ?? m.total_expenses ?? 0) !== 0 ||
          Number(m.netProfit ?? m.net_profit ?? 0) !== 0;
        if (alive) {
          setSnapshotAvailability({ scope: snapshotScope, status: resp?.data_status || "unknown" });
          setHasMetrics(!!has);
          if (has) {
            setEmptyMonth(false);
            setDataLoadError("");
            const refreshedAt = resp?.snapshot?.last_successful_refresh_at || resp?.last_refreshed_at || null;
            const parsed = refreshedAt ? Date.parse(refreshedAt) : NaN;
            if (Number.isFinite(parsed)) setLastRefreshed(parsed);
          } else if (resp?.data_status === "empty") {
            setEmptyMonth(true);
            setDataLoadError("");
          } else if (resp?.data_status === "missing") {
            setEmptyMonth(false);
            setDataLoadError("");
          }
        }
      } catch (error) {
        if (!alive) return;
        setHasMetrics(false);
        setEmptyMonth(false);
        handleDataError(error);
      }
    }
    checkMetrics();
    return () => { alive = false; };
  }, [businessId, userId, year, month, financialRefreshVersion, snapshotScope]);

  // Poll backfill job status when connected (lightweight)
  const previousBackfillStatus = useRef(null);
  useEffect(() => {
    const wasRunning = ["queued", "running"].includes(previousBackfillStatus.current);
    previousBackfillStatus.current = backfillStatus?.status;
    if (wasRunning && backfillStatus?.status && !["queued", "running"].includes(backfillStatus.status)) {
      setFinancialRefreshVersion((version) => version + 1);
    }
  }, [backfillStatus?.status]);

  useEffect(() => {
    let alive = true;
    async function loadBackfill() {
      if (!businessId || adminView.active || qbStatus !== "connected") return;
      try {
        const res = await safeFetch(`/api/qbo/backfill/status?business_id=${encodeURIComponent(businessId)}`);
        if (!alive) return;
        setBackfillStatus(res || null);
        setBackfillWarning("");
      } catch {
        if (!alive) return;
        setBackfillStatus((prev) => prev || null);
        setBackfillWarning("Unable to read backfill status right now.");
      }
    }
    loadBackfill();
    const shouldPoll = ["queued", "running"].includes(backfillStatus?.status);
    const id = shouldPoll ? setInterval(loadBackfill, 5000) : null;
    return () => { alive = false; clearInterval(id); };
  }, [adminView.active, businessId, qbStatus, backfillStatus?.status]);

  useEffect(() => {
    let alive = true;
    async function loadWindowCoverage() {
      if (!businessId || !historyYear || !historyMonth || adminView.active || qbStatus !== "connected") {
        if (alive) {
          setWindowCoverage(null);
          setWindowCoverageError("");
        }
        return;
      }
      try {
        const params = new URLSearchParams({
          business_id: businessId,
          year: String(historyYear),
          month: String(historyMonth),
          window: "12",
        });
        const res = await safeFetch(`/api/accounting/health/window-coverage?${params.toString()}`, {
          cache: "no-store",
        });
        if (!alive) return;
        setWindowCoverage(res || null);
        setWindowCoverageError("");
      } catch {
        if (!alive) return;
        setWindowCoverage((prev) => prev || null);
        setWindowCoverageError("Unable to read QuickBooks history coverage right now.");
      }
    }
    loadWindowCoverage();
    return () => { alive = false; };
  }, [adminView.active, businessId, qbStatus, historyYear, historyMonth, financialRefreshVersion, backfillStatus?.status]);

  if (loading) return null;
  if (!businessId) return <div className="text-rose-400 p-4">Select a business to view financials.</div>;
  if (qbStatusLoading) {
    return (
      <div className={`financial-health ${bgColor} ${textColor} px-3 md:px-4 pt-0 pb-8 space-y-6`}>
        <header><h1 className="text-[20px] font-semibold tracking-[0.2em]">Financial Health</h1><p className="mt-3 text-[13px] text-white/70">Loading persisted QuickBooks status for Admin View.</p></header>
        <CardSkeleton h="h-40" lines={4} />
      </div>
    );
  }
  const qbConnected = qbStatus === 'connected';
  const selectedBackfillMatches = Boolean(
    Number(backfillStatus?.anchor?.year) === historyYear &&
    Number(backfillStatus?.anchor?.month) === historyMonth
  );
  const backfillRunning = qbConnected && selectedBackfillMatches && ["queued", "running"].includes(backfillStatus?.status);
  const selectedWindowComplete = windowCoverage?.complete === true;
  const selectedWindowMissingMonths = Array.isArray(windowCoverage?.missing_months) ? windowCoverage.missing_months : [];
  const selectedWindowCoverageCount = Number(windowCoverage?.covered_count ?? windowCoverage?.snapshot_coverage_count ?? 0);
  const selectedWindowTotal = Number(windowCoverage?.months_total || 12);
  const showHistoryImportCta =
    qbConnected &&
    !usingDemo &&
    !adminView.active &&
    windowCoverage &&
    selectedWindowComplete === false;
  const needsSync = qbConnected && !usingDemo && !adminView.active && !backfillRunning && !hasMetrics;
  const canView = usingDemo || savedHistory || qbConnected;
  if (!canView) {
    return <LiveModePlaceholder title="Connect QuickBooks to view Financial Hub insights" />;
  }

  // A pending request is not evidence that this month has no snapshot.
  const showSyncCta = needsSync && !showHistoryImportCta && !kpiLoading &&
    snapshotAvailability?.scope === snapshotScope && snapshotAvailability.status === "missing";

  const runHealthRefresh = async ({ source = "toolbar" } = {}) => {
    if (refreshInFlightRef.current) return;
    if (!businessId || !year || !month) {
      setSyncError("Choose a business and month before refreshing QuickBooks.");
      return;
    }
    if (connectionReadOnly || adminView.active) {
      const message = "Live refresh is unavailable in read-only Admin View.";
      setBackfillWarning(message);
      setSyncError(message);
      return;
    }

    refreshInFlightRef.current = true;
    setRefreshing(true);
    setSyncError("");
    setDataLoadError("");
    if (import.meta.env.MODE !== "production") {
      console.info("[AccountingDashboard] Health refresh requested", {
        source,
        businessId,
        year,
        month,
      });
    }

    const params = new URLSearchParams({
      business_id: businessId,
      year: String(year),
      month: String(month),
    });

    try {
      const response = await safeFetch(`/api/accounting/health/refresh?${params.toString()}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: { business_id: businessId, year, month },
      });
      if (import.meta.env.MODE !== "production") {
        console.info("[AccountingDashboard] Health refresh completed", {
          source,
          status: response?.data_status,
        });
      }
      const m = response?.metrics || {};
      const has =
        response?.data_status === "available" ||
        Number(m.totalRevenue ?? m.total_revenue ?? 0) !== 0 ||
        Number(m.totalExpenses ?? m.total_expenses ?? 0) !== 0 ||
        Number(m.netProfit ?? m.net_profit ?? 0) !== 0;
      setHasMetrics(!!has);
      setEmptyMonth(response?.data_status === "empty" && !has);
      const refreshedAt = response?.snapshot?.last_successful_refresh_at || response?.last_refreshed_at || null;
      const parsed = refreshedAt ? Date.parse(refreshedAt) : NaN;
      if (Number.isFinite(parsed)) setLastRefreshed(parsed);
      window.dispatchEvent(new CustomEvent("bizzy:toast", {
        detail: {
          severity: "success",
          title: "QuickBooks data refreshed.",
          timeout: 4000,
        },
      }));
      setFinancialRefreshVersion((version) => version + 1);
    } catch (e) {
      if (import.meta.env.MODE !== "production") {
        console.warn("[AccountingDashboard] Health refresh failed", e?.message || e);
      }
      setEmptyMonth(false);
      handleDataError(e);
      setSyncError("QuickBooks refresh failed. Please try again.");
    } finally {
      refreshInFlightRef.current = false;
      setRefreshing(false);
    }
  };

  const startSelectedWindowImport = async () => {
    if (historyImportLoading) return;
    if (!businessId || !year || !month) {
      setBackfillWarning("Choose a business and month before importing QuickBooks history.");
      return;
    }
    if (connectionReadOnly || adminView.active) {
      setBackfillWarning("Historical import is unavailable in read-only Admin View.");
      return;
    }
    setHistoryImportLoading(true);
    setBackfillWarning("");
    try {
      const res = await safeFetch("/api/qbo/backfill/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: {
          business_id: businessId,
          months: 12,
          anchor_year: historyYear,
          anchor_month: historyMonth,
          source: "health_current_window_import",
          force: false,
        },
      });
      setBackfillStatus(res || { status: "queued", months_done: 0, months_total: 12 });
      window.dispatchEvent(new CustomEvent("bizzy:toast", {
        detail: {
          severity: "success",
          title: `Importing missing QuickBooks history for the 12-month window ending ${historyPeriodLabel}.`,
          timeout: 4000,
        },
      }));
      setFinancialRefreshVersion((version) => version + 1);
    } catch (error) {
      setBackfillWarning("Unable to start historical import. Please try again.");
      if (import.meta.env.MODE !== "production") {
        console.warn("[AccountingDashboard] selected-window import failed", error?.message || error);
      }
    } finally {
      setHistoryImportLoading(false);
    }
  };

  const handleEmptyData = (status = "empty") => {
    if (hasMetrics) {
      setEmptyMonth(false);
      return;
    }
    setDataLoadError("");
    setEmptyMonth(status === "empty");
  };

  const handleLiveData = () => {
    setEmptyMonth(false);
    setFallbackTag(false);
    setDataLoadError("");
  };

  function handleDataError(error) {
    setEmptyMonth(false);
    const status = Number(error?.status || 0);
    if (status === 401) {
      setDataLoadError("Your session needs attention. Please sign in again.");
      return;
    }
    if (String(error?.message || "").toLowerCase().includes("quickbooks")) {
      setDataLoadError("QuickBooks connection needs attention.");
      return;
    }
    setDataLoadError("Unable to load financial data.");
  }

  const handleViewPrevMonth = () => {
    setFallbackTag(true);
    setEmptyMonth(false);
    prevMonth();
  };

  // Heights tuned so charts are fully visible
  const H_REVENUE = 350;
  const H_EXPENSE = 440;
  const H_PROFIT  = 440;

  return (
    /**
     * ⚠️ Keep this root NON-scrolling. No h-screen/min-h-full/overflow here.
     */
    <div className={`financial-health w-full pt-0 pb-36 ${bgColor} ${textColor}`}>
      <div className="bizzy-page-width bizzy-page-width--workspace">
        {/* Header */}
        <header className="mb-2"><h1 className="text-[20px] sm:text-[22px] font-semibold tracking-[0.2em] text-white">Financial Health</h1><p className="mt-3 text-[13px] text-white/70">Understand your recent revenue, spending, and profitability.</p></header>
        <section className="operating-forecast health-snapshot" aria-label="Monthly snapshot">
          <header className="forecast-header">
            <div className="forecast-heading"><p className="forecast-eyebrow">Monthly snapshot</p><h2>{year && month ? new Date(year, month - 1, 1).toLocaleString(undefined, { month: 'long', year: 'numeric' }) : 'Selected month'} overview</h2></div>
            <div className="health-header-actions">
              <div className="flex items-center gap-2 text-xs text-white/70">
                <div
                  ref={periodMenuRef}
                  className="relative inline-flex"
                >
                  <button
                    type="button"
                    onClick={() => setPeriodOpen((open) => !open)}
                    aria-label="Selected financial month"
                    aria-haspopup="listbox"
                    aria-expanded={periodOpen}
                    onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setPeriodOpen(true); requestAnimationFrame(() => periodMenuRef.current?.querySelector('[role="option"]:not(:disabled)')?.focus()); } }}
                    className="health-month-button"
                    style={{ minWidth: '110px', lineHeight: 1.05 }}
                  >
                    {monthOptions.find((o) => o.value === periodValue)?.label || periodValue}<ChevronDown size={14} aria-hidden="true"/>
                  </button>
                  {periodOpen && (
                    <div
                      role="listbox"
                      aria-label="Financial month"
                      onKeyDown={event => {
                        if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
                        event.preventDefault();
                        const options = [...event.currentTarget.querySelectorAll('[role="option"]:not(:disabled)')];
                        const index = options.indexOf(document.activeElement);
                        const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
                        options[next]?.focus();
                      }}
                      className="absolute left-0 mt-1 w-56 max-h-72 overflow-y-auto rounded-md border border-white/14 bg-[#0b0c10] shadow-[0_18px_42px_rgba(0,0,0,0.55)] z-30 scrollbar-thin scrollbar-thumb-white/10 scrollbar-track-transparent"
                      style={{ top: '100%' }}
                    >
                      {monthOptions.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="option"
                          tabIndex={opt.value === periodValue ? 0 : -1}
                          aria-selected={opt.value === periodValue}
                          disabled={!opt.selectable}
                          onClick={() => {
                            if (!opt.selectable) return;
                            const [y, m] = opt.value.split("-");
                            setYearMonth(Number(y), Number(m));
                            setFallbackTag(false);
                            setEmptyMonth(false);
                            setDataLoadError("");
                            setPeriodOpen(false);
                          }}
                          className={`w-full text-left px-3 py-2 text-xs transition disabled:cursor-not-allowed disabled:opacity-45 ${
                            opt.value === periodValue
                              ? "bg-white/10 text-white"
                              : "text-white/85 hover:bg-white/12"
                          }`}
                        >
                          <span className="block">{opt.label}</span>
                          <span className={`block text-[10px] ${opt.imported ? "text-emerald-300/80" : "text-white/45"}`}>
                            {opt.statusLabel}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {showingLatestAvailable ? (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-white/10 text-white/80">
                    Showing latest available month
                  </span>
                ) : null}
                {monthAvailabilityError ? (
                  <span className="text-[11px] text-amber-200">Months unavailable</span>
                ) : null}
              </div>
              <Tooltip content={adminView.active ? 'Live refresh is unavailable in read-only Admin View.' : 'Refresh live data'} align="end">
                <button type="button" onClick={() => runHealthRefresh({ source: "toolbar" })} disabled={refreshing || connectionReadOnly || adminView.active} className="forecast-icon-button" aria-label={adminView.active ? "Live refresh unavailable in Admin View" : "Refresh live data"} aria-busy={refreshing}>
                  <RefreshCcw size={16} className={refreshing ? 'forecast-spinning' : ''}/>
                </button>
              </Tooltip>
              <span className="health-freshness" role="status">{refreshing ? 'Refreshing…' : lastRefreshed ? `Last refreshed ${formatElapsed(lastRefreshed)}` : 'No refresh yet'}</span>
            </div>
          </header>
          <div className="forecast-metadata-line health-source"><span className="forecast-badge forecast-badge-green">{usingDemo ? 'Demo data' : qbConnected ? 'Cash-basis QuickBooks' : 'QuickBooks not connected'}</span>{lastRefreshed && <Tooltip content={new Date(lastRefreshed).toLocaleString()}><time tabIndex={0} dateTime={new Date(lastRefreshed).toISOString()}>Updated {new Date(lastRefreshed).toLocaleDateString()}</time></Tooltip>}</div>

        {/* Main content */}
        <RowGap>
        {emptyMonth && snapshotAvailability?.scope === snapshotScope && snapshotAvailability.status === "empty" ? (
          <div className="rounded-2xl border border-[rgba(255,255,255,0.14)] bg-[rgba(0,0,0,0.35)] px-4 py-3 flex flex-col gap-2">
            <div className="text-sm text-white/80">
              No financial activity for {periodLabel()}.
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleViewPrevMonth}
                className="inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm text-white/90 transition"
                style={{ borderColor: "rgba(255,255,255,0.18)", background: "rgba(0,0,0,0.45)" }}
              >
                View previous month
              </button>
              <span className="text-xs text-white/60">
                Selected: {periodLabel()}
              </span>
            </div>
          </div>
        ) : null}

        {dataLoadError ? (
          <div className="rounded-2xl border border-rose-500/35 bg-[rgba(255,90,120,0.08)] px-4 py-3 flex items-center justify-between gap-3">
            <div className="text-sm text-rose-100">{dataLoadError}</div>
            <button
              type="button"
              onClick={() => runHealthRefresh({ source: "retry" })}
              disabled={connectionReadOnly || refreshing}
              className="inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm text-white/90 transition disabled:opacity-60"
              style={{ borderColor: "rgba(255,255,255,0.18)", background: "rgba(0,0,0,0.45)" }}
            >
              {refreshing ? "Refreshing…" : "Retry"}
            </button>
          </div>
        ) : null}

        {backfillWarning ? (
          <div className="rounded-2xl border border-amber-500/40 bg-[rgba(255,209,143,0.08)] px-4 py-3 text-amber-100 text-sm">
            {backfillWarning}
          </div>
        ) : null}

        {windowCoverageError && !windowCoverage ? (
          <div className="rounded-2xl border border-amber-500/40 bg-[rgba(255,209,143,0.08)] px-4 py-3 text-amber-100 text-sm">
            {windowCoverageError}
          </div>
        ) : null}

        {backfillRunning ? (
          <div className="rounded-2xl border border-[rgba(255,255,255,0.14)] bg-[rgba(0,0,0,0.35)] px-4 py-3 flex flex-col gap-2">
            <div className="text-sm text-white/90">
              Importing QuickBooks history... ({backfillStatus?.snapshot_coverage_count ?? backfillStatus?.months_done ?? 0}/{backfillStatus?.months_total || 12} months available){backfillStatus?.current_month ? ` • ${backfillStatus.current_month}` : ""}
            </div>
            <div className="text-xs text-white/60">
              This runs in the background. You can keep browsing.
            </div>
          </div>
        ) : null}

        {showHistoryImportCta ? (
          <div className="rounded-2xl border border-[rgba(255,255,255,0.12)] bg-[rgba(0,0,0,0.28)] px-4 py-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="text-sm text-white/88">Import missing QuickBooks history through {historyPeriodLabel}?</div>
              <div className="text-xs text-white/55">
                {selectedWindowCoverageCount} of {selectedWindowTotal} months imported
                {selectedWindowMissingMonths.length
                  ? ` • Missing ${selectedWindowMissingMonths.map(formatCoverageMonth).join(", ")}`
                  : ""}
              </div>
            </div>
            <button
              type="button"
              onClick={startSelectedWindowImport}
              disabled={connectionReadOnly || historyImportLoading || backfillRunning}
              className="inline-flex items-center justify-center rounded-full border px-3 py-1.5 text-sm text-white/90 transition disabled:opacity-60"
              style={{ borderColor: "rgba(255,255,255,0.18)", background: "rgba(0,0,0,0.45)" }}
            >
              {historyImportLoading ? "Starting…" : "Import missing history"}
            </button>
          </div>
        ) : null}

        {showSyncCta ? (
          <div className="rounded-2xl border border-[rgba(255,255,255,0.14)] bg-[rgba(0,0,0,0.35)] px-4 py-3 flex flex-col gap-2">
            <div className="text-sm text-white/90">No QuickBooks snapshot has been imported for {periodLabel()}.</div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => runHealthRefresh({ source: "empty_state" })}
                disabled={refreshing || connectionReadOnly || adminView.active}
                className="inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm text-white/90 transition disabled:opacity-60"
                style={{ borderColor: "rgba(255,255,255,0.18)", background: "rgba(0,0,0,0.45)" }}
              >
                {refreshing ? "Importing…" : "Import from QuickBooks"}
              </button>
              {syncError ? <span className="text-xs text-rose-300">{syncError}</span> : null}
            </div>
          </div>
        ) : null}

        {/* KPI cards row */}

          <div>
            <FinancialKPICards
              userId={userId}
              businessId={businessId}
              year={year}
              month={month}
              onLiveData={handleLiveData}
              onEmptyData={handleEmptyData}
              onError={handleDataError}
              onLoadingChange={setKpiLoading}
              refreshVersion={financialRefreshVersion}
            />
          </div>


        {/* Charts — Revenue full-width row */}

          <Suspense fallback={<CardSkeleton h={`h-[${H_REVENUE}px]`} />}>
            <div className="health-revenue-slot" style={{ minHeight: H_REVENUE }}>
              <RevenueChart
                userId={userId}
                businessId={businessId}
                year={year}
                month={month}
                height={H_REVENUE}
                refreshVersion={financialRefreshVersion}
              />
            </div>
          </Suspense>


        {/* Expense + Profit side-by-side */}
        <div className="health-secondary-charts">

            <Suspense fallback={<CardSkeleton h={`h-[${H_EXPENSE}px]`} />}>
              <div className="health-secondary-slot" style={{ minHeight: H_EXPENSE }}>
                <ExpenseBreakdownChart
                  userId={userId}
                  businessId={businessId}
                  year={year}
                  month={month}
                  height={H_EXPENSE}
                  className="rounded-xl"
                  refreshVersion={financialRefreshVersion}
                />
              </div>
            </Suspense>



            <Suspense fallback={<CardSkeleton h={`h-[${H_PROFIT}px]`} />}>
              <div className="health-secondary-slot" style={{ minHeight: H_PROFIT }}>
                <NetProfitChart
                  userId={userId}
                  businessId={businessId}
                  year={year}
                  month={month}
                  height={H_PROFIT}
                  compact
                  className="rounded-xl"
                  refreshVersion={financialRefreshVersion}
                />
              </div>
            </Suspense>

        </div>

        {/* Insights below the charts */}

          <div className="rounded-[inherit] overflow-hidden">
            <MonthlyBriefCard key={`${businessId}:${year}:${month}`} presentation="health" year={year} month={month} />
          </div>

      </RowGap>
        </section>
      </div>
    </div>
  );
}

function HealthLoadingSkeleton() {
  return <div className="financial-health w-full pt-0 pb-36" role="status" aria-label="Loading financial health" aria-busy="true">
    <div className="bizzy-page-width bizzy-page-width--workspace">
      <header className="mb-2"><h1 className="text-[20px] sm:text-[22px] font-semibold tracking-[0.2em] text-white">Financial Health</h1><p className="mt-3 text-[13px] text-white/70">Understand your recent revenue, spending, and profitability.</p></header>
      <section className="operating-forecast health-snapshot" aria-hidden="true">
        <header className="forecast-header">
          <div className="forecast-heading"><p className="forecast-eyebrow">Monthly snapshot</p><div className="health-skeleton health-loading-title" /></div>
          <div className="health-skeleton health-loading-control" />
        </header>
        <div className="health-skeleton health-loading-source" />
        <div className="forecast-kpis health-kpis">
          {['Revenue', 'Expenses', 'Net profit'].map(label => <section className="forecast-kpi" key={label}>
            <div className="forecast-kpi-label">{label}</div>
            <div className="health-skeleton health-kpi-skeleton" />
            <div className="health-skeleton health-loading-source" />
          </section>)}
        </div>
        <div className="forecast-chart-surface health-chart-panel"><div className="health-skeleton health-chart-skeleton" /></div>
        <div className="health-secondary-charts">
          {[0, 1].map(index => <div key={index} className="forecast-chart-surface health-chart-panel"><div className="health-skeleton health-chart-skeleton" /></div>)}
        </div>
      </section>
    </div>
  </div>;
}

export default function ScopedAccountingDashboard() {
  const { businessId, currentBusiness } = useBusiness();
  const adminView = useAdminView();
  const scope = adminView.active ? adminView.businessId : businessId || currentBusiness?.id || localStorage.getItem('currentBusinessId');
  const period = useFinancialPeriod(scope, { initialize: true });
  if (period.initializing) return <HealthLoadingSkeleton />;
  return <AccountingDashboard key={`${moduleSessionIdentity()}:${scope}:${adminView.active}`} />;
}

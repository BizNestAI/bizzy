// src/hooks/useFinancialPeriod.js
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePeriod } from "../context/PeriodContext.jsx";
import { safeFetch } from "../utils/safeFetch.js";
import { lastFullMonthParts } from "../utils/monthKey.js";

const STORAGE_PREFIX = "bizzy.financialPeriod";

function storageKey(businessId) {
  return `${STORAGE_PREFIX}.${businessId || "default"}`;
}

function parseMonth(text) {
  if (!text || typeof text !== "string") return null;
  const parts = text.split("-");
  if (parts.length < 2) return null;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  if (!Number.isInteger(year) || year < 1900 || !Number.isInteger(month) || month < 1 || month > 12) return null;
  return { year, month };
}

// Only the page boundary initializes; charts consume the shared period without resetting it.
export function useFinancialPeriod(businessId, { initialize = false } = {}) {
  const { period, setYearMonth } = usePeriod();

  const persist = useCallback(
    (y, m) => {
      try {
        localStorage.setItem(storageKey(businessId), JSON.stringify({ year: y, month: m }));
      } catch {
        /* ignore */
      }
    },
    [businessId]
  );

  const [readyBusiness, setReadyBusiness] = useState(null);
  const lastDefaultRef = useRef(null);
  useEffect(() => {
    if (!initialize || !businessId) return undefined;
    let cancelled = false;
    let requestVersion = 0;
    lastDefaultRef.current = null;
    async function refreshDefault() {
      const version = ++requestVersion;
      const storedText = (() => { try { return localStorage.getItem(storageKey(businessId)); } catch { return null; } })();
      let stored;
      try { stored = JSON.parse(storedText); } catch { /* unavailable */ }
      try {
        const result = await safeFetch(`/api/accounting/health/latest-month?business_id=${encodeURIComponent(businessId)}`, { cache: "no-store" });
        if (cancelled || version !== requestVersion) return;
        const parsed = parseMonth(result?.month) || parseMonth(stored ? `${stored.year}-${stored.month}` : null) || lastFullMonthParts();
        const signature = `${result?.source}:${result?.month}:${result?.approved_at || ""}`;
        if (parsed && signature !== lastDefaultRef.current) {
          lastDefaultRef.current = signature;
          setYearMonth(parsed.year, parsed.month);
          persist(parsed.year, parsed.month);
        }
      } catch {
        if (cancelled || version !== requestVersion) return;
        // Keep an existing selection on refresh failure; initialize safely on first entry.
        if (lastDefaultRef.current === null) {
          const fallback = parseMonth(stored ? `${stored.year}-${stored.month}` : null) || lastFullMonthParts();
          setYearMonth(fallback.year, fallback.month);
        }
      } finally {
        if (!cancelled && version === requestVersion) setReadyBusiness(businessId);
      }
    }
    refreshDefault();
    window.addEventListener("bizzy:financial-review-stamp-updated", refreshDefault);
    window.addEventListener("focus", refreshDefault);
    return () => {
      cancelled = true;
      window.removeEventListener("bizzy:financial-review-stamp-updated", refreshDefault);
      window.removeEventListener("focus", refreshDefault);
    };
  }, [businessId, initialize, setYearMonth, persist]);

  const wrappedSetYearMonth = useCallback(
    (y, m) => {
      setYearMonth(y, m);
      if (businessId) persist(y, m);
    },
    [businessId, persist, setYearMonth]
  );

  const resetToCurrent = useCallback(() => {
    const d = new Date();
    wrappedSetYearMonth(d.getFullYear(), d.getMonth() + 1);
  }, [wrappedSetYearMonth]);

  return useMemo(
    () => ({
      initializing: initialize && Boolean(businessId) && readyBusiness !== businessId,
      year: period?.year,
      month: period?.month,
      setYearMonth: wrappedSetYearMonth,
      resetToCurrentMonth: resetToCurrent,
    }),
    [initialize, businessId, readyBusiness, period?.year, period?.month, wrappedSetYearMonth, resetToCurrent]
  );
}

export default useFinancialPeriod;

// File: /src/context/BusinessContext.jsx
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { supabase } from "../services/supabaseClient.js";
import { ensureDemoBusinessNameStored } from "../services/demo/demoClient.js";
import { useAuth } from "./AuthContext.jsx";
import { useAdminView } from "./AdminViewContext.jsx";
import { loadWorkspaceBusiness } from "../services/workspace/loadWorkspaceBusiness.js";

export const BusinessContext = createContext(null);

export const BusinessProvider = ({ children }) => {
  const { user, loading: authLoading } = useAuth() || {};
  const adminView = useAdminView();
  const [businessId, setBusinessIdState] = useState(null);
  const [currentBusiness, setCurrentBusiness] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshGeneration, setRefreshGeneration] = useState(0);
  const refreshBusinessContext = useCallback(() => {
    setLoading(true);
    setRefreshGeneration((generation) => generation + 1);
  }, []);

  useEffect(() => {
    const recover = () => {
      if (navigator.onLine !== false) {
        if (!adminView.active) {
          const stored = localStorage.getItem('currentBusinessId') || localStorage.getItem('business_id');
          setBusinessIdState(stored || null);
        }
        setRefreshGeneration(value => value + 1);
      }
    };
    const visible = () => { if (document.visibilityState === 'visible') recover(); };
    window.addEventListener('online', recover);
    window.addEventListener('focus', recover);
    window.addEventListener('bizzy:onboarding-flags-updated', recover);
    window.addEventListener('bizzy:business-changed', recover);
    window.addEventListener('bizzy:auth-principal-changed', recover);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('online', recover);
      window.removeEventListener('focus', recover);
      window.removeEventListener('bizzy:onboarding-flags-updated', recover);
      window.removeEventListener('bizzy:business-changed', recover);
      window.removeEventListener('bizzy:auth-principal-changed', recover);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [adminView.active]);

  // Load initial businessId from localStorage (SSR-safe)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (adminView.active) return;
    const url = new URL(window.location.href);
    const urlBusinessId = url.searchParams.get("business_id");
    const stored = urlBusinessId || localStorage.getItem("currentBusinessId") || localStorage.getItem("business_id");
    if (stored) setBusinessIdState(stored);
  }, [adminView.active]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    if (adminView.active) return undefined;
    const syncFromUrl = () => {
      try {
        const url = new URL(window.location.href);
        const urlBusinessId = url.searchParams.get("business_id");
        if (urlBusinessId && urlBusinessId !== businessId) setBusinessId(urlBusinessId);
      } catch {
        // Ignore malformed navigation state and retain the verified context.
      }
    };
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    window.addEventListener("bizzy:sync-url-context", syncFromUrl);
    return () => {
      window.removeEventListener("popstate", syncFromUrl);
      window.removeEventListener("bizzy:sync-url-context", syncFromUrl);
    };
  }, [adminView.active, businessId]);

  // Keep localStorage in sync and allow callers to change business quickly
  const setBusinessId = (id) => {
    if (adminView.active) {
      setBusinessIdState(adminView.businessId || null);
      return;
    }
    setBusinessIdState(id || null);
    if (typeof window !== "undefined") {
      if (id) {
        localStorage.setItem("currentBusinessId", id);
        localStorage.setItem("business_id", id);
      } else {
        localStorage.removeItem("currentBusinessId");
        localStorage.removeItem("business_id");
        localStorage.removeItem("isProfileComplete");
        localStorage.removeItem("bizzy:businessName");
      }
      window.dispatchEvent(new CustomEvent("bizzy:business-changed", { detail: { businessId: id || null } }));
    }
  };

  // Fetch profile whenever businessId changes
  useEffect(() => {
    let alive = true;
    async function loadProfile() {
      if (adminView.loading) return;
      if (adminView.active) {
        const fixedBusiness = adminView.businessId
          ? {
              id: adminView.businessId,
              business_name: adminView.businessName || "Selected business",
              admin_view: true,
              read_only: true,
            }
          : null;
        if (alive) {
          setBusinessIdState(adminView.businessId || null);
          setCurrentBusiness(fixedBusiness);
          setLoading(false);
        }
        return;
      }
      if (authLoading) return;
      if (!user?.id) {
        if (alive) {
          setBusinessIdState(null);
          setCurrentBusiness(null);
          setLoading(false);
        }
        return;
      }
      try {
        setError(null);
        // Background recovery must not unmount a loaded module or its form state.
        if (!businessId || currentBusiness?.id !== businessId) setLoading(true);
        // A new sign-in may have no stored ID, or setup may have just created
        // the profile. Discover the authenticated user's business independently
        // of localStorage, which is only a navigation hint.
        if (!businessId) {
          const discovered = await loadWorkspaceBusiness(supabase, user.id, null);
          if (!alive) return;
          setCurrentBusiness(discovered);
          if (discovered) {
            setBusinessId(discovered.id);
            ensureDemoBusinessNameStored(discovered);
          }
          return;
        }
        const { data, error } = await supabase
          .from("business_profiles")
          .select("*")
          .eq("id", businessId)
          .eq("user_id", user.id)
          .maybeSingle();

        if (!alive) return;
        if (error) {
          throw error;
        } else if (data) {
          setCurrentBusiness(data || null);
          ensureDemoBusinessNameStored(data);
        } else {
          const { data: link, error: linkError } = await supabase
            .from("user_business_link")
            .select("business_id")
            .eq("user_id", user.id)
            .eq("business_id", businessId)
            .limit(1)
            .maybeSingle();

          if (!alive) return;
          if (linkError) throw linkError;
          if (!link) {
            setCurrentBusiness(null);
            setBusinessId(null);
            return;
          }

          const { data: linkedBusiness, error: linkedBusinessError } = await supabase
            .from("business_profiles")
            .select("*")
            .eq("id", businessId)
            .maybeSingle();

          if (!alive) return;
          if (linkedBusinessError) throw linkedBusinessError;
          if (!linkedBusiness) {
            setCurrentBusiness(null);
            setBusinessId(null);
            return;
          }

          setCurrentBusiness(linkedBusiness);
          ensureDemoBusinessNameStored(linkedBusiness);
        }
      } catch (e) {
        if (alive) {
          console.warn("[BusinessContext] unexpected error:", e);
          setError(e);
          // Retain verified data until a successful response replaces it.
        }
      } finally {
        if (alive) setLoading(false);
      }
    }
    loadProfile();
    return () => { alive = false; };
  }, [adminView.loading, adminView.active, adminView.businessId, adminView.businessName, authLoading, businessId, user?.id, refreshGeneration]);

  const verifiedBusiness = currentBusiness?.id === businessId &&
    (adminView.active || (user?.id && (!currentBusiness?.user_id || currentBusiness.user_id === user.id)))
    ? currentBusiness : null;
  const value = useMemo(
    () => ({
      // canonical id + setter
      businessId,
      setBusinessId,
      // legacy fields you already used
      currentBusiness: verifiedBusiness,
      setCurrentBusiness,
      loading: loading || authLoading || Boolean(businessId && !verifiedBusiness && !error),
      error,
      refreshBusinessContext,
      adminView: adminView.active,
      readOnly: adminView.active ? adminView.readOnly : false,
    }),
    [businessId, verifiedBusiness, loading, error, authLoading, refreshBusinessContext, adminView.active, adminView.readOnly]
  );

  return <BusinessContext.Provider value={value}>{children}</BusinessContext.Provider>;
};

/* ---------------- Hooks ---------------- */

// Existing hook (kept for backward compatibility)
export function useBusinessContext() {
  const ctx = useContext(BusinessContext);
  if (!ctx) {
    console.warn("[BusinessContext] provider unavailable");
    return {
      businessId: null,
      setBusinessId: () => {},
      currentBusiness: null,
      setCurrentBusiness: () => {},
      refreshBusinessContext: () => {},
      loading: false,
    };
  }
  return ctx;
}

// Backward-compatible alias you already exported elsewhere
export const useBusiness = useBusinessContext;

// NEW: what other pages expect (e.g., Docs)
export function useCurrentBusiness() {
  // Return a small, purpose-built surface
  const { businessId, setBusinessId, currentBusiness, loading } = useBusinessContext();
  return {
    businessId,
    setBusinessId,
    business: currentBusiness, // friendly alias
    loading,
  };
}

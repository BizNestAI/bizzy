import React, { useEffect, useState } from 'react';
import { useBusiness } from '../../context/BusinessContext';
import { useAdminView } from '../../context/AdminViewContext.jsx';
import useDemoMode from '../../hooks/useDemoMode.js';
import { shouldUseDemoData } from '../../services/demo/demoClient.js';
import { apiUrl, safeFetch } from '../../utils/safeFetch';
import LiveModePlaceholder from './LiveModePlaceholder.jsx';

// Do not mount financial pages (or their data requests) until connections exist.
export default function FinancialConnectionsGate({ children, enabled = true }) {
  const { currentBusiness, businessId: contextId, loading: businessLoading } = useBusiness();
  const adminView = useAdminView();
  useDemoMode();
  const businessId = adminView.active ? adminView.businessId : contextId || currentBusiness?.id;
  // A previous business or stored demo name must never unlock the new route
  // while BusinessContext is still hydrating or switching identities.
  const profileReady = !businessLoading && Boolean(businessId && currentBusiness?.id === businessId);
  const demo = !adminView.active && profileReady && shouldUseDemoData(currentBusiness);
  const [state, setState] = useState(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled || demo || !businessId) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const id = encodeURIComponent(businessId);
        const [qb, plaid] = await Promise.all([
          safeFetch(apiUrl(`/auth/status?business_id=${id}`)),
          safeFetch(apiUrl(`/api/integrations/plaid/status?business_id=${id}`)),
        ]);
        if (!cancelled) setState({ businessId, qb: Boolean(qb?.connected),
          plaid: Number(plaid?.institutions_count || 0) > 0 || Number(plaid?.accounts_count || 0) > 0 });
      } catch {
        if (!cancelled) setState({ businessId, error: true });
      }
    };
    void load();
    const interval = setInterval(load, 30000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [businessId, demo, retry, enabled]);
  if (!enabled || demo) return children;
  const connections = !businessLoading && businessId && state?.businessId === businessId ? state : null;
  if (!connections) return (
    <div role="status" aria-live="polite" className="flex min-h-[40vh] items-center justify-center text-sm text-white/55">
      Loading your workspace…
    </div>
  );
  if (connections?.error) return (
    <LiveModePlaceholder title="Unable to check your connections" message="Please try again to check your QuickBooks and bank connections."
      cta="Try again" onConnect={() => { setState(null); setRetry(value => value + 1); }} />
  );
  if (connections?.qb && connections?.plaid) return children;
  const missing = !connections?.qb && !connections?.plaid ? 'QuickBooks and your bank accounts' : !connections?.qb ? 'QuickBooks' : 'your bank accounts';
  return <LiveModePlaceholder title={`Connect ${missing} to get started`}
    message="Connect QuickBooks Online and link your bank or credit card accounts through Plaid. Once connected, Bizzi can sync your financial data for bookkeeping, forecasts, reports, and taxes."
    cta="Connect accounts" />;
}

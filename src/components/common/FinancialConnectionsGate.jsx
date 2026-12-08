import React, { useEffect, useState } from 'react';
import { useBusiness } from '../../context/BusinessContext';
import { useAdminView } from '../../context/AdminViewContext.jsx';
import useDemoMode from '../../hooks/useDemoMode.js';
import { shouldUseDemoData } from '../../services/demo/demoClient.js';
import { apiUrl, safeFetch } from '../../utils/safeFetch';
import LiveModePlaceholder from './LiveModePlaceholder.jsx';

// Do not mount financial pages (or their data requests) until connections exist.
export default function FinancialConnectionsGate({ children }) {
  const { currentBusiness, businessId: contextId } = useBusiness();
  const adminView = useAdminView();
  useDemoMode();
  const demo = !adminView.active && shouldUseDemoData(currentBusiness);
  const businessId = adminView.active ? adminView.businessId : currentBusiness?.id || contextId;
  const [state, setState] = useState(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (demo || !businessId) return undefined;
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
  }, [businessId, demo, retry]);
  if (demo) return children;
  if (!businessId || state?.businessId !== businessId) {
    return <div className="min-h-[420px] flex items-center justify-center text-white/60" role="status">Checking your account connections…</div>;
  }
  if (state.error) return (
    <LiveModePlaceholder title="Unable to check your connections" message="Please try again to check your QuickBooks and bank connections."
      cta="Try again" onConnect={() => { setState(null); setRetry(value => value + 1); }} />
  );
  if (state.qb && state.plaid) return children;
  const missing = !state.qb && !state.plaid ? 'QuickBooks and your bank accounts' : !state.qb ? 'QuickBooks' : 'your bank accounts';
  return <LiveModePlaceholder title={`Connect ${missing} to get started`}
    message="Connect QuickBooks Online and link your bank or credit card accounts through Plaid. Once connected, Bizzi can sync your financial data for bookkeeping, forecasts, reports, and taxes."
    cta="Connect accounts" />;
}

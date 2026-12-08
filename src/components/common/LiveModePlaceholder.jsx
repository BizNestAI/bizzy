import React from "react";
import { useNavigate } from "react-router-dom";

export default function LiveModePlaceholder({
  title = "Connect your accounts to view live data",
  message = "Connect QuickBooks Online and link your bank or credit card accounts through Plaid to bring your financial data into Bizzi.",
  cta = "Connect accounts",
  onConnect,
}) {
  const navigate = useNavigate();
  return (
    <div className="w-full min-h-[420px] flex items-center justify-center px-4">
      <div className="max-w-2xl rounded-3xl border border-white/10 bg-gradient-to-b from-white/10 to-white/[0.03] p-8 text-center shadow-[0_45px_120px_rgba(0,0,0,0.55)]">
        <h2 className="text-2xl font-semibold text-white mb-3">{title}</h2>
        <p className="text-sm text-white/70 mb-6">{message}</p>
        <button
          onClick={onConnect || (() => navigate("/dashboard/settings?tab=integrations"))}
          className="inline-flex items-center justify-center rounded-full bg-[#00C28A] text-black font-semibold px-5 py-2 text-sm hover:bg-[#00D99B] transition"
        >
          {cta}
        </button>
      </div>
    </div>
  );
}

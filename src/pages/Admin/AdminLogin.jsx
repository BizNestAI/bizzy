import { withAuthDeadline } from "../../services/authRequestTimeout.js";
import React, { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, Eye, EyeOff, Loader2, Lock, Mail, ShieldCheck } from "lucide-react";
import "./AdminLogin.css";
import { useNavigate } from "react-router-dom";
import { login, logout } from "../../services/authService.js";
import { safeFetch } from "../../utils/safeFetch.js";
import { getAdminRoutePath, getCurrentApplicationSurface } from "../../utils/applicationSurface.js";

export default function AdminLogin() {
  const emailRef = useRef(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  const applicationSurface = getCurrentApplicationSurface();

  useEffect(() => {
    const timer = window.setTimeout(() => emailRef.current?.focus({ preventScroll: true }), 200);
    return () => window.clearTimeout(timer);
  }, []);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (loading) return;
    setError("");
    setLoading(true);
    try {
      await withAuthDeadline(() => login({ email, password }), 20000);
      await withAuthDeadline(() => safeFetch("/api/admin/me", { method: "GET", timeoutMs: 15000 }));
      navigate(getAdminRoutePath("monthlyReview", applicationSurface), { replace: true });
    } catch (err) {
      if (err?.status === 403) await withAuthDeadline(() => logout(), 3000).catch(() => null);
      if (err?.status === 403) {
        setError("This account does not have access to the Bizzi internal workspace.");
      } else {
        setError(err?.message || "Unable to sign in.");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="admin-login min-h-screen bg-[#080c0b] text-white">
      <div className="admin-login-glow" aria-hidden="true" />
      <header className="relative mx-auto flex w-full max-w-6xl items-center justify-between px-6 py-7 sm:px-10">
        <div className="flex items-center gap-3"><div className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-200/25 bg-emerald-200/10 text-emerald-200"><ShieldCheck className="h-5 w-5" /></div><span className="text-xl font-semibold tracking-tight">bizzi<span className="text-emerald-300">.</span></span></div>
        <span className="text-xs tracking-wide text-white/40">Internal workspace</span>
      </header>
      <main className="relative mx-auto grid w-full max-w-6xl items-center gap-12 px-6 pb-12 pt-8 sm:px-10 sm:pt-14 lg:min-h-[75vh] lg:grid-cols-[1.1fr_1fr] lg:gap-20 lg:pt-0">
        <section className="admin-login-intro">
          <div className="mb-5 flex items-center gap-2 text-xs font-medium uppercase tracking-[0.2em] text-emerald-200/70"><span className="h-1.5 w-1.5 rounded-full bg-emerald-300" />Monthly Review</div>
          <h1 className="max-w-lg text-4xl font-semibold leading-[1.12] tracking-tight sm:text-5xl">A clear path to<br /><span className="text-emerald-200">a confident close.</span></h1>
          <p className="mt-5 max-w-sm text-base leading-relaxed text-white/50">Your space to review the books, resolve the details, and bring each month together.</p>
          <div className="mt-9 hidden max-w-sm border-l border-emerald-200/15 pl-5 sm:block" aria-hidden="true">
            {[["01", "Review", "The full picture, in one place."], ["02", "Resolve", "Clear the items that need attention."], ["03", "Finalize", "Close the month with confidence."]].map(([step, title, description]) => <div key={step} className="flex gap-4 py-3"><span className="pt-0.5 font-mono text-xs text-emerald-200/40">{step}</span><div><div className="text-sm font-medium text-white/80">{title}</div><div className="mt-1 text-xs text-white/35">{description}</div></div></div>)}
          </div>
        </section>
      <form
        onSubmit={handleSubmit}
        className="admin-login-card w-full max-w-md rounded-3xl border border-white/10 bg-[#101713]/95 p-7 shadow-[0_24px_80px_rgba(0,0,0,0.3)] sm:p-9"
        aria-busy={loading}
      >
        <div className="mb-8 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full border border-emerald-300/25 bg-emerald-300/10 text-emerald-200">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">Welcome back</h2>
            <p className="text-sm text-white/55">Sign in to Monthly Review.</p>
          </div>
        </div>

        {error && (
          <div role="alert" className="mb-4 rounded-md border border-amber-300/20 bg-amber-300/10 px-3 py-2 text-sm text-amber-100">
            {error}
          </div>
        )}

        <label htmlFor="admin-email" className="mb-2 block text-xs font-semibold uppercase tracking-[0.12em] text-white/50">
          Email
        </label>
        <div className="relative mb-4">
          <Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/45" />
          <input
            id="admin-email"
            ref={emailRef}
            disabled={loading}
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            autoComplete="email"
            required
            className="w-full rounded-xl border border-white/10 bg-[#0b110e] py-3 pl-10 pr-3 text-sm outline-none transition focus:border-emerald-300/50 focus:ring-2 focus:ring-emerald-300/10 disabled:opacity-60"
          />
        </div>

        <label htmlFor="admin-password" className="mb-2 block text-xs font-semibold uppercase tracking-[0.12em] text-white/50">
          Password
        </label>
        <div className="relative mb-5">
          <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/45" />
          <input
            id="admin-password"
            disabled={loading}
            type={showPassword ? "text" : "password"}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            required
            className="w-full rounded-xl border border-white/10 bg-[#0b110e] py-3 pl-10 pr-11 text-sm outline-none transition focus:border-emerald-300/50 focus:ring-2 focus:ring-emerald-300/10 disabled:opacity-60"
          />
          <button
            type="button"
            onClick={() => setShowPassword((value) => !value)}
            className="absolute right-2 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md text-white/55 hover:bg-white/5 hover:text-white"
            aria-label={showPassword ? "Hide password" : "Show password"}
          >
            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>

        <button
          type="submit"
          disabled={loading}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-200 px-4 py-3.5 text-sm font-semibold text-[#092219] transition hover:bg-emerald-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-200 focus-visible:ring-offset-4 focus-visible:ring-offset-[#101713] disabled:cursor-wait disabled:opacity-70"
        >
          {loading ? <><Loader2 className="h-4 w-4 animate-spin" />Opening your workspace…</> : <>Sign in <ArrowRight className="h-4 w-4" /></>}
        </button>
        <p className="mt-6 flex items-center justify-center gap-2 text-xs text-white/35"><Check className="h-3.5 w-3.5 text-emerald-200/50" />For authorized Bizzi team members</p>
      </form>
      </main>
      <footer className="relative mx-auto max-w-6xl px-6 pb-6 text-xs text-white/25 sm:px-10">Bizzi · Monthly Review Workspace</footer>
    </div>
  );
}

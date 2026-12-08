// src/pages/UserAdmin/Login.jsx
import React, { useEffect, useMemo, useRef, useState } from "react";
import { login } from "../../services/authService";
import { supabase } from "../../services/supabaseClient.js";
import { ensureUserProfile } from "../../services/businessService.js";
import { clearStoredAuthAndBusinessState } from "../../services/authSessionCleanup.js";
import { useNavigate, Link, useLocation } from "react-router-dom";
import { Mail, Lock, Eye, EyeOff, ArrowRight, CheckCircle2, AlertCircle } from "lucide-react";
import bizzyLogo from "../../assets/bizzy-logo.png";

const BG =
  "radial-gradient(820px 520px at 50% 34%, rgba(255,255,255,0.045), transparent 66%)," +
  "radial-gradient(700px 520px at 50% 58%, rgba(32,216,155,0.045), transparent 74%)," +
  "linear-gradient(180deg, #060807 0%, #020303 62%, #000 100%)";
const SHADOW =
  "0 26px 80px rgba(0,0,0,0.58), 0 0 0 1px rgba(255,255,255,0.055), inset 0 1px 0 rgba(255,255,255,0.08)";

function pickAccessToken(result) {
  if (!result) return null;
  if (typeof result === "string") return result;
  if (result.access_token) return result.access_token;
  if (result.token) return result.token;
  if (result.jwt) return result.jwt;
  if (result.session?.access_token) return result.session.access_token;
  if (result.data?.session?.access_token) return result.data.session.access_token;
  return null;
}

function pickUser(result) {
  return result?.user || result?.data?.user || result?.session?.user || null;
}

function isConfirmedUser(user) {
  return Boolean(user?.email_confirmed_at || user?.confirmed_at);
}

function friendlyLoginError(err) {
  const message = String(err?.message || "").trim();
  if (/email not confirmed|not confirmed|confirm your email/i.test(message)) {
    return "Please confirm your email before logging in.";
  }
  if (/invalid login credentials|invalid credentials|user not found|no account|registered account/i.test(message)) {
    return "We don't have a registered Bizzi account for that email.";
  }
  return message || "Login failed. Please try again.";
}

async function rejectLogin(message) {
  clearStoredAuthAndBusinessState();
  await supabase.auth.signOut();
  throw new Error(message);
}

async function requireRegisteredProfile(user) {
  if (!user?.id) {
    await rejectLogin("Login succeeded but no user account was returned.");
  }

  if (!isConfirmedUser(user)) {
    await rejectLogin("Please confirm your email before logging in.");
  }

  const authEmail = String(user.email || "").trim().toLowerCase();
  if (!authEmail) {
    await rejectLogin("Login succeeded but no user email was returned.");
  }

  const { data, error } = await supabase
    .from("user_profiles")
    .select("id,email")
    .eq("id", user.id)
    .maybeSingle();

  if (error) throw error;

  const profileEmail = String(data?.email || "").trim().toLowerCase();
  if (!data?.id || profileEmail !== authEmail) {
    const { error: repairError } = await ensureUserProfile(user);
    if (repairError) {
      throw new Error(
        "We found your verified account, but could not finish preparing your Bizzi profile. Please try again."
      );
    }
  }
}

async function resolvePostLoginRoute(user) {
  if (!user?.id) return "/setup";

  const acceptBusiness = (businessId) => {
    localStorage.setItem("isProfileComplete", "true");
    localStorage.setItem("currentBusinessId", businessId);
    localStorage.setItem("business_id", businessId);
    return "/dashboard/bizzi/chat";
  };

  const requireSetup = () => {
    localStorage.setItem("isProfileComplete", "false");
    localStorage.removeItem("currentBusinessId");
    localStorage.removeItem("business_id");
    return "/setup";
  };

  const { data: ownedBusiness, error: ownedBusinessError } = await supabase
    .from("business_profiles")
    .select("id")
    .eq("user_id", user.id)
    .order("business_name", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (!ownedBusinessError && ownedBusiness?.id) {
    return acceptBusiness(ownedBusiness.id);
  }

  const { data: link, error: linkError } = await supabase
    .from("user_business_link")
    .select("business_id")
    .eq("user_id", user.id)
    .eq("role", "owner")
    .limit(1)
    .maybeSingle();

  if (!linkError && link?.business_id) {
    const { data: linkedBusiness, error: linkedBusinessError } = await supabase
      .from("business_profiles")
      .select("id")
      .eq("id", link.business_id)
      .eq("user_id", user.id)
      .maybeSingle();

    if (!linkedBusinessError && linkedBusiness?.id) {
      return acceptBusiness(linkedBusiness.id);
    }
  }

  return requireSetup();
}

export default function Login() {
  const emailInputRef = useRef(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const showConfirmedBanner = useMemo(() => {
    const confirmedFromState = Boolean(location.state?.emailConfirmed);
    const confirmedFromQuery = new URLSearchParams(location.search || "").get("confirmed") === "1";
    return confirmedFromState || confirmedFromQuery;
  }, [location.search, location.state]);

  useEffect(() => {
    const focusTimer = window.setTimeout(() => {
      emailInputRef.current?.focus({ preventScroll: true });
    }, 260);

    return () => window.clearTimeout(focusTimer);
  }, []);

  useEffect(() => {
    if (location.state?.authError) {
      setError(location.state.authError);
    }
  }, [location.state]);

  const handleLogin = async (e) => {
    e.preventDefault();
    if (loading) return;
    setError("");
    setLoading(true);
    try {
      const resp = await login({ email, password });
      const loggedInUser = pickUser(resp);
      await requireRegisteredProfile(loggedInUser);

      const token = pickAccessToken(resp);
      if (!token) throw new Error("Login succeeded but no access token was returned.");

      const postLoginRoute = await resolvePostLoginRoute(loggedInUser);
      if (postLoginRoute === "/setup") {
        sessionStorage.setItem("bizzy:animate-setup-once", "1");
      }
      navigate(postLoginRoute, { replace: true });
    } catch (err) {
      setError(friendlyLoginError(err));
      setLoading(false);
    }
  };

  return (
    <div
      className="bizzy-auth-page bizzy-chathome min-h-screen relative flex items-center justify-center px-4 overflow-hidden bizzy-bg-textured"
      style={{ background: BG, color: "var(--text)" }}
    >
      <div
        aria-hidden
        className="absolute left-1/2 top-[46%] h-[420px] w-[min(860px,86vw)] -translate-x-1/2 -translate-y-1/2 rounded-full blur-[48px]"
        style={{
          background:
            "radial-gradient(64% 105% at 50% 42%, rgba(255,255,255,0.055), transparent 70%), radial-gradient(70% 115% at 50% 60%, rgba(32,216,155,0.042), transparent 78%)",
          opacity: 0.58,
          mixBlendMode: "screen",
        }}
      />

      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          boxShadow: "inset 0 0 140px rgba(0,0,0,0.68)",
          filter: "saturate(92%)",
        }}
      />

      <div className="bizzy-auth-card-wrap relative w-full max-w-[24rem]">
        <div
          aria-hidden
          className="pointer-events-none absolute -inset-8 rounded-full"
          style={{
            background: "radial-gradient(circle at 50% 50%, rgba(32,216,155,0.075), transparent 70%)",
            filter: "blur(30px)",
          }}
        />
        <div
          className="
            relative overflow-hidden rounded-[22px]
            border border-white/[0.13] bg-[#0d100f]/88
            text-white backdrop-blur-2xl
          "
          style={{ boxShadow: SHADOW }}
        >
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0"
            style={{
              background:
                "radial-gradient(440px 220px at 50% -10%, rgba(255,255,255,0.07), transparent 66%), linear-gradient(180deg, rgba(255,255,255,0.026), transparent 36%)",
            }}
          />
          <div className="relative p-5 sm:p-6">
            <div className="mb-5 text-center">
              <a href="https://bizzios.com" aria-label="Bizzi home" className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-emerald-300/32 bg-white/[0.07] shadow-[0_12px_28px_rgba(0,0,0,0.40),inset_0_1px_0_rgba(255,255,255,0.08)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-emerald-300">
                <img
                  src={bizzyLogo}
                  alt="Bizzi logo"
                  className="h-8 w-8 rounded-full object-cover"
                  style={{ filter: "drop-shadow(0 2px 6px rgba(0,0,0,.25))" }}
                />
              </a>
              <div className="mt-3 text-[12px] font-light uppercase tracking-[0.5em] text-white/[0.74]">Bizzi</div>
              
            </div>

            {showConfirmedBanner && (
              <div className="mb-4 rounded-lg border border-emerald-300/28 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-100">
                <div className="flex items-start gap-2">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-300" />
                  <div>
                    <div className="font-semibold">Email confirmed successfully.</div>
                    <div className="text-emerald-50/78">Welcome to Bizzi.</div>
                  </div>
                </div>
              </div>
            )}

            {new URLSearchParams(location.search).get('account_deleted') === '1' && (
              <div role="status" className="mb-4 rounded-lg border border-emerald-300/28 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-100">
                Your account is closed. Subscription cancellation and disconnection will finish automatically. Creating an account again starts fresh.
              </div>
            )}

            {!!error && (
              <div
                role="alert"
                className="
                  mb-4 rounded-[14px] border border-white/[0.11]
                  bg-[linear-gradient(180deg,rgba(255,255,255,0.055),rgba(255,255,255,0.026))]
                  px-3.5 py-3 text-sm text-white/[0.86]
                  shadow-[0_12px_28px_rgba(0,0,0,0.22),inset_0_1px_0_rgba(255,255,255,0.07)]
                "
              >
                <div className="flex gap-3">
                  <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-amber-200/20 bg-amber-300/[0.08] text-amber-200/90">
                    <AlertCircle className="h-3.5 w-3.5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold leading-5 text-white/[0.92]">Account access paused</div>
                    <div className="mt-0.5 leading-5 text-white/[0.62]">{error}</div>
                  </div>
                </div>
              </div>
            )}

            <form onSubmit={handleLogin} className="space-y-3">
              <div>
                <label className="mb-2 block text-[11px] font-semibold uppercase tracking-[0.14em] text-white/[0.48]">Email</label>
                <div className="relative">
                  <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-white/[0.46]" />
                  <input
                    ref={emailInputRef}
                    type={(() => "email")()}
                    value={email}
                    onChange={(e) => setValueSafe(setEmail, e.target.value)}
                    placeholder="you@company.com"
                    autoComplete="email"
                    required
                    className="
                      bizzy-login-input w-full rounded-[14px] border border-white/[0.13] bg-[#151817] py-3 pl-11 pr-3 text-sm text-white/[0.92]
                      shadow-[inset_0_1px_0_rgba(255,255,255,0.05),inset_0_-8px_16px_rgba(0,0,0,0.16)]
                      transition placeholder:text-white/[0.22]
                      focus:border-emerald-300/30 focus:bg-[#171a19] focus:outline-none focus:ring-2 focus:ring-emerald-300/12
                    "
                  />
                </div>
              </div>

              <div>
                <label className="mb-2 block text-[11px] font-semibold uppercase tracking-[0.14em] text-white/[0.48]">Password</label>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-white/[0.46]" />
                  <input
                    type={showPw ? "text" : "password"}
                    value={password}
                    onChange={(e) => setValueSafe(setPassword, e.target.value)}
                    placeholder="••••••••"
                    autoComplete="current-password"
                    required
                    className="
                      bizzy-login-input w-full rounded-[14px] border border-white/[0.13] bg-[#151817] py-3 pl-11 pr-10 text-sm text-white/[0.92]
                      shadow-[inset_0_1px_0_rgba(255,255,255,0.05),inset_0_-8px_16px_rgba(0,0,0,0.16)]
                      transition placeholder:text-white/[0.22]
                      focus:border-emerald-300/30 focus:bg-[#171a19] focus:outline-none focus:ring-2 focus:ring-emerald-300/12
                    "
                  />
                  <button
                    type="button"
                    onClick={() => setShowPw((s) => !s)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-white/[0.52] transition hover:text-white"
                    aria-label={showPw ? "Hide password" : "Show password"}
                  >
                    {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-end text-xs">
                <span />
                <Link to="/reset-password" className="text-white/[0.56] transition hover:text-emerald-100">
                  Forgot password?
                </Link>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="
                  bizzy-login-submit relative overflow-hidden mt-1 inline-flex w-full items-center justify-center gap-2 rounded-full
                  border border-emerald-300/32 bg-[linear-gradient(180deg,rgba(32,216,155,0.18),rgba(19,185,129,0.10))] py-3 text-sm font-semibold text-emerald-50
                  shadow-[0_18px_45px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.08)]
                  transition hover:border-emerald-300/48 hover:bg-emerald-300/[0.16] disabled:cursor-default
                "
                aria-busy={loading ? "true" : "false"}
              >
                {loading && <span aria-hidden="true" className="bizzy-login-sheen pointer-events-none absolute inset-0" />}
                <span className="relative inline-flex items-center justify-center gap-2" role="status" aria-live="polite">
                  {loading ? (
                    <>
                      <span aria-hidden="true" className="bizzy-login-spinner h-4 w-4 rounded-full border-2 border-emerald-100/25 border-t-emerald-50" />
                      Signing in…
                    </>
                  ) : (
                    <>Log in <ArrowRight aria-hidden="true" className="h-4 w-4" /></>
                  )}
                </span>
              </button>
            </form>

            {/* Divider */}
            <div className="my-4 flex items-center gap-3">
              <div className="flex-1 h-px bg-[rgba(255,255,255,0.08)]" />
              <span className="text-xs text-white/50">or</span>
              <div className="flex-1 h-px bg-[rgba(255,255,255,0.08)]" />
            </div>

            {/* Social placeholder */}
            <button
              type="button"
              className="flex w-full items-center justify-center gap-2 rounded-full border border-white/[0.13] bg-white/[0.035] py-3 text-sm font-semibold text-white/[0.88] transition hover:border-white/24 hover:bg-white/[0.065]"
              onClick={() => alert("OAuth coming soon")}
            >
              <svg aria-hidden="true" viewBox="0 0 48 48" className="h-5 w-5 shrink-0">
                <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5Z" />
                <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6C44.4 38.03 46.98 31.89 46.98 24.55Z" />
                <path fill="#FBBC05" d="M10.53 28.59A14.41 14.41 0 0 1 9.75 24c0-1.59.27-3.13.76-4.59l-7.98-6.19A23.87 23.87 0 0 0 0 24c0 3.87.93 7.53 2.56 10.78l7.97-6.19Z" />
                <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.91-5.8l-7.73-6c-2.15 1.45-4.92 2.3-8.18 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48Z" />
              </svg>
              Continue with Google
            </button>

            <p className="mt-5 text-center text-sm text-white/[0.56]">
              Don’t have an account?{" "}
              <Link to="/signup" className="font-semibold text-white transition hover:text-emerald-100">
                Create one
              </Link>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

// keep controlled inputs safe
function setValueSafe(setter, v) {
  setter(typeof v === "string" ? v : "");
}

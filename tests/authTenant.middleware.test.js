import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

process.env.SUPABASE_URL ||= "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-role-key";
delete process.env.BIZZY_AUTH_BYPASS;

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BUSINESS_A = "11111111-1111-4111-8111-111111111111";
const BUSINESS_B = "22222222-2222-4222-8222-222222222222";
const BUSINESS_SHARED = "33333333-3333-4333-8333-333333333333";
const BUSINESS_MISSING = "44444444-4444-4444-8444-444444444444";
const ADMIN_VIEW_TOKEN = "valid-admin-view-token";
const ADMIN_VIEW_SESSION_ID = "55555555-5555-4555-8555-555555555555";

const authMod = await import("../src/api/gpt/middlewares/requireAuth.js");
const tenantMod = await import("../src/api/_shared/tenantAuth.js");
const adminViewMod = await import("../src/services/adminViewSessionService.js");

const { requireAuth, __setRequireAuthTestDeps } = authMod;
const {
  getRequestedBusinessId,
  rejectAdminViewWrites,
  requireAuthOrAdminView,
  requireBusinessAccess,
  resolveAuthorizedBusiness,
  TENANT_AUTH_CODES,
} = tenantMod;
const { hashAdminViewToken } = adminViewMod;

test.afterEach(() => {
  __setRequireAuthTestDeps(null);
});

test("BIZZY_AUTH_BYPASS cannot load in production", () => {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", "await import('./src/api/gpt/middlewares/requireAuth.js')"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: "production",
        BIZZY_AUTH_BYPASS: "true",
        SUPABASE_URL: "http://127.0.0.1:54321",
        SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
      },
      encoding: "utf8",
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}\n${result.stdout}`, /BIZZY_AUTH_BYPASS cannot be enabled in production/);
});

test("missing Authorization token fails closed with 401", async () => {
  const req = makeReq();
  const res = makeRes();
  let nextCalled = false;

  await requireAuth(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "AUTH_REQUIRED");
});

test("invalid Authorization token fails closed with 401", async () => {
  __setRequireAuthTestDeps({
    assertAccountOpen: async () => {},
    verifyToken: async () => {
      const err = new Error("bad token");
      err.code = "token-invalid";
      throw err;
    },
  });

  const req = makeReq({ headers: { authorization: "Bearer invalid" } });
  const res = makeRes();
  let nextCalled = false;

  await requireAuth(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "AUTH_INVALID");
});

test("authenticated user identity is canonical and ignores x-user-id", async () => {
  __setRequireAuthTestDeps({
    assertAccountOpen: async () => {},
    verifyToken: async () => ({ userId: USER_A, email: "a@example.com", role: "authenticated" }),
  });

  const req = makeReq({
    headers: { authorization: "Bearer valid", "x-user-id": USER_B },
  });
  const res = makeRes();

  await requireAuth(req, res, () => {});

  assert.equal(req.auth.userId, USER_A);
  assert.equal(req.user.id, USER_A);
  assert.equal(req.user.business_id, undefined);
});

test("authenticated user can access their own business", async () => {
  const req = makeReq({
    auth: { userId: USER_A },
    query: { business_id: BUSINESS_A },
  });
  const res = makeRes();
  const supabase = makeTenantSupabase({
    business_profiles: [
      { id: BUSINESS_A, user_id: USER_A, business_name: "A" },
      { id: BUSINESS_B, user_id: USER_B, business_name: "B" },
    ],
    user_business_link: [],
  });
  let nextCalled = false;

  await requireBusinessAccess({ supabase })(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, true);
  assert.equal(req.business.id, BUSINESS_A);
  assert.equal(req.auth.businessId, BUSINESS_A);
  assert.equal(req.user.business_id, BUSINESS_A);
});

test('valid JWT cannot bypass a closed account or an unavailable closure check', async () => {
  for (const message of ['account_closed', 'database_unavailable']) {
    __setRequireAuthTestDeps({
      verifyToken: async () => ({ userId: USER_A, role: 'authenticated' }),
      assertAccountOpen: async () => { throw new Error(message); },
    });
    const res = makeRes();
    let allowed = false;
    await requireAuth(makeReq({ headers: { authorization: 'Bearer valid' } }), res, () => { allowed = true; });
    assert.equal(allowed, false);
    assert.equal(res.statusCode, 401);
  }
});

test("cross-tenant business_id is denied for authenticated User A", async () => {
  const req = makeReq({
    auth: { userId: USER_A },
    query: { business_id: BUSINESS_B },
  });
  const res = makeRes();
  const supabase = makeTenantSupabase({
    business_profiles: [
      { id: BUSINESS_A, user_id: USER_A },
      { id: BUSINESS_B, user_id: USER_B },
    ],
    user_business_link: [],
  });

  await requireBusinessAccess({ supabase })(req, res, () => {});

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, TENANT_AUTH_CODES.BUSINESS_ACCESS_DENIED);
  assert.equal(req.business, undefined);
});

test("x-business-id for another user's business is denied", async () => {
  const req = makeReq({
    auth: { userId: USER_A },
    headers: { "x-business-id": BUSINESS_B },
  });
  const res = makeRes();
  const supabase = makeTenantSupabase({
    business_profiles: [
      { id: BUSINESS_A, user_id: USER_A },
      { id: BUSINESS_B, user_id: USER_B },
    ],
    user_business_link: [],
  });

  await requireBusinessAccess({ supabase })(req, res, () => {});

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, TENANT_AUTH_CODES.BUSINESS_ACCESS_DENIED);
});

test("x-user-id spoofing does not change authenticated identity or grant business access", async () => {
  __setRequireAuthTestDeps({
    assertAccountOpen: async () => {},
    verifyToken: async () => ({ userId: USER_A, email: "a@example.com", role: "authenticated" }),
  });
  const req = makeReq({
    headers: {
      authorization: "Bearer valid",
      "x-user-id": USER_B,
      "x-business-id": BUSINESS_B,
    },
  });
  const authRes = makeRes();
  const tenantRes = makeRes();
  const supabase = makeTenantSupabase({
    business_profiles: [
      { id: BUSINESS_A, user_id: USER_A },
      { id: BUSINESS_B, user_id: USER_B },
    ],
    user_business_link: [],
  });

  await requireAuth(req, authRes, () => {});
  await requireBusinessAccess({ supabase })(req, tenantRes, () => {});

  assert.equal(req.auth.userId, USER_A);
  assert.equal(req.user.id, USER_A);
  assert.equal(tenantRes.statusCode, 403);
});

test("body.business_id and query.business_id for another business are denied", async () => {
  const supabase = makeTenantSupabase({
    business_profiles: [
      { id: BUSINESS_A, user_id: USER_A },
      { id: BUSINESS_B, user_id: USER_B },
    ],
    user_business_link: [],
  });

  for (const req of [
    makeReq({ auth: { userId: USER_A }, body: { business_id: BUSINESS_B } }),
    makeReq({ auth: { userId: USER_A }, query: { business_id: BUSINESS_B } }),
  ]) {
    const res = makeRes();
    await requireBusinessAccess({ supabase })(req, res, () => {});
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, TENANT_AUTH_CODES.BUSINESS_ACCESS_DENIED);
  }
});

test("conflicting business ids fail closed with ambiguous tenant context", () => {
  assert.throws(
    () =>
      getRequestedBusinessId(
        makeReq({
          headers: { "x-business-id": BUSINESS_A },
          query: { business_id: BUSINESS_B },
        })
      ),
    (err) => err.code === TENANT_AUTH_CODES.AMBIGUOUS_BUSINESS_CONTEXT && err.status === 400
  );
});

test("missing requested business where required fails with 400", async () => {
  const req = makeReq({ auth: { userId: USER_A } });
  const res = makeRes();
  await requireBusinessAccess({ supabase: makeTenantSupabase() })(req, res, () => {});

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, TENANT_AUTH_CODES.BUSINESS_REQUIRED);
});

test("single-business inference resolves canonical tenant without browser business identity", async () => {
  const req = makeReq({ auth: { userId: USER_A } });
  const res = makeRes();
  const supabase = makeTenantSupabase({
    business_profiles: [{ id: BUSINESS_A, user_id: USER_A, business_name: "A" }],
    user_business_link: [],
  });
  let nextCalled = false;
  await requireBusinessAccess({ supabase, inferSingleBusiness: true })(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(req.business.id, BUSINESS_A);
  assert.equal(req.auth.businessId, BUSINESS_A);
});

test("single-business inference fails closed when multiple tenants are authorized", async () => {
  const req = makeReq({ auth: { userId: USER_A } });
  const res = makeRes();
  const supabase = makeTenantSupabase({
    business_profiles: [{ id: BUSINESS_A, user_id: USER_A }],
    user_business_link: [{ user_id: USER_A, business_id: BUSINESS_SHARED }],
  });
  await requireBusinessAccess({ supabase, inferSingleBusiness: true })(req, res, () => {});
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, TENANT_AUTH_CODES.AMBIGUOUS_BUSINESS_CONTEXT);
});

test("deleted or nonexistent business fails with 404", async () => {
  const req = makeReq({
    auth: { userId: USER_A },
    query: { business_id: BUSINESS_MISSING },
  });
  const res = makeRes();
  const supabase = makeTenantSupabase({
    business_profiles: [{ id: BUSINESS_A, user_id: USER_A }],
    user_business_link: [],
  });

  await requireBusinessAccess({ supabase })(req, res, () => {});

  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, TENANT_AUTH_CODES.BUSINESS_NOT_FOUND);
});

test("valid multi-business membership authorizes only explicit memberships", async () => {
  const supabase = makeTenantSupabase({
    business_profiles: [
      { id: BUSINESS_A, user_id: USER_A },
      { id: BUSINESS_SHARED, user_id: USER_B },
      { id: BUSINESS_B, user_id: USER_B },
    ],
    user_business_link: [{ user_id: USER_A, business_id: BUSINESS_SHARED }],
  });

  const allowed = await resolveAuthorizedBusiness({
    req: makeReq({ auth: { userId: USER_A } }),
    businessId: BUSINESS_SHARED,
    supabase,
  });
  assert.equal(allowed.id, BUSINESS_SHARED);
  assert.equal(allowed.accessVia, "membership");

  await assert.rejects(
    () =>
      resolveAuthorizedBusiness({
        req: makeReq({ auth: { userId: USER_A } }),
        businessId: BUSINESS_B,
        supabase,
      }),
    (err) => err.code === TENANT_AUTH_CODES.BUSINESS_ACCESS_DENIED && err.status === 403
  );
});

test("valid Admin View session resolves read-only tenant context for its fixed business without customer auth", async () => {
  const supabase = makeTenantSupabase(adminViewInitialState());
  const req = makeReq({ headers: { "x-bizzi-admin-view": ADMIN_VIEW_TOKEN } });
  const res = makeRes();
  let nextCalled = false;

  requireAuthOrAdminView(req, res, () => {});
  await requireBusinessAccess({ supabase, now: new Date("2026-08-23T12:05:00.000Z") })(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.tenantContext.mode, "admin_view");
  assert.equal(req.tenantContext.readOnly, true);
  assert.equal(req.tenantContext.businessId, BUSINESS_A);
  assert.equal(req.tenantContext.staffUserId, USER_A);
  assert.equal(req.tenantContext.staffRole, "owner_admin");
  assert.equal(req.business.id, BUSINESS_A);
  assert.equal(req.auth.businessId, BUSINESS_A);
  assert.equal(req.auth.tenantMode, "admin_view");
});

test("Admin View business id cannot be overridden by header query body or route authority", async () => {
  const supabase = makeTenantSupabase(adminViewInitialState());
  const attempts = [
    makeReq({ headers: { "x-bizzi-admin-view": ADMIN_VIEW_TOKEN, "x-business-id": BUSINESS_B } }),
    makeReq({ headers: { "x-bizzi-admin-view": ADMIN_VIEW_TOKEN }, query: { business_id: BUSINESS_B } }),
    makeReq({ headers: { "x-bizzi-admin-view": ADMIN_VIEW_TOKEN }, body: { business_id: BUSINESS_B } }),
  ];

  for (const req of attempts) {
    const res = makeRes();
    requireAuthOrAdminView(req, res, () => {});
    await requireBusinessAccess({ supabase, now: new Date("2026-08-23T12:05:00.000Z") })(req, res, () => {});
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, TENANT_AUTH_CODES.ADMIN_VIEW_BUSINESS_MISMATCH);
    assert.equal(req.business, undefined);
  }

  await assert.rejects(
    () =>
      resolveAuthorizedBusiness({
        req: makeReq({ headers: { "x-bizzi-admin-view": ADMIN_VIEW_TOKEN } }),
        businessId: BUSINESS_B,
        supabase,
        now: new Date("2026-08-23T12:05:00.000Z"),
      }),
    (err) => err.code === TENANT_AUTH_CODES.ADMIN_VIEW_BUSINESS_MISMATCH
  );
});

test("invalid Admin View token fails closed instead of falling back to valid customer auth", async () => {
  const supabase = makeTenantSupabase(adminViewInitialState());
  const req = makeReq({
    auth: { userId: USER_A },
    headers: { "x-bizzi-admin-view": "fabricated-token" },
    query: { business_id: BUSINESS_A },
  });
  const res = makeRes();

  requireAuthOrAdminView(req, res, () => {});
  await requireBusinessAccess({ supabase, now: new Date("2026-08-23T12:05:00.000Z") })(req, res, () => {});

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, TENANT_AUTH_CODES.ADMIN_VIEW_INVALID);
  assert.equal(req.business, undefined);
});

test("Admin View validation denies expired revoked ended inactive and role-revoked sessions", async () => {
  const cases = [
    {
      patchSession: { expires_at: "2026-08-23T12:04:59.000Z" },
      code: TENANT_AUTH_CODES.ADMIN_VIEW_EXPIRED,
    },
    {
      patchSession: { revoked_at: "2026-08-23T12:04:00.000Z" },
      code: TENANT_AUTH_CODES.ADMIN_VIEW_INVALID,
    },
    {
      patchSession: { ended_at: "2026-08-23T12:04:00.000Z" },
      code: TENANT_AUTH_CODES.ADMIN_VIEW_INVALID,
    },
    {
      patchStaff: { active: false },
      code: TENANT_AUTH_CODES.ADMIN_VIEW_INVALID,
    },
    {
      patchStaff: { role: "viewer" },
      code: TENANT_AUTH_CODES.ADMIN_VIEW_INVALID,
    },
  ];

  for (const testCase of cases) {
    const state = adminViewInitialState();
    Object.assign(state.internal_admin_view_sessions[0], testCase.patchSession || {});
    Object.assign(state.internal_staff_users[0], testCase.patchStaff || {});
    const req = makeReq({ headers: { "x-bizzi-admin-view": ADMIN_VIEW_TOKEN } });
    const res = makeRes();
    requireAuthOrAdminView(req, res, () => {});
    await requireBusinessAccess({ supabase: makeTenantSupabase(state), now: new Date("2026-08-23T12:05:00.000Z") })(req, res, () => {});
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, testCase.code);
  }
});

test("default Admin View write guard denies mutations while preserving normal customer writes", () => {
  const guard = rejectAdminViewWrites();
  const adminReq = makeReq({
    method: "POST",
    tenantContext: { mode: "admin_view", businessId: BUSINESS_A, readOnly: true },
  });
  const adminRes = makeRes();
  let adminNext = false;

  guard(adminReq, adminRes, () => {
    adminNext = true;
  });

  assert.equal(adminNext, false);
  assert.equal(adminRes.statusCode, 403);
  assert.equal(adminRes.body.code, TENANT_AUTH_CODES.ADMIN_VIEW_READ_ONLY);

  const customerReq = makeReq({
    method: "POST",
    tenantContext: { mode: "customer", businessId: BUSINESS_A, readOnly: false },
  });
  const customerRes = makeRes();
  let customerNext = false;

  guard(customerReq, customerRes, () => {
    customerNext = true;
  });

  assert.equal(customerNext, true);
  assert.equal(customerRes.body, null);
});

function makeReq(overrides = {}) {
  return {
    method: "GET",
    ...overrides,
    headers: { ...(overrides.headers || {}) },
    params: { ...(overrides.params || {}) },
    query: { ...(overrides.query || {}) },
    body: { ...(overrides.body || {}) },
    get(name) {
      return this.headers[String(name).toLowerCase()];
    },
  };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function makeTenantSupabase(initial = {}) {
  const store = {
    business_profiles: initial.business_profiles || [],
    user_business_link: initial.user_business_link || [],
    internal_staff_users: initial.internal_staff_users || [],
    internal_admin_view_sessions: initial.internal_admin_view_sessions || [],
  };
  return {
    from(table) {
      return new Query(store, table);
    },
  };
}

function adminViewInitialState() {
  return {
    business_profiles: [
      { id: BUSINESS_A, user_id: USER_B, business_name: "Business A" },
      { id: BUSINESS_B, user_id: USER_B, business_name: "Business B" },
    ],
    user_business_link: [],
    internal_staff_users: [
      { user_id: USER_A, role: "owner_admin", active: true },
    ],
    internal_admin_view_sessions: [
      {
        id: ADMIN_VIEW_SESSION_ID,
        staff_user_id: USER_A,
        staff_role: "owner_admin",
        business_id: BUSINESS_A,
        source: "monthly_review",
        read_only: true,
        session_token_hash: hashAdminViewToken(ADMIN_VIEW_TOKEN),
        started_at: "2026-08-23T12:00:00.000Z",
        last_seen_at: "2026-08-23T12:00:00.000Z",
        expires_at: "2026-08-23T16:00:00.000Z",
        ended_at: null,
        revoked_at: null,
        return_url: "/monthly-review",
      },
    ],
  };
}

class Query {
  constructor(store, table) {
    this.store = store;
    this.table = table;
    this.filters = [];
    this.pendingUpdate = null;
  }

  select() {
    return this;
  }

  eq(field, value) {
    this.filters.push((row) => String(row[field]) === String(value));
    return this;
  }

  is(field, value) {
    this.filters.push((row) => (value === null ? row[field] == null : row[field] === value));
    return this;
  }

  gt(field, value) {
    this.filters.push((row) => String(row[field] || "") > String(value));
    return this;
  }

  update(payload) {
    this.pendingUpdate = payload;
    return this;
  }

  limit() {
    return this;
  }

  maybeSingle() {
    const rows = this.rows();
    if (this.pendingUpdate && rows[0]) Object.assign(rows[0], this.pendingUpdate);
    return Promise.resolve({ data: rows[0] || null, error: null });
  }

  then(resolve) {
    const rows = this.rows();
    if (this.pendingUpdate) rows.forEach((row) => Object.assign(row, this.pendingUpdate));
    return resolve({ data: rows, error: null });
  }

  rows() {
    return (this.store[this.table] || []).filter((row) =>
      this.filters.every((filter) => filter(row))
    );
  }
}

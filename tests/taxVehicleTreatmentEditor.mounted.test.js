import assert from "node:assert/strict";
import test from "node:test";
import { installDom, elements, button } from "./fixtures/taxMountedDom.js";

test("mounted vehicle editor previews server totals and reuses the exact confirmation after an unknown outcome", async () => {
  const container = installDom();
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { createServer } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  const vite = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const { default: Editor } = await vite.ssrLoadModule("/src/components/Tax/VehicleTreatmentEditor.jsx");
  const root = createRoot(container);
  const calls = [], previews = [];
  let completed = 0;
  const preview = { previewId: "server-preview", affectedCount: 1, label: "Estimated deductible gas expense", beforeDeduction: 0, afterDeduction: 54.4, skipped: [], rows: [{ transactionId: "txn-1", date: "2026-06-15", accountName: "Gas", signedAmount: -68, previousDeductibleAmount: 0, deductibleAmount: 54.4, treatment: "Reviewed — actual expenses at 80%" }] };
  const props = { vehicleId: "vehicle-1", vehicles: [{ id: "vehicle-1", displayName: "Primary vehicle" }], transactionIds: ["txn-1"], defaultAction: "amend",
    onPreview: async (choices) => { previews.push(choices); return preview; },
    onApply: async (command) => { calls.push(command); if (calls.length === 1) throw new Error("connection lost after save"); return { appliedCount: 1 }; }, onSaved: () => { completed += 1; } };
  const change = async (label, value) => {
    const node = elements(container, (n) => n.getAttribute("aria-label") === label)[0]; assert.ok(node, label);
    const handlers = node[Object.keys(node).find((key) => key.startsWith("__reactProps$"))];
    await act(async () => handlers.onChange({ target: { type: "text", value } }));
  };
  try {
    await act(async () => root.render(React.createElement(Editor, props)));
    await act(async () => button(container, "Change treatment").click());
    const comboboxes = () => elements(container, node => node.getAttribute("role") === "combobox");
    assert.equal(comboboxes().length, 4);
    for (const control of comboboxes()) {
      await act(async () => control.click());
      const menu = elements(document.body, node => node.getAttribute("role") === "listbox")[0];
      assert.ok(menu);
      assert.match(menu.getAttribute("class"), /bg-\[#080b0f\]/, "open menus use the app's dark surface rather than a native popup");
      const controlHandlers = control[Object.keys(control).find(key => key.startsWith("__reactProps$"))];
      await act(async () => controlHandlers.onKeyDown({ key: "Tab" }));
      assert.equal(elements(document.body, node => node.getAttribute("role") === "listbox").length, 0, "Tab closes the menu and keeps normal form navigation");
      await act(async () => control.click());
      const reopenedMenu = elements(document.body, node => node.getAttribute("role") === "listbox")[0];
      const selected = elements(reopenedMenu, node => node.getAttribute("role") === "option" && node.getAttribute("aria-selected") === "true")[0];
      await act(async () => selected.click());
    }
    const chooseCorrection = async text => {
      await act(async () => comboboxes()[0].click());
      const option = elements(document.body, node => node.getAttribute("role") === "option" && node.textContent === text)[0];
      await act(async () => option.click());
    };
    await chooseCorrection("Recategorize selected as non-vehicle expenses");
    await act(async () => comboboxes().at(-1).click());
    assert.match(elements(document.body, node => node.getAttribute("role") === "listbox")[0].getAttribute("class"), /bg-\[#080b0f\]/);
    await act(async () => elements(document.body, node => node.getAttribute("role") === "option" && node.getAttribute("aria-selected") === "true")[0].click());
    await chooseCorrection("Change vehicle method or business-use percentage for the year");
    await change("Amended business use percent", "80");
    await change("Vehicle correction reason", "Correct the year-wide business use");
    await act(async () => button(container, "Preview correction").click());
    assert.match(container.textContent, /\$0 → \$54/);
    assert.match(container.textContent, /Reviewed — actual expenses at 80%/);
    assert.equal(previews[0].businessUsePercent, "80");
    assert.equal(previews[0].transactionIds[0], "txn-1");
    assert.equal(previews[0].deductibleAmount, undefined);
    await act(async () => button(container, "Confirm correction").click());
    assert.match(container.textContent, /Retry this same confirmation/);
    await act(async () => root.render(React.createElement(Editor, { ...props, transactionIds: ["txn-2"] })));
    assert.ok(button(container, "Retry same confirmation"), "selection rerenders cannot discard an uncertain operation");
    await act(async () => button(container, "Retry same confirmation").click());
    assert.equal(calls.length, 2); assert.deepEqual(calls[1], calls[0]);
    assert.deepEqual(Object.keys(calls[0]).sort(), ["idempotencyKey", "previewId"]);
    assert.equal(completed, 1);
    assert.match(container.textContent, /Treatment saved with audit history/);
  } finally { await act(async () => root.unmount()); await vite.close(); }
});

test('Bookkeeping Access can open the method dialog while mileage inputs remain read-only', async () => {
  const container = installDom();
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { createServer } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const vite = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  const { default: Panel } = await vite.ssrLoadModule('/src/components/Tax/BusinessMileagePanel.jsx');
  const root = createRoot(container);
  const vehicle = { id: 'vehicle', displayName: 'Primary vehicle', election: { id: 'election', method: 'actual_expenses', businessUsePercent: 75, effectiveStart: '2026-01-01' } };
  try {
    await act(async () => root.render(React.createElement(Panel, { workflows: { vehicles: [vehicle] }, taxYear: 2026, readOnly: true, methodReadOnly: false })));
    assert.equal(button(container, 'Change vehicle method').hasAttribute('disabled'), false);
    await act(async () => button(container, 'Change vehicle method').click());
    assert.ok(elements(document.body, n => n.getAttribute('role') === 'dialog').length);
    assert.doesNotMatch(document.body.textContent, /Current method:/);
    assert.match(document.body.textContent, /Actual Expenses \(current\)/);
    assert.match(document.body.textContent, /Reason for change \(optional\)/);
    const percent = elements(document.body, n => n.getAttribute('aria-label') === 'Business-use percentage')[0];
    assert.equal(percent.hasAttribute('required'), true);
    assert.equal(percent.value, '75');
    const chooseMethod = async text => {
      const control = elements(document.body, n => n.getAttribute('aria-label') === 'New method')[0];
      await act(async () => control.click());
      const option = elements(document.body, n => n.getAttribute('role') === 'option' && n.textContent === text)[0];
      assert.ok(option);
      await act(async () => option.click());
    };
    await chooseMethod('Standard Mileage');
    assert.equal(elements(document.body, n => n.getAttribute('aria-label') === 'Business-use percentage').length, 0);
    assert.match(document.body.textContent, /Confirm standard mileage eligibility/);
    assert.doesNotMatch(document.body.textContent, /I owned or leased this vehicle/);
    assert.match(document.body.textContent, /Section 179, bonus depreciation/);
    const ownership = elements(document.body, n => n.getAttribute('aria-label') === 'Ownership status')[0];
    await act(async () => ownership.click());
    await act(async () => elements(document.body, n => n.getAttribute('role') === 'option' && n.textContent === 'Leased')[0].click());
    assert.match(document.body.textContent, /throughout this lease, including renewals/);
    assert.match(document.body.textContent, /actual vehicle expenses for this lease in a prior tax year/);
    assert.doesNotMatch(document.body.textContent, /Section 179, bonus depreciation/);

    await chooseMethod('Actual Expenses (current)');
    assert.equal(elements(document.body, n => n.getAttribute('aria-label') === 'Business-use percentage')[0].value, '75');

    assert.equal(button(document.body, 'Preview change').hasAttribute('disabled'), true, 'ownership and acknowledgement are still required');

    await act(async () => root.render(React.createElement(Panel, { workflows: { vehicles: [vehicle] }, taxYear: 2026, readOnly: true, methodReadOnly: true })));
    assert.equal(button(container, 'Change vehicle method').hasAttribute('disabled'), true);
  } finally { await act(async () => root.unmount()); await vite.close(); }
});

test('vehicle amendments accept an optional reason while other corrections require one', async () => {
  const { normalizeVehicleCommand } = await import('../src/services/tax/taxVehicleCommands.service.js');
  const input = { action: 'amend', projectionId: '11111111-1111-4111-8111-111111111111', sourceFingerprint: 'a'.repeat(64) };
  assert.match(normalizeVehicleCommand(input).reason, /Updated vehicle method/);
  assert.match(normalizeVehicleCommand({ ...input, reason: 'ok' }).reason, /Note: ok/);
  assert.throws(() => normalizeVehicleCommand({ ...input, action: 'exclude' }), /Enter a reason/);
});

test('new accounts can open vehicle setup and preview actual expenses through the existing primary vehicle command', async () => {
  const container = installDom();
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { createServer } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const vite = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  const { default: Panel } = await vite.ssrLoadModule('/src/components/Tax/BusinessMileagePanel.jsx');
  const root = createRoot(container), previews = [];
  const change = async (label, value) => {
    const node = elements(document.body, n => n.getAttribute('aria-label') === label)[0];
    assert.ok(node, label);
    const handlers = node[Object.keys(node).find(k => k.startsWith('__reactProps$'))];
    await act(async () => handlers.onChange({ target: { value, type: 'text' } }));
  };
  try {
    await act(async () => root.render(React.createElement(Panel, { workflows: { vehicles: [] }, taxYear: 2026, onMethodPreview: async input => { previews.push(input); return { previewId: 'setup', affectedCount: 127, afterDeduction: 7729.5 }; } })));
    assert.match(container.textContent, /Set Up Vehicle Deductions/);
    await act(async () => button(container, 'Set up vehicle deductions').click());
    assert.match(document.body.textContent, /Standard Mileage/);
    await act(async () => elements(document.body, n => n.getAttribute('aria-label') === 'Ownership status')[0].click());
    await act(async () => elements(document.body, n => n.getAttribute('role') === 'option' && n.textContent === 'Owned')[0].click());
    await change('Business-use percentage', '75');
    const checkbox = elements(document.body, n => n.tagName === 'INPUT' && n.type === 'checkbox').at(-1);
    const checkboxHandlers = checkbox[Object.keys(checkbox).find(k => k.startsWith('__reactProps$'))];
    await act(async () => checkboxHandlers.onChange({ target: { type: 'checkbox', checked: true } }));
    await act(async () => button(document.body, 'Preview change').click());
    assert.equal(previews.length, 1);
    assert.equal(previews[0].primaryVehicle, true);
    assert.equal(previews[0].vehicleId, null);
    assert.equal(previews[0].method, 'actual_expenses');
    assert.equal(previews[0].businessUsePercent, '75');
  } finally { await act(async () => root.unmount()); await vite.close(); }
});

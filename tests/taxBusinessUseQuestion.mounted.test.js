import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, elements, button } from './fixtures/taxMountedDom.js';

test('rendered percentage questions enable and submit valid percentages without a hidden radio answer', async () => {
  const container = installDom();
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { createServer } = await import('vite');
  const vite = await createServer({ configFile: false, ssr: { noExternal: ['react-router-dom'] }, optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false }, appType: 'custom', plugins: [{ name: 'percentage-modal-imports', enforce: 'pre',
      resolveId(id) { if (id === 'react-router-dom') return '\0router'; if (id.includes('supabaseClient')) return '\0supabase'; },
      load(id) { if (id === '\0router') return 'export function useNavigate(){return ()=>{};}'; if (id === '\0supabase') return 'export const supabase={auth:{getSession:async()=>({data:{session:null}})}};export default supabase;'; },
    }] });
  const { __TaxDashboardTestInternals: { ReviewDecisionModal, toDecisionActionGroup } } = await vite.ssrLoadModule('/src/pages/Tax/TaxDashboard.jsx');
  const root = createRoot(container);
  const handler = node => node[Object.keys(node).find(key => key.startsWith('__reactProps$'))];
  const group = toDecisionActionGroup({ id: 'phone', decisionType: 'business_use_percent', qboAccountName: 'Phone Bill',
    transactionCount: 6, actionableTransactionCount: 1, actionableGrossAmountCents: 17200 });
  const preview = { previewId: 'phone-preview', actionableCount: 1, totalGroupCount: 6, previouslyReviewedCount: 5, grossAmountCents: 17200,
    transactions: [{ transactionId: 'phone-unanswered', taxCategory: 'utilities', signedAmount: -172, date: '2026-11-01' }] };
  let sequence = 0; const submissions = [];
  const render = async (props = {}) => act(async () => root.render(React.createElement(ReviewDecisionModal, {
    key: ++sequence, decision: { group }, taxYear: 2026, readOnly: false, onClose() {}, onPreview: async () => preview,
    onApply: async value => { submissions.push(value); return { appliedCount: 1 }; }, ...props,
  })));
  const input = () => elements(document.body, node => node.getAttribute('aria-label') === 'Business use percentage')[0];
  const apply = () => button(document.body, 'Apply business-use percentage');
  const change = async value => act(async () => handler(input()).onChange({ target: { value } }));
  try {
    // Both writable customer and Bookkeeping Access callers pass readOnly=false.
    for (const caller of ['customer', 'admin-bookkeeping']) for (const value of ['0', '50', '100']) {
      await render();
      assert.equal(apply().hasAttribute('disabled'), true, `${caller}: blank input`);
      await change(value);
      assert.equal(apply().hasAttribute('disabled'), false, `${caller}: ${value}%`);
      assert.doesNotMatch(document.body.textContent, /Select an answer to continue/);
      if (value === '50') assert.match(document.body.textContent, /\$86/);
      await act(async () => apply().click());
      assert.equal(submissions.at(-1).command.answer, 'business_use_percent');
      assert.equal(submissions.at(-1).command.businessUsePercent, Number(value));
      assert.equal(submissions.at(-1).command.previewId, 'phone-preview');
      assert.match(document.body.textContent, /5 transactions already have a reviewed treatment/);
    }
    await render();
    for (const value of ['', '-1', '101', 'not-a-number']) { await change(value); assert.equal(apply().hasAttribute('disabled'), true); }
    await render({ readOnly: true }); assert.equal(apply(), undefined);
    await render({ workspaceReconciling: true }); await change('50'); assert.equal(apply().hasAttribute('disabled'), true);
    await render({ onApply: async () => { throw Object.assign(new Error('Your decision was not saved. Please try again. No changes were made.'), { code: 'grouped_decision_not_saved', status: 503 }); } });
    await change('50');
    await act(async () => apply().click());
    assert.match(document.body.textContent, /Your decision was not saved/);
    assert.doesNotMatch(document.body.textContent, /Your decision is being saved|checking whether your decision was saved/);
    assert.equal(apply().hasAttribute('disabled'), false);
    await render({ onApply: async () => { throw Object.assign(new Error('Unknown'), { outcomeUnknown: true }); } });
    await change('50');
    await act(async () => apply().click());
    assert.match(document.body.textContent, /Save status is not confirmed/);
    assert.doesNotMatch(document.body.textContent, /Your decision is being saved/);
    assert.equal(apply().hasAttribute('disabled'), true);
    // The utility checkbox is itself a 100% answer, with no hidden percentage field.
    await render({ decision: { group: { ...group, decision: { kind: 'utility_allocation' } } } });
    const checkbox = elements(document.body, node => node.tagName === 'INPUT' && handler(node)?.type === 'checkbox')[0];
    await act(async () => handler(checkbox).onChange({ target: { checked: true } }));
    assert.equal(apply().hasAttribute('disabled'), false);
    await act(async () => apply().click());
    assert.equal(submissions.at(-1).command.answer, 'business_use_percent');
    assert.equal(submissions.at(-1).command.businessUsePercent, 100);
  } finally { await act(async () => root.unmount()); await vite.close(); }
});

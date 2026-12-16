import test from 'node:test';
import assert from 'node:assert/strict';
import { CATEGORY_REVIEW_OPTIONS as CATEGORY_RESOLUTION_OPTIONS } from '../src/services/tax/taxCategoryResolution.js';
import { installDom, elements, button } from './fixtures/taxMountedDom.js';

test('category question renders exact groups, requires confirmation, and keeps uncertain rent pending', async () => {
  const container = installDom();
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { createServer } = await import('vite');
  const vite = await createServer({ configFile: false, ssr: { noExternal: ['react-router-dom'] }, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false }, appType: 'custom', plugins: [{
    name: 'category-test-imports', enforce: 'pre',
    resolveId(id) { if (id === 'react-router-dom') return '\0router'; if (id.includes('supabaseClient')) return '\0supabase'; },
    load(id) { if (id === '\0router') return 'export function useNavigate(){return ()=>{};}'; if (id === '\0supabase') return 'export const supabase={auth:{getSession:async()=>({data:{session:null}})}};export default supabase;'; },
  }] });
  let root;
  try {
  const { __TaxDashboardTestInternals: { ReviewDecisionModal, ProjectedQuestionGroups, toDecisionActionGroup, DeductionDecisionRuleEditor, DeductionMonthDetailModal, ClassificationWorkspaceTable, TransactionCategoryEditor } } = await vite.ssrLoadModule('/src/pages/Tax/TaxDashboard.jsx');
  root = createRoot(container);
  const handler = n => n[Object.keys(n).find(k => k.startsWith('__reactProps$'))];
  const groups = [
    { id: 'supplies', decisionType: 'category_confirmation', resolutionTitle: 'Confirm Supplies classification', resolutionFacts: { suggestedCategory: 'supplies' }, qboAccountName: 'Entertainment', actionableTransactionCount: 4, actionableGrossAmountCents: 11307 },
    { id: 'rent', decisionType: 'rent_treatment', resolutionTitle: 'Confirm Rent Lease treatment', qboAccountName: 'Rent', actionableTransactionCount: 5, actionableGrossAmountCents: 892293 },
  ];
  const preview = { previewId: 'preview', actionableCount: 4, totalGroupCount: 4, previouslyReviewedCount: 0, grossAmountCents: 11307, transactions: Array.from({ length: 4 }, (_, i) => ({ transactionId: `expense-${i}`, taxCategory: 'unclassified', signedAmount: -28.2675, date: '2026-05-01' })) };
  const apply = [];
  const renderModal = async group => act(async () => root.render(React.createElement(ReviewDecisionModal, { key: group.id, decision: { group: toDecisionActionGroup(group) }, taxYear: 2026, onClose() {}, onPreview: async () => preview, onApply: async input => { apply.push(input); return { appliedCount: 4 }; } })));
  const change = async (label, value) => {
    const el = elements(document.body, n => n.getAttribute('aria-label') === label)[0]; assert.ok(el, label);
    if (el.getAttribute('role') === 'combobox') {
      await act(async () => el.click());
      const optionLabel = CATEGORY_RESOLUTION_OPTIONS.find(option => option.value === value)?.label || ({ not_sure: 'I’m not sure' }[value]) || value;
      const option = elements(document.body, n => n.getAttribute('role') === 'option' && n.textContent === optionLabel)[0];
      assert.ok(option, value); await act(async () => option.click());
    } else await act(async () => handler(el).onChange({ target: { value } }));
  };
    await act(async () => root.render(React.createElement(ProjectedQuestionGroups, { groups })));
    assert.equal(elements(container, n => n.tagName === 'ARTICLE').length, 2);
    assert.match(container.textContent, /Confirm Supplies classification/);
    assert.match(container.textContent, /Entertainment/);
    await renderModal(groups[0]);
    assert.match(document.body.textContent, /Choose a tax category/);
    assert.match(document.body.textContent, /Entertainment · 2026 · 4 transactions/);
    assert.doesNotMatch(document.body.textContent, /Confirm business use|Open All transactions|Personal exceptions|Gross expense total|Not yet determined deductible/);
    const select = elements(document.body, n => n.getAttribute('aria-label') === 'Resolution tax category')[0];
    assert.ok(select);
    assert.equal(select.getAttribute('role'), 'combobox');
    await act(async () => select.click());
    const listbox = elements(document.body, n => n.getAttribute('role') === 'listbox')[0];
    assert.ok(listbox.getAttribute('class').includes('bg-[#080b0f]'));
    assert.equal(listbox.style.zIndex, '30000');
    assert.equal(elements(listbox, n => n.getAttribute('role') === 'option').length, CATEGORY_RESOLUTION_OPTIONS.length + 1);
    await act(async () => handler(select).onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }));
    const save = () => button(document.body, 'Save category') || button(document.body, 'Save classification');
    assert.equal(save().hasAttribute('disabled'), true);
    const checkbox = elements(document.body, n => n.tagName === 'INPUT' && handler(n)?.type === 'checkbox')[0];
    await act(async () => handler(checkbox).onChange({ target: { checked: true } }));
    assert.equal(save().hasAttribute('disabled'), false);
    await act(async () => save().click());
    assert.equal(apply.length, 1);
    assert.equal(apply[0].command.taxCategory, 'supplies');
    assert.equal(apply[0].command.businessPurposeConfirmed, true);
    await renderModal({ ...groups[0], id: 'meals-correction' });
    await change('Resolution tax category', 'business_meals');
    assert.match(document.body.textContent, /qualifying business meals/);
    assert.match(document.body.textContent, /50% deductible/);
    const mealsSave = button(document.body, 'Confirm business meals');
    assert.equal(mealsSave.hasAttribute('disabled'), true);
    const mealsConfirm = elements(document.body, n => n.tagName === 'INPUT' && handler(n)?.type === 'checkbox')[0];
    await act(async () => handler(mealsConfirm).onChange({ target: { checked: true } }));
    await act(async () => mealsSave.click());
    assert.equal(apply.at(-1).command.taxCategory, 'business_meals');
    assert.equal(apply.at(-1).command.businessPurposeConfirmed, true);
    await renderModal(groups[1]);
    const rentSelect = elements(document.body, n => n.getAttribute('aria-label') === 'What was rented')[0];
    assert.equal(rentSelect.getAttribute('role'), 'combobox');
    await act(async () => rentSelect.click());
    const rentMenu = elements(document.body, n => n.getAttribute('role') === 'listbox')[0];
    assert.ok(rentMenu.getAttribute('class').includes('bg-[#080b0f]'));
    assert.equal(rentMenu.style.zIndex, '30000');
    await act(async () => handler(rentSelect).onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }));
    await change('What was rented', 'not_sure');
    assert.match(document.body.textContent, /Keep this expense in Needs Input/);
    assert.equal(save().hasAttribute('disabled'), true);
    assert.equal(apply.length, 2);
    await renderModal({ ...groups[0], id: 'generic', resolutionTitle: 'Choose a tax category', resolutionFacts: {} });
    assert.equal(save().hasAttribute('disabled'), true);
    await change('Resolution tax category', 'entertainment');
    assert.match(document.body.textContent, /\$0 · 0% deductible/);
    await change('Resolution tax category', 'small_tools');
    assert.match(document.body.textContent, /\$200 or less per item/);
    let tradeCheckbox = elements(document.body, n => n.tagName === 'INPUT' && handler(n)?.type === 'checkbox')[0];
    await act(async () => handler(tradeCheckbox).onChange({ target: { checked: true } }));
    assert.equal(save().hasAttribute('disabled'), false);
    await change('Resolution tax category', 'job_materials');
    assert.match(document.body.textContent, /not still in stock/);
    assert.equal(save().hasAttribute('disabled'), true, 'different treatment needs a fresh confirmation');
    await change('Resolution tax category', 'interest_expense');
    assert.match(document.body.textContent, /100% deductible/);
    const genericCheckbox = elements(document.body, n => n.tagName === 'INPUT' && handler(n)?.type === 'checkbox')[0];
    await act(async () => handler(genericCheckbox).onChange({ target: { checked: true } }));
    assert.equal(save().hasAttribute('disabled'), false);
    await act(async () => save().click());
    assert.match(document.body.textContent, /saves this setting for future/);
    assert.equal(apply.length, 3);
    assert.equal(apply[2].command.taxCategory, 'interest_expense');
    assert.equal(apply[2].command.previewId, 'preview');
    // The amount is shown once as the primary figure; zero remains a reviewed
    // result, and automatic estimates never claim human review.
    for (const [authority, status, amount, label] of [
      ['standard_rule', 'auto_classified', 273, 'Estimated deduction'],
      ['reviewed', 'bizzi_operator_confirmed', 40, 'Reviewed deduction'],
      ['reviewed', 'user_confirmed', 0, 'Reviewed deduction'],
    ]) {
      await act(async () => root.render(React.createElement(DeductionMonthDetailModal, {
        selection: {
          account: { key: 'insurance', name: 'Business Insurance', sourceLabel: 'Tax category' },
          month: { key: '2026-06', longLabel: 'June 2026' },
          cell: { selectedAuthority: authority, expenseTotal: 273, expectedTransactionCount: 1,
            transactions: [{ id: 'detail-1', date: '2026-06-01', status, taxCategory: 'business_insurance', qboAccountName: 'Insurance', amount: 273, signedAmount: -273, deductibleAmount: amount, deductiblePercent: amount === 0 ? 0 : 100, classificationSource: authority === 'reviewed' ? 'user' : 'rule_engine', taxScopeDisposition: 'expense_cogs_in_matrix' }] },
        }, onClose() {},
      })));
      assert.match(document.body.textContent, new RegExp(label));
      assert.doesNotMatch(document.body.textContent, /Not estimated yet|QuickBooks category: Tax category|Estimated percentage/);
      if (authority === 'standard_rule') assert.match(document.body.textContent, /Estimated automatically/);
      else assert.doesNotMatch(document.body.textContent, /These expenses are estimated/);
      if (amount === 0) assert.match(document.body.textContent, /\$0/);
    }
    const edits=[];
    await act(async()=>root.render(React.createElement(DeductionDecisionRuleEditor,{
      rule:{id:'default',categoryDefault:true,accountName:'Clothing',taxCategory:'uniforms_work_clothing',deductiblePercent:100,taxTreatment:'category_business_purchase_confirmed'},
      readOnly:false,onClose(){},onSave:async value=>edits.push(value)
    })));
    assert.ok(elements(document.body,n=>n.getAttribute('aria-label')==='Default tax category')[0]);
    assert.equal(elements(document.body,n=>n.tagName==='INPUT' && handler(n)?.type==='number').length,0,'category rate is catalog-controlled');
    const defaultSelect=elements(document.body,n=>n.getAttribute('aria-label')==='Default tax category')[0];
    await act(async()=>defaultSelect.click());
    assert.equal(elements(document.body,n=>n.getAttribute('role')==='option' && /Rent|Utilities/.test(n.textContent)).length,0,'special workflows cannot become generic defaults');
    const entertainment=elements(document.body,n=>n.getAttribute('role')==='option' && n.textContent==='Entertainment (not deductible)')[0];
    await act(async()=>entertainment.click());
    await act(async()=>button(document.body,'Save changes').click());
    assert.equal(edits[0].changes.taxCategory,'entertainment');assert.equal(edits[0].changes.deductiblePercent,0);


    for (const [index, accountName] of ['Parking','Meals','Phone Bill','Utilities','Electric','Lyft/Uber','Transportation'].entries()) {
      const taxCategory = accountName === 'Meals' ? 'business_meals' : ['Utilities','Electric','Phone Bill'].includes(accountName) ? 'utilities' : 'travel_transportation';
      const originalPercent = accountName === 'Meals' || accountName === 'Phone Bill' ? 50 : 100;
      await act(async()=>root.render(React.createElement(DeductionDecisionRuleEditor,{
        rule:{id:`legacy-${index}`,categoryDefault:false,accountName,taxCategory,deductiblePercent:originalPercent,taxTreatment:'business_use_confirmed'},
        readOnly:false,onClose(){},onSave:async value=>edits.push(value)
      })));
      const select=elements(document.body,n=>n.getAttribute('aria-label')==='Default tax category')[0];
      assert.ok(select, `${accountName} has an editable category`);
      await act(async()=>button(document.body,'Save changes').click());
      assert.equal(edits.at(-1).changes.deductiblePercent,originalPercent,'unchanged category preserves saved percentage');
      await act(async()=>select.click());
      await act(async()=>elements(document.body,n=>n.getAttribute('role')==='option' && n.textContent==='Entertainment (not deductible)')[0].click());
      await act(async()=>button(document.body,'Save changes').click());
      assert.equal(edits.at(-1).changes.taxCategory,'entertainment');
      assert.equal(edits.at(-1).changes.deductiblePercent,0,'new category uses its catalog treatment');
    }

    const transaction = { id: 'one', vendor: 'Target', date: '2026-12-03', amount: 100, taxCategory: 'supplies', taxCategoryLabel: 'Supplies', updatedAt: 'revision-1', taxScopeDisposition: 'expense_cogs_in_matrix' };
    let selectedCategory;
    const renderTable = async (extra = {}) => act(async () => root.render(React.createElement(ClassificationWorkspaceTable, {
      rows: [transaction], loading: false, onChangeCategory: (row, category) => { selectedCategory = { row, category, year: 2026 }; }, ...extra,
    })));
    await renderTable();
    const categorySelect = elements(document.body, n => n.getAttribute('aria-label') === 'Tax category for Target on 2026-12-03')[0];
    assert.equal(categorySelect.textContent, 'Supplies', 'existing category remains selected');
    await act(async () => categorySelect.click());
    await act(async () => elements(document.body, n => n.getAttribute('role') === 'option' && n.textContent === 'Business Meals')[0].click());
    assert.equal(selectedCategory.category, 'business_meals');
    assert.equal(transaction.taxCategory, 'supplies', 'choosing a pending change does not overwrite the saved category');
    const categorySaves = [];
    await act(async () => root.render(React.createElement(TransactionCategoryEditor, { edit: selectedCategory, onClose() {}, onSave: async value => categorySaves.push(value) })));
    assert.equal(button(document.body, 'Save category').hasAttribute('disabled'), true);
    const confirmCategory = elements(document.body, n => n.tagName === 'INPUT' && handler(n)?.type === 'checkbox')[0];
    await act(async () => handler(confirmCategory).onChange({ target: { checked: true } }));
    await act(async () => button(document.body, 'Save category').click());
    assert.equal(categorySaves[0].expectedUpdatedAt, 'revision-1');
    assert.equal(categorySaves[0].taxCategory, 'business_meals');
    assert.equal(categorySaves[0].businessPurposeConfirmed, true);
    await renderTable({ onChangeCategory: null });
    assert.equal(elements(document.body, n => n.getAttribute('role') === 'combobox').length, 0, 'read-only table keeps plain category text');

  } finally { if (root) await act(async () => root.unmount()); await vite.close(); }
});

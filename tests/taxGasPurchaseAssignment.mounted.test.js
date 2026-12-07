import assert from 'node:assert/strict';
import test from 'node:test';
import { installDom, elements, button } from './fixtures/taxMountedDom.js';

test('gas assignment deduplicates workspace identities and requires a new preview after selecting purchases', async () => {
  const container = installDom();
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { createServer } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const vite = await createServer({ configFile:false, plugins:[react()], optimizeDeps:{noDiscovery:true,include:[]}, server:{middlewareMode:true,hmr:false}, appType:'custom' });
  const { default: Editor, unassignedGasIds } = await vite.ssrLoadModule('/src/components/Tax/GasPurchaseAssignment.jsx');
  const context = {total:{transactionIds:['assigned','a','b']},byVehicle:{v:{transactionIds:['assigned']}},requiresSeparateConfirmation:{transactionIds:['assigned','a','a','b','outside']}};
  assert.deepEqual(unassignedGasIds(context),['a','b']);
  assert.deepEqual(unassignedGasIds({assignmentTransactionIds:['a','a','b']}),['a','b']);
  context.assignmentTransactionIds = ['a','b'];
  delete context.total.transactionIds;
  delete context.requiresSeparateConfirmation.transactionIds;
  const root = createRoot(container), calls = [], saves = [];
  try {
    await act(async () => root.render(React.createElement(Editor,{context,vehicles:[{id:'v',displayName:'Primary vehicle',election:{method:'standard_mileage'}}],vehicleId:'v',onPreview:async input => {calls.push(input);return {previewId:`p${calls.length}`,affectedCount:input.transactionIds.length,afterDeduction:0,rows:input.transactionIds.map(id => ({transactionId:id,date:'2026-07-01',accountName:'Gas',signedAmount:-12}))};},onApply:async input => {saves.push(input);if(saves.length === 1) throw new Error('Connection lost');}})));
    await act(async () => button(container,'Assign gas purchases').click());
    await act(async () => button(document.body,'Preview assignment').click());
    assert.deepEqual(calls[0].transactionIds,['a','b']);
    assert.equal(calls[0].action,'assign');
    assert.equal(calls[0].method,undefined,'assignment reuses the saved election');
    const checkbox = elements(document.body,n=>n.tagName==='INPUT' && n.type==='checkbox')[0];
    assert.ok(checkbox);
    const handlers = checkbox[Object.keys(checkbox).find(k=>k.startsWith('__reactProps$'))];
    await act(async () => handlers.onChange({target:{checked:false}}));
    assert.equal(button(document.body,'Confirm assignment'),undefined);
    await act(async () => button(document.body,'Preview assignment').click());
    assert.deepEqual(calls[1].transactionIds,['b']);
    await act(async () => button(document.body,'Confirm assignment').click());
    assert.equal(saves[0].previewId,'p2');
    await act(async () => button(document.body,'Retry confirmation').click());
    assert.deepEqual(saves[1],saves[0],'retry reuses the same idempotency key and preview');
  } finally {await act(async()=>root.unmount());await vite.close();}
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { isVehicleExpenseRow, isVehicleFuelAccount } from '../src/services/tax/taxVehicleAuthority.js';
import { taxDecisionTypeForRow } from '../src/services/tax/taxDeductionsLifecycleProjection.js';
import { classifyNormalizedTransaction } from '../src/services/tax/taxClassificationEngine.js';
import { previewVehicleCommand, applyVehicleCommand } from '../src/services/tax/taxVehicleCommands.service.js';
import { matchAdminBookkeepingWrite } from '../src/services/adminBookkeepingAccess.js';
const id='11111111-1111-4111-8111-111111111111';
const actor={userId:id,source:'bizzi_operator',tenantMode:'admin_view',businessId:id,capabilities:['admin_bookkeeping_write']};
const choices={action:'amend',reason:'Confirm vehicle method',projectionId:id,sourceFingerprint:'a'.repeat(64)};
test('fuel GL aliases route to vehicle expense without a category question or invented deduction',async()=>{
 for(const name of ['Vehicle Expenses','Vehicle Expense','Gas','Fuel','Auto:Gas','Auto:Fuel','Vehicle:Gas','Truck:Diesel','Petrol','Gasoline']) {
  assert.equal(isVehicleFuelAccount(name),true,name);
  assert.equal(isVehicleExpenseRow({source_qbo_account_name:name}),true,name);
  const classified=await classifyNormalizedTransaction({businessId:id,taxYear:2026,transaction:{transactionId:id,date:'2026-11-10',signedAmount:-20,qboAccountName:name},rules:[]});
  assert.equal(classified.taxCategory,'vehicle_expense',name);
  assert.equal(classified.deductibleAmount,0);
  assert.equal(taxDecisionTypeForRow({taxScopeDisposition:'expense_cogs_in_matrix',taxCategory:'unclassified',qboAccountName:name}),'vehicle_method',name);
 }
 for(const name of ['Natural Gas','Gas Utility','Equipment Fuel','Clothing']) assert.equal(isVehicleFuelAccount(name),false,name);
});
test('scoped admin method commands use staff RPCs and preserve actor identity',async()=>{
 const calls=[];const supabase={rpc:async(name,args)=>{calls.push({name,args});return {data:name.startsWith('preview')?{previewId:id,plan:{rows:[],skipped:[]}}:{appliedCount:0}};}};
 await previewVehicleCommand({supabase,businessId:id,taxYear:2026,actor,input:choices});
 await applyVehicleCommand({supabase,businessId:id,taxYear:2026,actor,input:{previewId:id,idempotencyKey:'test-method-key-12345'}});
 assert.deepEqual(calls.map(c=>c.name),['preview_admin_tax_vehicle_method','apply_admin_tax_vehicle_method']);
 assert.ok(calls.every(c=>c.args.u===id));
 for(const invalid of [{...actor,capabilities:[]},{...actor,businessId:'other'}]) await assert.rejects(previewVehicleCommand({supabase,businessId:id,taxYear:2026,actor:invalid,input:choices}));
 await assert.rejects(previewVehicleCommand({supabase,businessId:id,taxYear:2026,actor,input:{...choices,action:'exclude'}}));
 assert.equal(calls.length,2);
 assert.ok(matchAdminBookkeepingWrite({method:'POST',originalUrl:'/api/tax/vehicle-commands/preview'}));
 assert.equal(matchAdminBookkeepingWrite({method:'POST',originalUrl:'/api/tax/vehicle-mileage/apply'}),null);
});

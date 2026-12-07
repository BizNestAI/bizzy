import test from 'node:test';
import assert from 'node:assert/strict';
import { attachVehicleElectionEvidence, hasConfirmedVehicleElection } from '../src/services/tax/taxVehicleAuthority.js';
import { taxDeductionsLifecycleOutcomeForRow } from '../src/services/tax/taxDeductionsLifecycleProjection.js';
const vehicle = {id:'v',status:'active',election:{id:'e',status:'active',method:'standard_mileage',businessUsePercent:0,electedBy:'u',electedAt:'2026-01-01',effectiveStart:'2026-01-01',effectiveEnd:'2026-12-31'}};
const context = {businessId:'b',taxYear:2026,workflows:{vehicles:[vehicle]}};
const gas = (id,account='Gas') => ({transactionId:id,qboAccountName:account,date:'2026-07-01',signedAmount:-12.18,taxCategory:'vehicle_expense',classificationStatus:'needs_review',requiresReview:true,taxScopeDisposition:'expense_cogs_in_matrix'});
test('one business method covers 109 unique gas purchases and future fuel without assignment',()=>{
 const rows = Array.from({length:109},(_,i)=>gas(String(i),i%2?'Auto:Gas':'Gas'));
 const applied = attachVehicleElectionEvidence(rows,context);
 assert.equal(new Set(applied.map(r=>r.transactionId)).size,109);
 assert.ok(applied.every(r=>r.deductibleAmount===0 && hasConfirmedVehicleElection(r,'standard_mileage') && taxDeductionsLifecycleOutcomeForRow(r)==='standard_rule_applied'));
 const future = attachVehicleElectionEvidence([gas('future')],context)[0];
 assert.equal(future.metadata.business_gas_default,true);
 const actual = attachVehicleElectionEvidence(rows,{...context,workflows:{vehicles:[{...vehicle,election:{...vehicle.election,method:'actual_expenses',businessUsePercent:75}}]}});
 assert.ok(actual.every(r=>r.deductibleAmount===9.14));
 assert.equal(rows[0].requiresReview,true,'read-side rule does not mutate source decisions');
});
test('business gas default preserves manual decisions, non-fuel, dates, and outside scope',()=>{
 for(const row of [{...gas('manual'),userOverride:true},{...gas('cpa'),classificationStatus:'cpa_confirmed'},gas('utility','Natural Gas'),{...gas('outside'),taxScopeDisposition:'posted_non_expense_outside_deductions'},{...gas('old'),date:'2025-12-31'},{...gas('released'),metadata:{vehicle_scope_released:true}},{...gas('assigned'),vehicleId:'another'}]) {
  const applied = attachVehicleElectionEvidence([row],context)[0];
  assert.equal(applied.metadata?.business_gas_default,undefined);
 }
 const ambiguous = attachVehicleElectionEvidence([gas('ambiguous')],{...context,workflows:{vehicles:[vehicle,{...vehicle,id:'another'}]}})[0];
 assert.equal(ambiguous.metadata?.business_gas_default,undefined);
});

test('legacy gas confirmations use the saved method without another customer answer',()=>{
 const rows = [
  {...gas('confirmed'),classificationStatus:'user_confirmed',userOverride:true,taxTreatment:{type:'vehicle_standard_mileage_no_separate_gas'}},
  {...gas('old-purpose'),userOverride:true,taxTreatment:{type:'vehicle_expense',business_use_required:true}},
 ];
 for (const row of attachVehicleElectionEvidence(rows,context)) {
  assert.equal(hasConfirmedVehicleElection(row,'standard_mileage'),true);
  assert.notEqual(taxDeductionsLifecycleOutcomeForRow(row),'customer_input_required');
  assert.equal(row.requiresReview,false);
  assert.equal(row.deductibleAmount,0);
 }
 for (const row of [
  {...gas('manual-actual'),userOverride:true,taxTreatment:'vehicle_actual_expense_business_use'},
  {...rows[0],metadata:{manual_vehicle_correction:true}},
  {...rows[0],cpaOverride:true},
 ]) assert.equal(attachVehicleElectionEvidence([row],context)[0].metadata?.business_gas_default,undefined);
});

test('switching methods covers legacy mileage confirmations at the current business-use percentage',()=>{
 const rows = Array.from({length:109},(_,i)=>({...gas(String(i),i%2?'Auto:Gas':'Gas'),
  ...(i<20?{classificationStatus:'user_confirmed',userOverride:true,taxTreatment:{type:'vehicle_standard_mileage_no_separate_gas'}}:{})}));
 const original = structuredClone(rows);
 const actualContext = {...context,workflows:{vehicles:[{...vehicle,election:{...vehicle.election,method:'actual_expenses',businessUsePercent:75}}]}};
 const actual = attachVehicleElectionEvidence(rows,actualContext);
 assert.equal(new Set(actual.map(row=>row.transactionId)).size,109);
 for(const row of actual) {
  assert.equal(row.deductibleAmount,9.14);
  assert.equal(row.requiresReview,false);
  assert.equal(hasConfirmedVehicleElection(row,'actual_expenses'),true);
  assert.notEqual(taxDeductionsLifecycleOutcomeForRow(row),'customer_input_required');
 }
 assert.ok(actual.slice(0,20).every(row=>row.userOverride===false));
 assert.ok(attachVehicleElectionEvidence(rows,context).every(row=>row.deductibleAmount===0 && !row.requiresReview));
 assert.deepEqual(rows,original);
 for(const row of [{...rows[0],metadata:{manual_vehicle_correction:true}},{...rows[0],cpaOverride:true}]) {
  assert.equal(attachVehicleElectionEvidence([row],actualContext)[0].metadata?.business_gas_default,undefined);
 }
});

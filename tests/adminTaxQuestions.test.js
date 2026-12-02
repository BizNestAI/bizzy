import test from 'node:test';
import assert from 'node:assert/strict';
import { rejectAdminViewWrites } from '../src/api/_shared/tenantAuth.js';
import router, { actorFromRequest } from '../src/api/tax/taxClassificationReview.routes.js';
import { confirmGroupedDecisionPreview, createGroupedDecisionPreview } from '../src/services/tax/taxGroupedDecisionPreview.service.js';
const businessId='11111111-1111-4111-8111-111111111111';
const staff='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const context=(capabilities=['admin_bookkeeping_write'])=>({mode:'admin_view', businessId, staffUserId:staff, staffRole:'admin', capabilities, readOnly:true});
const response=()=>({statusCode:200,status(code){this.statusCode=code;return this;},setHeader(){},set(){return this;},json(body){this.body=body;return this;}});

test('only Bookkeeping Access may preview and answer tax questions; adjacent tax mutations stay blocked',()=>{
 for(const path of ['/preview','/apply']) for(const allowed of [true,false]){
  const req={method:'POST',originalUrl:`/api/tax/deduction-decisions${path}`,tenantContext:context(allowed?['admin_bookkeeping_write']:[])};
  const res=response();let proceeded=false;
  rejectAdminViewWrites()(req,res,()=>{proceeded=true;});
  assert.equal(proceeded,allowed);if(!allowed)assert.equal(res.statusCode,403);
  else {assert.equal(req.adminBookkeepingAccess.actorId,staff);assert.equal(req.adminBookkeepingAccess.businessId,businessId);}
 }
 for(const path of ['/api/tax/vehicles','/api/tax/classifications/bulk','/api/tax/deduction-decision-rules','/api/tax/vehicle-commands/apply','/api/tax/deduction-decisions/apply/extra']){
  const res=response();rejectAdminViewWrites()({method:'POST',originalUrl:path,tenantContext:context()},res,()=>assert.fail(path));assert.equal(res.statusCode,403);
 }
});

for(const path of ['/deduction-decisions/preview','/deduction-decisions/apply']) test(`${path} rejects read-only staff and business spoofing before any database access`,async()=>{
 const handler=router.stack.find(layer=>layer.route?.path===path).route.stack[0].handle;
 for(const [tenant,body] of [[context([]),{}],[context(),{businessId:'22222222-2222-4222-8222-222222222222'}]]){
  let reads=0;const res=response();
  await handler({tenantContext:tenant,body,query:{year:2026},headers:{},app:{locals:{supabase:{from(){reads++;throw Error('Unexpected read');}}}}},res);
  assert.equal(res.statusCode,403);assert.equal(reads,0);
 }
});

test('admin preview and save require server capability, fixed business, staff role and preview ownership',async()=>{
 const actor={userId:staff,source:'bizzi_operator',role:'admin',tenantMode:'admin_view',businessId,capabilities:['admin_bookkeeping_write']};
 for(const patch of [{capabilities:[]},{businessId:'other'},{source:'user'},{role:'user'},{userId:null}]){
  const bad={...actor,...patch};
  await assert.rejects(createGroupedDecisionPreview({businessId,actor:bad,supabase:{}}),e=>e.code==='business_access_denied');
  await assert.rejects(confirmGroupedDecisionPreview({businessId,actor:bad,supabase:{}}),e=>e.code==='business_access_denied');
 }
 const preview={actor_user_id:'another-staff',id:'preview',expires_at:'2099-01-01'};
 const db={from(){return {select(){return this;},eq(){return this;},maybeSingle(){return {data:preview,error:null};}};}};
 await assert.rejects(confirmGroupedDecisionPreview({businessId,taxYear:2026,actor,supabase:db,input:{previewId:'preview'}}),e=>e.code==='business_access_denied');
 preview.actor_user_id=staff;preview.expires_at='2000-01-01';
 await assert.rejects(confirmGroupedDecisionPreview({businessId,taxYear:2026,actor,supabase:db,input:{previewId:'preview'}}),e=>e.code==='preview_expired');
});


test('verified internal staff roles map to tax authority without impersonating the customer',()=>{
 for(const [staffRole,role,source] of [['owner_admin','admin','bizzi_operator'],['operator','operator','bizzi_operator'],['accountant','cpa','cpa']]){
  const actor=actorFromRequest({tenantContext:{...context(),staffRole},user:{id:'customer'},body:{actor:{userId:'spoof',role:'user'}}});
  assert.equal(actor.userId,staff);assert.equal(actor.role,role);assert.equal(actor.source,source);assert.equal(actor.businessId,businessId);
 }
});

for (const path of ['/classifications/:transactionId/admin-confirm-preview', '/classifications/:transactionId/admin-confirm']) test(`${path} enforces capability and fixed business before reading a treatment`, async () => {
 const handler=router.stack.find(layer=>layer.route?.path===path).route.stack[0].handle;
 for(const [tenant,body] of [[context([]),{}],[context(),{businessId:'22222222-2222-4222-8222-222222222222'}]]) {
  let reads=0; const res=response();
  await handler({tenantContext:tenant,body,query:{year:2026},params:{transactionId:'transaction'},headers:{},app:{locals:{supabase:{from(){reads++;throw Error('Unexpected read');}}}}},res);
  assert.equal(res.statusCode,403); assert.equal(reads,0);
 }
});

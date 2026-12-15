/* global process */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {renderManualPostingPreview} from './manualPostingPreviewRenderer.js';
import {monthlyReviewHandledButtons} from './monthlyReviewHandledButtons.js';

export async function verifyDistinctChargeWorker({db,businessId,transactionId,postAfter,existingReceipt,first=false,interactive=false,actorId=null,expectedWrites=null,amount=28,targetAccount='entertainment',targetName='Entertainment',receiptId=null,discoveredReceipts=[],expectBlock=null,previewWorkflow=null,deposit=false,bank=false}) {
 const directory=fs.mkdtempSync('/private/tmp/bizzi-distinct-worker-'),RealDate=Date,writes=[...(existingReceipt?[structuredClone(existingReceipt)]:[]),...structuredClone(discoveredReceipts)];
 globalThis.__distinctChargeWorker={db,qbo:{
  findAccounts(_criteria,cb){cb(null,{QueryResponse:{Account:[{Id:'source-card',Name:'CREDIT CARD',AccountType:deposit||bank?'Bank':'Credit Card',Active:true},{Id:targetAccount,Name:targetName,AccountType:deposit?'Other Income':'Expense',Active:true}]}});},
  findDeposits(_criteria,cb){cb(null,{QueryResponse:{Deposit:writes}});},
  findPayments(_criteria,cb){cb(null,{QueryResponse:{Payment:[]}});},
  findSalesReceipts(_criteria,cb){cb(null,{QueryResponse:{SalesReceipt:[]}});},
  findJournalEntries(_criteria,cb){cb(null,{QueryResponse:{JournalEntry:[]}});},
  findTransfers(_criteria,cb){cb(null,{QueryResponse:{Transfer:[]}});},
  createDeposit(payload,cb){writes.push({Id:receiptId||'deposit-second',TotalAmt:amount,...structuredClone(payload)});cb(null,writes.at(-1));},
  findPurchases(_criteria,cb){cb(null,{QueryResponse:{Purchase:writes}});},
  findVendors(_criteria,cb){cb(null,{QueryResponse:{Vendor:[]}});},
  createPurchase(payload,cb){writes.push({Id:receiptId||(first?'2209':'synthetic-second-receipt'),SyncToken:'0',TotalAmt:amount,...structuredClone(payload)});cb(null,writes.at(-1));},
 }};
 try {
  const stubs={
   'supabaseAdmin.js':'export const supabase=globalThis.__distinctChargeWorker.db;',
   ...(deposit?{'incomingDepositMatchService.js':'export async function evaluateIncomingDepositPostingGuard(){return {allowed:true};}'}:{}),
   'qboClient.js':'export async function getQBOClient(){return globalThis.__distinctChargeWorker.qbo;}',
   'entitledBusinesses.js':'export async function businessHasPaidEntitlement(){return true;} export async function filterEntitledBusinessIds(ids){return ids;}',
   'operatorRequestSummaryService.js':'export async function refreshOperatorRequestSummaryBestEffort(){}',
   'contractorCfoTriggerService.js':'export async function triggerContractorCfoInsightsBestEffort(){}',
   'taxChangeEvents.js':'export const TAX_CHANGE_TYPES={TRANSACTION_POSTED:"transaction_posted"};export async function emitTaxDataChanged(){}',
  };
  const tokenSource=fs.readFileSync('src/services/quickbooksTokenService.js','utf8');
  stubs['quickbooksTokenService.js']=[...tokenSource.matchAll(/export (?:async )?function (\w+)/g)].map(([,name])=>{
   if(['getLatestQuickBooksTokenRow','getLatestQuickBooksTokenRowEncrypted'].includes(name))return `export async function ${name}(bid){const {data,error}=await globalThis.__distinctChargeWorker.db.from('quickbooks_tokens').select('*').eq('business_id',bid).maybeSingle();if(error)throw error;return data;}`;
   if(name==='consumeQuickBooksRefreshMarker')return `export function ${name}(){return false;}`;
   return `export async function ${name}(){throw Error('Unexpected token operation: ${name}');}`;
  }).join('\n');
  const outfile=path.join(directory,'worker.mjs');
  await build({stdin:{contents:'export {runBooksPostOnce,postSingleBookkeepingTransactionNow} from "./src/jobs/booksPost.cron.js";',resolveDir:process.cwd()},bundle:true,platform:'node',format:'esm',packages:'external',outfile,
   banner:{js:`import {createRequire} from 'node:module';const require=createRequire(${JSON.stringify(path.join(process.cwd(),'package.json'))});`},
   plugins:[{name:'local-provider-boundaries',setup(plugin){plugin.onResolve({filter:/\.js$/},args=>{const key=path.basename(args.path);if(key in stubs)return {path:key,namespace:'local'};});plugin.onLoad({filter:/.*/,namespace:'local'},args=>({contents:stubs[args.path]}));}}]});
  fs.symlinkSync(path.join(process.cwd(),'node_modules'),path.join(directory,'node_modules'),'dir');
  const worker=await import(pathToFileURL(outfile));
  const due=Date.parse(postAfter)+1000;
  globalThis.Date=class extends RealDate {constructor(...args){super(...(args.length?args:[due]));}static now(){return due;}};
  let result;
  if (interactive) {
    const { requestInteractiveTransactionPosting, processInteractivePostingCommand } = await import('../../src/services/bookkeeping/interactivePostingCommandService.js');
    if (previewWorkflow) {
      const {buildMonthlyReviewPostingPreview,submitMonthlyReviewPosting}=await import('../../src/services/bookkeeping/monthlyReviewPostingPreviewService.js');
      let latest=await buildMonthlyReviewPostingPreview({db,businessId,transactionId});
      const row={id:transactionId,posting_preview:latest,amount:-amount,date:latest.date};
      let writesAtStart=writes.length,operationId=null;
      const buttons=monthlyReviewHandledButtons({businessId,row,accountId:targetAccount,request:async(_path,options)=>{
        if(!options?.body){latest=await buildMonthlyReviewPostingPreview({db,businessId,transactionId});return {preview:latest};}
        const response=await submitMonthlyReviewPosting({db,businessId,transactionId,actorId,body:options.body,
          executeCommand:args=>{operationId=args.operationId;return processInteractivePostingCommand({db,...args,workerId:'test-preview',postTransactionNow:worker.postSingleBookkeepingTransactionNow});}});
        latest=response.preview||latest;return response;
      }});
      const ui=await renderManualPostingPreview({businessId,transaction:row,postRequest:buttons.post,onClose:()=>{},onComplete:()=>{}});
      try {await previewWorkflow({ui,db,latest,writes,buttons,transactionId});} finally {await ui.close();}
      assert.equal(writes.length,writesAtStart+1,'The selected source creates exactly one new expense');
      if(operationId)await processInteractivePostingCommand({db,operationId,workerId:'test-preview-replay',postTransactionNow:worker.postSingleBookkeepingTransactionNow});
      assert.equal(writes.length,writesAtStart+1,'Command replay cannot duplicate the write');
      result={ok:true};
    } else {
    const request = await requestInteractiveTransactionPosting({db,businessId,transactionId,actorId});
    result = await processInteractivePostingCommand({db,operationId:request.operation_id,workerId:'test-manual',postTransactionNow:worker.postSingleBookkeepingTransactionNow});
    if (expectBlock) {
      assert.equal(result.error,expectBlock,JSON.stringify(result));
      const {getInteractivePostingCommandStatus}=await import('../../src/services/bookkeeping/interactivePostingCommandService.js');
      const status=await getInteractivePostingCommandStatus({db,businessId,operationId:request.operation_id});
      assert.match(status.user_message,/new or changed QuickBooks candidate/);
      assert.equal(writes.length,expectedWrites);
      await processInteractivePostingCommand({db,operationId:request.operation_id,workerId:'test-replay',postTransactionNow:worker.postSingleBookkeepingTransactionNow});
      assert.equal(writes.length,expectedWrites);return status;
    }
    const replay = await requestInteractiveTransactionPosting({db,businessId,transactionId,actorId});
    assert.equal(replay.operation_id,request.operation_id,JSON.stringify(replay));
    await processInteractivePostingCommand({db,operationId:request.operation_id,workerId:'test-manual',postTransactionNow:worker.postSingleBookkeepingTransactionNow});
    }
  } else result=await worker.runBooksPostOnce({businessId,transactionIds:[transactionId],skipMerchantApprovalOperations:true});
  assert.equal(writes.length,expectedWrites??(first?1:2),JSON.stringify(result));
  if (!deposit) assert.equal(writes.at(-1).PaymentType,bank?'Cash':'CreditCard');assert.equal(writes.at(-1).TotalAmt,amount);
  assert.equal((deposit?writes.at(-1).DepositToAccountRef:writes.at(-1).AccountRef).value,'source-card');assert.equal((deposit?writes.at(-1).Line[0].DepositLineDetail:writes.at(-1).Line[0].AccountBasedExpenseLineDetail).AccountRef.value,targetAccount);
  const receipt=await db.from('qbo_posted_transactions').select('*').eq('business_id',businessId).eq('transaction_id',transactionId);
  assert.equal(receipt.error,null,JSON.stringify(receipt.error));assert.equal(receipt.data.length,1);assert.equal(receipt.data[0].status,'posted');assert.equal(receipt.data[0].qbo_txn_id,receiptId||(first?'2209':'synthetic-second-receipt'));
  await worker.runBooksPostOnce({businessId,transactionIds:[transactionId],skipMerchantApprovalOperations:true});assert.equal(writes.length,expectedWrites??(first?1:2),'Replay cannot write again');
 } finally {globalThis.Date=RealDate;delete globalThis.__distinctChargeWorker;fs.rmSync(directory,{recursive:true,force:true});}
}

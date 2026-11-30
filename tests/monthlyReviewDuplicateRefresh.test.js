import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {monthlyReviewHandledButtons} from './helpers/monthlyReviewHandledButtons.js';
import {renderManualPostingPreview} from './helpers/manualPostingPreviewRenderer.js';

const page=fs.readFileSync('src/pages/Admin/MonthlyReviewConsole.jsx','utf8');
function callback(name,bindings){
 const start=page.indexOf('async (',page.indexOf(`const ${name} = useCallback(`));
 const end=page.indexOf('\n  }, [',start);
 return new Function(...Object.keys(bindings),`return ${page.slice(start,end+4)}`)(...Object.values(bindings));
}

test('actual separate-charge confirmation refreshes only Handled and feed counts without loading the review',async()=>{
 const calls=[];
 const refresh=callback('refreshHandledAfterDuplicateReview',{
  loadBookkeepingFeed:async(status,options)=>calls.push({status,options}),
  loadBookkeepingFeedCounts:async()=>calls.push('counts'),
 });
 let release;const response=new Promise(resolve=>{release=resolve;});
 const buttons=monthlyReviewHandledButtons({businessId:'business',row:{id:'source',date:'2026-11-24'},accountId:'meals',
  request:async()=>{await response;return {message:'Review saved'};},
  refresh:async()=>assert.fail('Full review refresh must not run'),refreshHandled:refresh});
 const pending=buttons.confirm();
 assert.equal(buttons.state.busy['approve:source'],true);assert.deepEqual(calls,[]);
 release();await pending;
 assert.deepEqual(calls,[{status:'handled',options:{reset:true}},'counts']);
 assert.equal(buttons.state.errors.source,'Review saved');assert.equal(buttons.state.busy['approve:source'],undefined);
});

test('failed confirmation leaves existing feed untouched and re-enables the row',async()=>{
 const buttons=monthlyReviewHandledButtons({businessId:'business',row:{id:'source'},accountId:'meals',request:async()=>{throw Error('Evidence changed');},
 refresh:async()=>assert.fail('Failure must not refresh the review'),refreshHandled:async()=>assert.fail('Failure must not clear Handled')});
 await buttons.confirm();assert.match(buttons.state.errors.source,/Evidence changed/);assert.equal(buttons.state.busy['approve:source'],undefined);
});

test('long Preview & post content has a bounded scrollable panel and reachable actions',async()=>{
 const ui=await renderManualPostingPreview({businessId:'business',transaction:{id:'source',amount:-5.4,posting_preview:{preview_token:'token',approved_final_account_id:'meals',recovery:{action:'retry',message:'Ready'},candidates:Array.from({length:20},(_,i)=>({qbo_txn_id:String(i),amount:5.4,txn_date:'2026-11-24',review_saved:true}))}}});
 try{
  assert.match(ui.panel().props.className,/overflow-y-auto/);
  assert.match(ui.panel().props.className,/overscroll-contain/);
  assert.match(ui.text(),/#19/);assert.match(ui.text(),/Post now/);assert.match(ui.text(),/Return to row/);
 }finally{await ui.close();}
});

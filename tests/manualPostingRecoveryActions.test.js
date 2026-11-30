import test from 'node:test';
import assert from 'node:assert/strict';
import { manualPostingRecoveryAction as action } from '../src/services/bookkeeping/manualPostingRecoveryActions.js';
import { postingEvidenceChanges } from '../src/services/bookkeeping/monthlyReviewPostingPreviewService.js';

test('Handled error families identify their supported recovery without bypassing receipts or uncertain writes', () => {
  const cases = {
    possible_qbo_duplicate:'review_candidates', duplicate_candidate_changed_review_again:'review_candidates',
    missing_source_qbo_account:'fix_mapping', missing_final_qbo_account:'choose_account',
    qbo_account_incompatible:'choose_account', qbo_authentication_failed:'reconnect', qbo_posting_realm_mismatch:'reconnect',
    credit_card_inflow_resolution_required:'resolve_workflow', cc_payment_mapping_not_safe:'fix_mapping',
    cc_payment_post_not_supported:'resolve_workflow', cc_charge_post_not_supported:'resolve_workflow',
    posting_shape_changed:'resolve_workflow', pending_statement:'wait', protected_review_required:'resolve_workflow',
    possible_qbo_match:'review_candidates', match_check_unavailable:'retry', duplicate_preflight_unavailable:'retry',
    posting_validation_failed:'retry', posting_internal_failure:'retry', row_changed:'retry', qbo_rate_limited:'retry',
    qbo_transaction_rejected:'resolve_workflow', unrecognized_error:'inspect_error',
    qbo_outcome_ambiguous:'reconcile_receipt', qbo_posting_receipt_update_failed:'reconcile_receipt',
  };
  for (const [code, expected] of Object.entries(cases)) {
    assert.equal(action(code).action, expected, code);
    assert.equal(action(code,{uncertain:true}).action,'reconcile_receipt',code);
    assert.equal(action(code,{receipt:true,uncertain:true}).action,'finalize_receipt',code);
    assert.equal(action(code,{matched:true}).action,'already_matched',code);
  }
  assert.equal(action('possible_qbo_duplicate',{active:true}).action,'wait');
});

test('candidate changes distinguish newly surfaced evidence from ownership and material changes', () => {
  const original={qbo_txn_id:'2216',qbo_txn_type:'Purchase',txn_date:'2026-11-25',amount:5.4,source_qbo_account_id:'20',destination_qbo_account_id:'meals',conflict_transaction_id:'other-source'};
  assert.deepEqual(postingEvidenceChanges([original],[{...original,qbo_txn_type:'CreditCardCharge'}]),{added:[],removed:[],changed:[]});
  for(const patch of [{amount:6},{txn_date:'2026-11-26'},{source_qbo_account_id:'21'},{destination_qbo_account_id:'other'},{conflict_transaction_id:'new-owner'}]) {
    assert.equal(postingEvidenceChanges([original],[{...original,...patch}]).changed.length,1);
  }
  assert.equal(postingEvidenceChanges([original],[original,{...original,qbo_txn_id:'2231'}]).added[0].qbo_txn_id,'2231');
});

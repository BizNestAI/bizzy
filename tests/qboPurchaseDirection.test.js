import test from 'node:test';
import assert from 'node:assert/strict';
import { qboPurchaseDirectionMatches } from '../src/services/bookkeeping/qboPurchaseDirection.js';
test('Sony refund cannot be a duplicate of its equal-amount charge', () => {
 const bank={amount:-75.76,direction:'OUTFLOW'};
 assert.equal(qboPurchaseDirectionMatches({Credit:true,TotalAmt:75.76},bank),false);
 assert.equal(qboPurchaseDirectionMatches({Credit:false,TotalAmt:75.76},bank),true);
 assert.equal(qboPurchaseDirectionMatches({Credit:true,TotalAmt:75.76},{amount:75.76,direction:'INFLOW'}),true);
 assert.equal(qboPurchaseDirectionMatches({TotalAmt:75.76},{amount:75.76,direction:'INFLOW'}),false);
});

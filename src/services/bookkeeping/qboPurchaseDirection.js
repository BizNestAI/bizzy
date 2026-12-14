// QuickBooks Purchase represents both charges and refunds. TotalAmt alone is
// unsigned; Credit determines the economic direction for these entities.
export function isQboPurchaseCredit(entity = {}) {
  return entity.Credit === true || Number(entity.TotalAmt) < 0 ||
    String(entity.TxnType || '').toLowerCase() === 'creditcardcredit';
}
export function qboPurchaseDirectionMatches(entity, bank = {}) {
  const inflow = bank.direction === 'INFLOW' || (!bank.direction && Number(bank.amount) > 0);
  return isQboPurchaseCredit(entity) === inflow;
}

// QBO Purchase.AccountRef is the payment account. Tax scope comes from Line.
// The classification table has one row per bank transaction. A split with one
// expense GL and liability offsets can safely use the expense portion as its
// tax basis, while retaining every posted line and the original bank amount.
// Multiple expense GLs require line-level classification and fail closed here.
export function postedExpenseLines(receipt = {}) {
  const source = receipt.taxSourceSnapshot || receipt.response;
  const entity = source?.purchase || source?.Purchase || source;
  return Array.isArray(entity?.Line) ? entity.Line : null;
}

export function resolvePostedLineAllocation({ receipt = {}, bankSignedAmount, legacyAccount = {} } = {}) {
  if (receipt.qbo_txn_type && !['Purchase', 'Expense', 'Check', 'CreditCardCharge', 'Bill'].includes(receipt.qbo_txn_type)) return null;
  if (receipt.taxSourceStatus && receipt.taxSourceStatus !== 'active') return { error: 'qbo_source_not_active', lines: [] };
  const lines = postedExpenseLines(receipt);
  if (receipt.taxSourceSnapshot && !lines) return { error: 'missing_qbo_source_lines', lines: [] };
  if (!lines) return null;
  const invalid = (reason) => ({ error: reason, lines: [] });
  const accountLines = lines.filter(line => line.DetailType === 'AccountBasedExpenseLineDetail');
  if (!accountLines.length || lines.some(line => !['AccountBasedExpenseLineDetail', 'SubTotalLineDetail', 'DescriptionOnly'].includes(line.DetailType))) return invalid('unsupported_qbo_allocation');
  const allocations = accountLines.map(line => {
    const ref = line.AccountBasedExpenseLineDetail?.AccountRef;
    const account = receipt.taxAccounts?.[String(ref?.value)] || (String(legacyAccount.qbo_account_id || legacyAccount.id) === String(ref?.value) ? legacyAccount : {});
    return { lineId: String(line.Id || ''), accountId: String(ref?.value || ''), accountName: ref?.name || account.name || null,
      accountType: account.account_type || account.AccountType || null, accountSubtype: account.account_subtype || null,
      amountCents: line.Amount != null && line.Amount !== '' && Number.isFinite(Number(line.Amount)) ? Math.round(Number(line.Amount) * 100) : NaN };
  });
  const total = Math.abs(Math.round(Number(bankSignedAmount) * 100));
  if (!allocations.length || allocations.some(line => !line.accountId || !Number.isFinite(line.amountCents) || line.amountCents < 0)
      || allocations.reduce((sum, line) => sum + line.amountCents, 0) !== total) return invalid('qbo_allocation_amount_mismatch');
  const accountIds = [...new Set(allocations.map(line => line.accountId))];
  if (accountIds.length === 1) return { account: allocations[0], signedAmount: bankSignedAmount, lines: allocations, originalSignedAmount: bankSignedAmount };
  const expenses = allocations.filter(line => ['expense', 'cost of goods sold', 'costofgoodssold'].includes(String(line.accountType).toLowerCase()));
  const liabilities = allocations.filter(line => ['long term liability', 'longtermliability', 'other current liability', 'othercurrentliability', 'other liability'].includes(String(line.accountType).toLowerCase()));
  if (new Set(expenses.map(line => line.accountId)).size !== 1 || expenses.length + liabilities.length !== allocations.length) return invalid('unsupported_qbo_split_allocation');
  const expenseCents = expenses.reduce((sum, line) => sum + line.amountCents, 0);
  return { account: expenses[0], signedAmount: expenseCents === 0 ? 0 : Math.sign(Number(bankSignedAmount)) * expenseCents / 100,
    originalSignedAmount: bankSignedAmount, lines: allocations.map(line => ({ ...line, taxScope: expenses.includes(line) ? 'expense' : 'outside_deductions',
      ...(liabilities.includes(line) ? { taxCategory: 'liability_payment', deductibleAmountCents: 0 } : {}) })),
    outsideDeductionsAmountCents: liabilities.reduce((sum, line) => sum + line.amountCents, 0) };
}

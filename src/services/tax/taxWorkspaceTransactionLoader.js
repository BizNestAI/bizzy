import { withBoundedWorkspaceRead } from '../../components/Tax/Deductions/deductionsRequestState.js';

// Publish validated pages as they arrive. Each page has a deadline; a large
// account does not lose completed pages to one deadline for the entire year.
export async function loadTaxWorkspaceTransactions({ readPage, businessId, year, refresh = false, signal, onProgress, timeoutMs = 20_000 }) {
  const rows = [];
  const ids = new Set();
  let expectedTotal;
  let projectionId;
  for (let offset = 0; ; offset = rows.length) {
    const page = await withBoundedWorkspaceRead(pageSignal => readPage({ businessId, year, limit: 200, offset, prefetch: true, refresh, signal: pageSignal }),
      { signal, timeoutMs, timeoutCode: 'tax_deductions_transactions_timeout' });
    if (signal?.aborted) throw Object.assign(new Error('Request aborted.'), { code: 'request_aborted' });
    const total = Number(page?.population?.evaluatedUniqueCount);
    const pageRows = page?.rows;
    const nextProjectionId = page?.population?.projectionId;
    const fail = () => { throw Object.assign(new Error('The Tax transaction population changed or could not be loaded completely. Retry loading transactions.'), { code: 'tax_workspace_transaction_population_mismatch', retryable: true }); };
    if (!Array.isArray(pageRows) || !Number.isInteger(total) || total < 0 || Number(page?.pagination?.total) !== total) fail();
    if (expectedTotal !== undefined && (total !== expectedTotal || nextProjectionId !== projectionId)) fail();
    expectedTotal = total;
    projectionId = nextProjectionId;
    for (const row of pageRows) {
      const id = row.transactionId || row.transaction_id || row.id;
      if (!id || ids.has(String(id))) fail();
      ids.add(String(id));
    }
    rows.push(...pageRows);
    if (rows.length > total || (page.pagination.hasMore && (!pageRows.length || rows.length >= total))) fail();
    if (!page.pagination.hasMore && rows.length !== total) fail();
    const result = { ...page, rows: [...rows], pagination: { ...page.pagination, offset: 0, returned: rows.length, total } };
    onProgress?.(result);
    if (!page.pagination.hasMore) return result;
  }
}

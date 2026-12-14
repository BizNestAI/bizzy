// Page below PostgREST's row cap; never present a partial ledger as complete.
export async function loadAllPipelineRows(factory) {
  const rows = [];
  const size = 500;
  for (let offset = 0; ; offset += size) {
    const { data, error } = await factory().range(offset, offset + size - 1);
    if (error) throw error;
    const page = data || [];
    rows.push(...page);
    if (page.length < size) return rows;
  }
}


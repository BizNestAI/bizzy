import { AsyncLocalStorage } from "node:async_hooks";
const scope = new AsyncLocalStorage();
// Read sharing is request/sweep-local, never a cross-request freshness cache.
export function withTaxSourceReadScope(run) {
  return scope.getStore() ? run() : scope.run(new WeakMap(), run);
}
export function taxSourceRead(client, key, read) {
  const clients = scope.getStore();
  if (!clients) return read();
  let reads = clients.get(client);
  if (!reads) { reads = new Map(); clients.set(client, reads); }
  if (!reads.has(key)) reads.set(key, Promise.resolve().then(read));
  return reads.get(key);
}

// Share overlapping batched reads, including known-empty IDs, within one scope.
// namespace must include the business, projection and other query predicates.
export function taxSourceRows(client, namespace, ids, rowId, read) {
  const keys = [...new Set(ids.map(String))];
  if (!keys.length) return Promise.resolve([]);
  const clients = scope.getStore();
  if (!clients) return read(keys);
  let reads = clients.get(client);
  if (!reads) { reads = new Map(); clients.set(client, reads); }
  const entries = keys.map(id => [id, `rows:${JSON.stringify([namespace, id])}`]);
  const missing = entries.filter(([, key]) => !reads.has(key));
  if (missing.length) {
    const pending = missing.map(([id, key]) => {
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      reads.set(key, promise);
      return { id, key, promise, resolve, reject };
    });
    void Promise.resolve().then(() => read(pending.map(entry => entry.id))).then(rows => {
      const groups = new Map(pending.map(entry => [entry.id, []]));
      for (const row of rows) {
        const id = String(rowId(row));
        if (!groups.has(id)) throw new Error('tax_source_batch_identity_mismatch');
        groups.get(id).push(row);
      }
      for (const entry of pending) entry.resolve(groups.get(entry.id));
    }).catch(error => {
      for (const entry of pending) {
        if (reads.get(entry.key) === entry.promise) reads.delete(entry.key);
        entry.reject(error);
      }
    });
  }
  return Promise.all(entries.map(([, key]) => reads.get(key))).then(groups => groups.flat());
}

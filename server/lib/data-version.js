/**
 * Says whether anything in the database has changed, at the cost of two tiny reads: total_changes()
 * counts what this connection wrote, data_version moves when another one (an import) has. A result
 * kept with this key is right for as long as the key stays the same, whatever wrote the change.
 */
export function createDataVersion(db) {
  const others = db.prepare('PRAGMA data_version');
  const own = db.prepare('SELECT total_changes() AS count');
  return () => `${others.get().data_version}:${own.get().count}`;
}

/** Keeps the latest answers of a slow query until the data changes; at most `limit` of them. */
export function createResultCache(db, limit = 24) {
  const version = createDataVersion(db);
  let current = null;
  const kept = new Map();
  return (key, compute) => {
    const now = version();
    if (now !== current) {
      kept.clear();
      current = now;
    }
    if (kept.has(key)) return kept.get(key);
    const value = compute();
    if (kept.size >= limit) kept.delete(kept.keys().next().value);
    kept.set(key, value);
    return value;
  };
}

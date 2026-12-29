import { Router } from 'express';

const perKind = 6;
// How many matches are looked at before the best few are picked; a search stops there.
const looked = 60;

// Exact code, then a code that starts with the words, then a name that does, then the rest.
function rank(words, codes, names) {
  const text = words.toLowerCase();
  const all = (values) => values.map((value) => String(value ?? '').toLowerCase());
  if (all(codes).includes(text)) return 0;
  if (all(codes).some((code) => code.startsWith(text))) return 1;
  if (all(names).some((name) => name.startsWith(text))) return 2;
  return 3;
}
const best = (rows, words, codes, names) => rows
  .map((row, index) => ({ row, index, rank: rank(words, codes(row), names(row)) }))
  .sort((a, b) => a.rank - b.rank || a.index - b.index)
  .slice(0, perKind)
  .map(({ row }) => row);

/**
 * One box for everything: groups (from the ledger and the full list), lines of every product, and
 * contracts, found by name or code. Each answer carries only what a result row shows.
 */
export function createSearchRouter({ db }) {
  const router = Router();
  const status = "COALESCE(product_status_name, ledger_status, '')";
  const lineColumns = `id, group_code AS groupCode, group_name AS groupName, group_user_name AS name, group_product_code AS productCode, product_name AS productName, ${status} AS status`;

  router.get('/', (req, res) => {
    const words = String(req.query.q ?? '').trim().slice(0, 60);
    if (words.length < 2) return res.json({ words, groups: [], lines: [], contracts: [] });
    const like = `%${words.replace(/[\\%_]/g, '\\$&')}%`;
    const match = (columns) => `(${columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(' OR ')})`;
    const times = (count) => Array(count).fill(like);

    const groups = new Map();
    for (const row of [
      ...db.prepare('SELECT group_code AS code, group_name AS name FROM group_directory WHERE group_code = ?').all(words),
      ...db.prepare('SELECT group_code AS code, group_name AS name FROM leased_line WHERE group_code = ? LIMIT 1').all(words),
      ...db.prepare(`SELECT group_code AS code, group_name AS name FROM group_directory WHERE ${match(['group_code', 'group_name'])} LIMIT ${looked}`).all(...times(2)),
      ...db.prepare(`SELECT group_code AS code, MAX(group_name) AS name FROM leased_line WHERE COALESCE(group_code, '') <> '' AND ${match(['group_code', 'group_name'])} GROUP BY group_code LIMIT ${looked}`).all(...times(2))
    ]) if (!groups.get(row.code)?.name) groups.set(row.code, row);

    const lineFields = ['group_product_code', 'group_user_name', 'group_product_account_id', 'ipv4_address', 'ipv6_address'];
    const lines = new Map([
      ...db.prepare(`SELECT ${lineColumns} FROM leased_line WHERE group_product_code = ? AND group_product_code <> '' LIMIT 1`).all(words),
      ...db.prepare(`SELECT ${lineColumns} FROM leased_line WHERE ${match(lineFields)} LIMIT ${looked}`).all(...times(lineFields.length))
    ].map((row) => [row.id, row]));

    const contractFields = ['contract_no', 'serial_no', 'contract_name', 'group_name', 'group_code'];
    const contracts = db.prepare(
      `SELECT id, contract_no AS contractNo, serial_no AS serialNo, contract_name AS name, group_name AS groupName, group_code AS groupCode
       FROM contract WHERE ${match(contractFields)} ORDER BY id DESC LIMIT ${looked}`
    ).all(...times(contractFields.length));

    res.json({
      words,
      groups: best([...groups.values()], words, (row) => [row.code], (row) => [row.name]),
      lines: best([...lines.values()], words, (row) => [row.productCode], (row) => [row.name]),
      contracts: best(contracts, words, (row) => [row.contractNo, row.serialNo], (row) => [row.name, row.groupName])
    });
  });
  return router;
}

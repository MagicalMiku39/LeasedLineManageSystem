/**
 * 欠费预警 marks (提醒 / 忽略). A mark belongs to one stop of a line: it keeps the line's status
 * time from when it was set, and counts only while the line still has that status time. A line
 * that comes back and later stops again starts unmarked, so an old 忽略 cannot hide a new stop.
 */

// Joins a line to its mark for the current stop only; a mark from an earlier stop reads as none.
// A mark with no status time (put back by a rollback to a backup from before this) still counts,
// as marks always did.
export const markJoin = (line = 'l', mark = 'm') => `LEFT JOIN line_warning_mark ${mark} ON ${mark}.line_id = ${line}.id
  AND (${mark}.status_time IS ${line}.status_time OR ${mark}.status_time IS NULL)`;

// Writes a mark for the line's current stop: parameters (mark, updatedBy, updatedAt, lineId).
// The line's status time is read in the same statement; a line that does not exist gets none.
export const markUpsertSql = `INSERT INTO line_warning_mark (line_id, mark, updated_by, updated_at, status_time)
  SELECT id, ?, ?, ?, status_time FROM leased_line WHERE id = ?
  ON CONFLICT(line_id) DO UPDATE SET mark = excluded.mark, updated_by = excluded.updated_by,
    updated_at = excluded.updated_at, status_time = excluded.status_time`;

export function ensureWarningMarks(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS line_warning_mark (
    line_id INTEGER PRIMARY KEY REFERENCES leased_line(id) ON DELETE CASCADE,
    mark TEXT NOT NULL CHECK(mark IN ('remind', 'ignore')),
    updated_by TEXT, updated_at TEXT NOT NULL, status_time TEXT
  )`);
  const columns = db.prepare("SELECT name FROM pragma_table_info('line_warning_mark')").all().map((row) => row.name);
  if (!columns.includes('status_time')) {
    db.exec('ALTER TABLE line_warning_mark ADD COLUMN status_time TEXT');
    // Marks made before this belong to the stop the line is in now.
    db.exec('UPDATE line_warning_mark SET status_time = (SELECT status_time FROM leased_line WHERE leased_line.id = line_warning_mark.line_id)');
  }
}

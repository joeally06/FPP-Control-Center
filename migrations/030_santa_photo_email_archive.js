// Pictures with Santa: whether the receipt email went out, and archiving.
// email_status: pending | sent | failed | skipped (NULL for sign-ups saved before this migration).
// SQLite has no ADD COLUMN IF NOT EXISTS, so each column is added only when it is missing.
module.exports = function migrate(db) {
  const columns = db.prepare('PRAGMA table_info(santa_photo_signups)').all().map((column) => column.name);
  if (!columns.includes('email_status')) {
    db.exec('ALTER TABLE santa_photo_signups ADD COLUMN email_status TEXT');
  }
  if (!columns.includes('archived_at')) {
    db.exec('ALTER TABLE santa_photo_signups ADD COLUMN archived_at DATETIME');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_santa_photo_signups_archived ON santa_photo_signups(archived_at, created_at)');
};

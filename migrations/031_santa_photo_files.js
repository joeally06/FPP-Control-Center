// Pictures with Santa: the photo the operator uploads for a sign-up and the private download link.
// photo_file is a server-made file name (never a path). Only the hash of the link's token is stored.
// photo_email_status: pending | sent | failed (NULL until a photo is uploaded).
// SQLite has no ADD COLUMN IF NOT EXISTS, so each column is added only when it is missing.
module.exports = function migrate(db) {
  const columns = db.prepare('PRAGMA table_info(santa_photo_signups)').all().map((column) => column.name);
  const wanted = [
    ['photo_file', 'TEXT'],
    ['photo_uploaded_at', 'DATETIME'],
    ['photo_token_hash', 'TEXT'],
    ['photo_expires_at', 'DATETIME'],
    ['photo_email_status', 'TEXT'],
  ];
  for (const [name, type] of wanted) {
    if (!columns.includes(name)) {
      db.exec(`ALTER TABLE santa_photo_signups ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_santa_photo_signups_token ON santa_photo_signups(photo_token_hash) WHERE photo_token_hash IS NOT NULL');
};

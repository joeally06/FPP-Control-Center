// Pictures with Santa: several photos per sign-up. Each photo is a row here; the sign-up keeps the one
// link (token hash, expiry, email status) that opens all of them. file is a server-made name, never a path.
// A photo saved by migration 031 (santa_photo_signups.photo_file) is copied in; that column is left as it was.
module.exports = function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS santa_photo_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      signup_id INTEGER NOT NULL,
      file TEXT NOT NULL UNIQUE,
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_santa_photo_files_signup ON santa_photo_files(signup_id);
  `);
  db.exec(`
    INSERT OR IGNORE INTO santa_photo_files (signup_id, file, uploaded_at)
    SELECT id, photo_file, COALESCE(photo_uploaded_at, CURRENT_TIMESTAMP)
    FROM santa_photo_signups
    WHERE photo_file IS NOT NULL
  `);
};

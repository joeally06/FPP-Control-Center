// Whether visitors got their pictures: when the current link's page was first opened, and when each photo's
// full-size file was last downloaded (UTC). Times only: no IP address or device details.
module.exports = function migrate(db) {
  for (const [table, name] of [['santa_photo_signups', 'photo_opened_at'], ['santa_photo_files', 'downloaded_at']]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
    if (!columns.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
  }
};

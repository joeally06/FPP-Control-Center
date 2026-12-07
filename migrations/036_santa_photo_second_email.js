// An optional second address for a sign-up (another parent or grandparent), kept for the admin's records only
module.exports = function migrate(db) {
  const columns = db.prepare('PRAGMA table_info(santa_photo_signups)').all().map((column) => column.name);
  if (!columns.includes('second_email')) db.exec('ALTER TABLE santa_photo_signups ADD COLUMN second_email TEXT');
};

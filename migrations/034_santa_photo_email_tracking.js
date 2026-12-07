// Delivery tracking for Pictures with Santa emails: Resend's id for the last receipt and the last photo link
// (to match its webhook reports) and, when one did not arrive, why. Status columns gain 'delivered' and 'bounced'.
module.exports = function migrate(db) {
  const columns = db.prepare('PRAGMA table_info(santa_photo_signups)').all().map((column) => column.name);
  for (const name of ['email_message_id', 'email_error', 'photo_email_message_id', 'photo_email_error']) {
    if (!columns.includes(name)) db.exec(`ALTER TABLE santa_photo_signups ADD COLUMN ${name} TEXT`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_santa_photo_email_message ON santa_photo_signups (email_message_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_santa_photo_link_message ON santa_photo_signups (photo_email_message_id)');
};

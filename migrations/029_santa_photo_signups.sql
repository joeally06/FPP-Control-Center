-- Pictures with Santa: visitors sign up with their name, email, phone and picture number.
-- Public form at /santa-photos; the admin lists and exports the rows.
CREATE TABLE IF NOT EXISTS santa_photo_signups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  picture_number TEXT NOT NULL,
  ip_address TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_santa_photo_signups_ip ON santa_photo_signups(ip_address, created_at);

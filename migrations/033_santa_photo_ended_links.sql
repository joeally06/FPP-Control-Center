-- Pictures with Santa: remember a photo link that no longer opens anything, and why, so a visitor who
-- clicks it later is told what happened (photos deleted, or a newer link sent) and not "not valid".
-- Only the SHA-256 of a random token is kept. A link that ended before this table existed is not here
-- and keeps the plain "not valid" message.
CREATE TABLE IF NOT EXISTS santa_photo_ended_links (
  token_hash TEXT PRIMARY KEY,
  reason TEXT NOT NULL CHECK (reason IN ('removed', 'replaced')),
  ended_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

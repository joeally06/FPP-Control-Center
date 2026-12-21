// A volume (0-100) for one song. The FPP poller sets it when the song starts; NULL means "use the normal volume".
module.exports = function migrate(db) {
  const columns = db.prepare('PRAGMA table_info(jukebox_song_details)').all().map((column) => column.name);
  if (!columns.includes('volume')) db.exec('ALTER TABLE jukebox_song_details ADD COLUMN volume INTEGER');
};

import assert from 'assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SongPanel from '../components/admin/songs/SongPanel';
import { mergeSearchResults, type ListedSong, type SpotifySearchResult } from '../components/admin/songs/song-ui';
import { parseSearchOffset } from '../lib/spotify-token';

function print(msg: string) {
  console.log('[test-song-panel-categories] ' + msg);
}

const song: ListedSong = {
  name: 'carol', title: 'Carol', artist: 'Choir', album: null, albumArt: null, category: 'Classics', volume: null,
  durationSeconds: 100, mediaName: null, audioFile: null, audioStatus: 'ready',
};
const render = (categories: string[]) =>
  renderToStaticMarkup(createElement(SongPanel, { song, playlist: null, categories, normalVolume: null, onClose: () => {}, onChanged: async () => {} }));

print('Test 1: every suggested category is a visible button that fills the field (a native dropdown can be unreadable on the dark admin theme)');
const html = render(['Classics', 'Rock', 'Kids']);
for (const name of ['Classics', 'Rock', 'Kids']) {
  assert.ok(new RegExp(`<button[^>]*type="button"[^>]*>${name}</button>`).test(html), name);
}
assert.ok(!html.includes('<datalist') && !/\blist="/.test(html), 'no native datalist');

print('Test 2: the song\'s own category is marked as chosen');
assert.ok(/<button[^>]*aria-pressed="true"[^>]*>Classics</.test(html));
assert.ok(/<button[^>]*aria-pressed="false"[^>]*>Rock</.test(html));

print('Test 3: with no suggestions the field still works');
assert.ok(render([]).includes('id="song-category"'));

print('Test 4: the volume slider shows the normal level, or the song\'s own level when it has one');
const renderVolume = (volume: number | null, normalVolume: number | null) =>
  renderToStaticMarkup(createElement(SongPanel, { song: { ...song, volume }, playlist: null, categories: [], normalVolume, onClose: () => {}, onChanged: async () => {} }));
assert.ok(/id="song-volume"[^>]*value="80"/.test(renderVolume(null, 80)) || /value="80"[^>]*id="song-volume"|id="song-volume"[^>]*value="80"/.test(renderVolume(null, 80)));
assert.ok(renderVolume(null, 80).includes('Normal: 80'));
assert.ok(renderVolume(35, 80).includes('Own level: 35'));
assert.ok(renderVolume(null, null).includes('Normal level not set'));

print('Test 5: "Show more results" adds the next page after the ones shown, without listing a song twice');
const hit = (id: string): SpotifySearchResult => ({ id, name: id, artist: 'A', album: 'B', albumArt: '', spotifyUri: 'spotify:track:' + id, previewUrl: null });
assert.deepStrictEqual(mergeSearchResults([hit('1'), hit('2')], [hit('3'), hit('4')]).map((r) => r.id), ['1', '2', '3', '4']);
assert.deepStrictEqual(mergeSearchResults([hit('1'), hit('2')], [hit('2'), hit('3')]).map((r) => r.id), ['1', '2', '3'], 'a repeat is skipped');
assert.deepStrictEqual(mergeSearchResults([hit('1')], []).map((r) => r.id), ['1']);

print('Test 6: the offset a search may ask Spotify for');
assert.strictEqual(parseSearchOffset(null, 8), 0, 'no offset = first page');
assert.strictEqual(parseSearchOffset('', 8), 0);
assert.strictEqual(parseSearchOffset('16', 8), 16);
assert.strictEqual(parseSearchOffset('992', 8), 992, 'offset + limit may reach 1000');
for (const bad of ['993', '1000', '-1', '1.5', 'abc', '8 ', '99999', '1e2']) assert.strictEqual(parseSearchOffset(bad, 8), null, bad);

print('All tests passed');

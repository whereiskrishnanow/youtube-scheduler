// Checks the rules that decide what gets sent to YouTube.  node test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const page = readFileSync(new URL('upload.html', import.meta.url), 'utf8')
const rules = page.split('/* rules:start */')[1].split('/* rules:end */')[0]
const { check, metadata } = new Function(rules + '; return { check, metadata }')()

const files = new Map([['v', { size: 9 }], ['t', { size: 9 }], ['c', { size: 9 }]])
const job = extra => ({
  id: 'v', file: 'a.mp4', title: 'Shhh', description: '', tags: '', categoryId: '1', playlists: [], thumbnail: null, privacy: 'schedule',
  publishAt: new Date(Date.now() + 864e5).toISOString(), notify: true, kids: 'no', synthetic: false, paid: false, partner: '', language: '',
  audioLanguage: '', license: 'youtube', embeddable: true, stats: true, recordingDate: '', place: '', latitude: '', longitude: '', captions: [], translations: [], ...extra,
})

assert.deepEqual(check(job(), files), [])
assert.deepEqual(check(job({ tags: Array(50).fill('abcdefghi').join() }), files), [])
for (const bad of [
  { title: ' ' }, { title: 'a<b' }, { title: 'x'.repeat(101) }, { kids: '' }, { publishAt: '' }, { publishAt: '2026-01-01T00:00:00.000Z' },
  { tags: Array(51).fill('abcdefghi').join() }, { latitude: '5' }, { latitude: 'x', longitude: '1' }, { latitude: '91', longitude: '1' },
  { thumbnail: { key: 'gone', file: 't.png' } }, { id: 'gone' }, { captions: [{ key: 'c', file: 'a.srt', language: '', name: '' }] },
  { translations: [{ language: 'te', title: 'T', description: '' }] },
]) assert.equal(check(job(bad), files).length, 1, JSON.stringify(bad))

const plain = metadata(job())
assert.equal(plain.status.privacyStatus, 'private') // YouTube only accepts a publish time on a private video
assert.ok(plain.status.publishAt)
assert.deepEqual(Object.keys(plain), ['snippet', 'status', 'paidProductPlacementDetails'])
const now = metadata(job({ privacy: 'unlisted' }))
assert.deepEqual([now.status.privacyStatus, now.status.publishAt], ['unlisted', undefined])
const full = metadata(job({ kids: 'yes', tags: 'a, b c,\n', partner: '@x', place: 'Hyderabad', latitude: '17.4', longitude: '78.5', recordingDate: '2026-12-01', language: 'en', translations: [{ language: 'te', title: ' T ', description: 'D' }] }))
assert.equal(full.status.selfDeclaredMadeForKids, true)
assert.deepEqual(full.snippet.tags, ['a', 'b c'])
assert.deepEqual(full.brandPartner, { channelHandle: '@x' })
assert.deepEqual(full.localizations, { te: { title: 'T', description: 'D' } })
assert.deepEqual(full.recordingDetails, { recordingDate: '2026-12-01T00:00:00Z', locationDescription: 'Hyderabad', location: { latitude: 17.4, longitude: 78.5 } })
console.log('ok')

const { tidy } = new Function(rules + '; return { tidy }')()
const written = tidy({ titles: ['A <b>', 'A b', ' ', 'x'.repeat(120)], description: ' Hi <3 ', tags: ['#toys', 'toys', 'soft, toys', ...Array(80).fill().map((_, i) => 'long tag ' + i)], category: 'Music', moments: ['01:05', '0:07', 'soon'] }, [['10', 'Music']])
assert.deepEqual(written.titles, ['A b', 'x'.repeat(100)])
assert.deepEqual([written.description, written.categoryId, written.moments], ['Hi 3', '10', [65, 7]])
assert.ok(written.tags.startsWith('toys, soft toys, long tag 0'))
assert.deepEqual(check(job({ tags: written.tags, title: written.titles[1], description: written.description }), files), []) // what the AI writes always passes
assert.throws(() => tidy({ titles: [] }, []))
console.log('ok')

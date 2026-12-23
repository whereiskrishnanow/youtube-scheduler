// Runs the real agent against a pretend Google.  node agent.test.mjs
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { pretend } from './pretend-google.mjs'

const MIN = 6e4, HOUR = 60 * MIN, DAY = 24 * HOUR, ZONE = 'Asia/Kolkata'
const same = (a, b, why) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b, why) // values from the agent's own world
const plan = { folder: 'rootfolder1', zone: ZONE, days: [0, 1, 2, 3, 4, 5, 6], times: ['18:00'], kids: true }
const local = at => new Date(at).toLocaleString('sv', { timeZone: ZONE }).slice(0, 16)
const world = (o, settings) => { const g = pretend(o); g.folder('rootfolder1', 'Uploads'); g.begin = extra => g.ask({ do: 'setup', settings: { ...plan, ...settings }, ...extra }); return g }
const video = (g, id, name, size = 300000, parent) => g.file(id, name, 'video/mp4', randomBytes(size), parent)
const doc = (g, id, name, text, parent) => g.file(id, name, 'application/vnd.google-apps.document', text, parent)
const get = (g, id) => g.ask({ do: 'state' }).videos.find(v => v.id === id)
const tests = {
  'the whole trip: picked up, uploaded piece by piece, scheduled, published'() {
    const g = world()
    const clip = randomBytes(256 * 1024 * 3 + 777)
    g.file('vid2', 'Ep 2.mp4', 'video/mp4', clip); doc(g, 'doc2', 'Ep 2', 'Title: Snow day\nDescription: Dom rolls.\n\nBerry laughs: a lot.\nTags: snow, plush toys\nCategory: Film & Animation')
    video(g, 'vid10', 'Ep 10.mp4'); g.file('doc10', 'Ep 10.txt', 'text/plain', 'Title: Goodnight\nDescription: Zzz')
    g.file('pic2', 'Ep 2.png', 'image/png', 'png')
    assert.equal(g.ask({ do: 'hello' }).channel.title, 'Dom & Berry')
    assert.equal(g.begin().settings.folderName, 'Uploads')
    g.run(MIN)
    const [a, b] = [g.tube.get('yt1'), g.tube.get('yt2')]
    assert.ok(a.bytes.equals(clip))
    same(a.snippet, { title: 'Snow day', description: 'Dom rolls.\n\nBerry laughs: a lot.', tags: ['snow', 'plush toys'], categoryId: '1' })
    same([a.status.privacyStatus, a.status.selfDeclaredMadeForKids, a.thumbnails, b.snippet.title, b.thumbnails], ['private', true, 1, 'Goodnight', 0])
    assert.deepEqual([local(a.status.publishAt), local(b.status.publishAt)], ['2026-12-24 18:00', '2026-12-25 18:00'])
    assert.equal(get(g, 'vid2').stage, 'scheduled')
    g.run(DAY)
    same([a.status.privacyStatus, get(g, 'vid2').live, b.status.privacyStatus], ['public', 'live', 'private'])
    g.run(3 * DAY)
    assert.equal(g.tube.size, 2)
    assert.ok(g.triggers.length <= 2)
  },
  'content that arrives later, changes later, or is missing'() {
    const g = world()
    video(g, 'vid1', 'a.mp4'); g.begin(); g.run(MIN)
    assert.match(get(g, 'vid1').problem, /found no content/)
    assert.equal(g.sessions.size, 0)
    doc(g, 'doc1', 'a', 'Title: One\nDescription: x\nPublish: 30 Dec 2026, 7.30 pm'); g.run(10 * MIN)
    assert.equal(local(g.tube.get('yt1').status.publishAt), '2026-12-30 19:30')
    g.now += MIN; doc(g, 'doc1', 'a', 'Title: Uno\nDescription: y\nPublish: 31 Dec 2026, 7.30 pm'); g.run(10 * MIN)
    same([g.tube.get('yt1').snippet.title, local(g.tube.get('yt1').status.publishAt), g.tube.size], ['Uno', '2026-12-31 19:30', 1])
    g.now += MIN; doc(g, 'doc1', 'a', 'Title: Uno\nPublish: someday'); g.run(10 * MIN) // the old time must not stay on YouTube
    assert.equal(g.tube.get('yt1').status.publishAt, undefined)
    assert.match(get(g, 'vid1').problem, /someday/)
    video(g, 'vid2', 'b.mp4'); g.run(10 * MIN); g.files.delete('vid2'); g.run(10 * MIN)
    assert.equal(get(g, 'vid2'), undefined)
    video(g, 'vid3', 'c.mp4'); g.file('w', 'c.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'x'); g.run(10 * MIN)
    assert.match(get(g, 'vid3').problem, /c\.docx/)
  },
  'one sheet, one document or one folder per video'() {
    const g = world()
    video(g, 'v1', 'ep1.mp4'); video(g, 'v2', 'ep2.mp4'); video(g, 'v3', 'ep3.mp4')
    g.file('sheet', 'Calendar', 'application/vnd.google-apps.spreadsheet', 'Video,Title,Description,Publish date\nep2.mp4,"Two, too",Hi,2027-01-05 09:00\nep1,One,Hello,')
    doc(g, 'docs', 'All texts', 'File: ep3.mp4\nTitle: Three\nDescription: Third\nFile: ep9.mp4\nTitle: Nine')
    g.folder('fold4', 'Four', 'rootfolder1'); video(g, 'v4', 'final cut.mov', 9000, 'fold4'); doc(g, 'd4', 'notes', 'Title: Four', 'fold4'); g.file('p4', 'cover.jpg', 'image/jpeg', 'x', 'fold4')
    g.begin(); g.run(MIN)
    same(['v1', 'v2', 'v3', 'v4'].map(id => get(g, id).title), ['One', 'Two, too', 'Three', 'Four'])
    assert.equal(local(get(g, 'v2').at), '2027-01-05 09:00')
    assert.equal(get(g, 'v4').image, 'p4')
  },
  'documents without labels go to the AI, word for word, or are read plainly without it'() {
    const g = world()
    video(g, 'v1', 'a.mp4'); doc(g, 'd1', 'a', 'Picnic!\nThey eat <cake>.'); g.begin(); g.run(MIN)
    same([get(g, 'v1').title, get(g, 'v1').description], ['Picnic!', 'They eat cake.'])
    g.ask({ do: 'setup', settings: {}, aiKey: 'k' })
    let asked = ''
    g.gemini = p => { asked = p; return 429 }
    video(g, 'v2', 'b.mp4'); doc(g, 'd2', 'b', 'my second one is called Zoo'); g.run(10 * MIN)
    assert.match(get(g, 'v2').problem, /resting/)
    g.gemini = () => ({ found: true, title: 'Zoo', description: '', tags: ['zoo'], category: 'Comedy', publish: '', kids: 'no' }); g.run(10 * MIN)
    same([get(g, 'v2').title, get(g, 'v2').category, get(g, 'v2').kids, get(g, 'v2').stage], ['Zoo', '23', false, 'scheduled'])
    assert.match(asked, /second one is called Zoo/)
  },
  'connections that break, scripts that are killed, uploads YouTube forgets'() {
    const g = world(), clip = randomBytes(256 * 1024 * 5)
    g.file('v1', 'a.mp4', 'video/mp4', clip); doc(g, 'd1', 'a', 'Title: A')
    let n = 0
    g.fail = (m, u) => u.host === 'pretend.upload' && ++n === 3 ? { throw: 'Address unavailable' } : null
    g.begin(); g.run(MIN)
    assert.equal(get(g, 'v1').stage, 'uploading')
    g.fail = () => null; g.dropLastReply = true; g.run(HOUR) // the very last answer is lost, though YouTube has it all
    assert.equal(g.tube.size, 1)
    assert.ok(g.tube.get('yt1').bytes.equals(clip))
    assert.equal(get(g, 'v1').stage, 'scheduled')
    g.file('v2', 'b.mp4', 'video/mp4', clip); doc(g, 'd2', 'b', 'Title: B')
    g.fail = (m, u) => u.host === 'pretend.upload' && g.sessions.get('s2').got.length > 3e5 ? { throw: 'x' } : null
    g.run(11 * MIN); g.fail = () => null; g.sessions.set('s2', undefined); g.run(HOUR)
    assert.equal(get(g, 'v2').stage, 'scheduled')
    assert.ok([...g.tube.values()].at(-1).bytes.equals(clip))
    g.box.save('busy', g.now); g.file('v3', 'c.mp4', 'video/mp4', 'x'); doc(g, 'd3', 'c', 'Title: C'); g.run(HOUR) // Google killed the last run
    assert.equal(get(g, 'v3').stage, 'scheduled')
  },
  'long uploads continue over several runs'() {
    const g = world({ piece: 256 * 1024 }); g.step = 2000
    const clip = randomBytes(256 * 1024 * 40)
    g.file('v1', 'a.mp4', 'video/mp4', clip); doc(g, 'd1', 'a', 'Title: A'); g.begin(); g.run(2 * HOUR); g.step = 0
    assert.ok(g.tube.get('yt1').bytes.equals(clip)); assert.equal(g.sessions.size, 1)
  },
  'limits: waits instead of giving up, and one bad video does not stop the rest'() {
    const g = world()
    for (const n of [1, 2, 3]) { video(g, 'v' + n, n + '.mp4'); doc(g, 'd' + n, String(n), 'Title: T' + n) }
    g.fail = (m, u) => u.pathname === '/upload/youtube/v3/videos' ? [400, 'uploadLimitExceeded'] : null
    g.begin(); g.run(8 * HOUR)
    same([g.tube.size, get(g, 'v1').stage, g.ask({ do: 'state' }).log.filter(l => /limit/.test(l.text)).length], [0, 'waiting', 1])
    g.fail = (m, u, o) => u.pathname === '/upload/youtube/v3/videos' && /T1/.test(o.payload) ? [400, 'invalidTitle', 'Bad title'] : null
    g.run(2 * HOUR)
    same([get(g, 'v1').stage, get(g, 'v1').problem, get(g, 'v2').stage, get(g, 'v3').stage], ['stuck', 'Bad title', 'scheduled', 'scheduled'])
    g.fail = (m, u) => u.pathname === '/drive/v3/files' ? [404, 'notFound'] : null; g.run(10 * MIN)
    assert.match(g.ask({ do: 'state' }).trouble, /Drive folder/); assert.ok(get(g, 'v2'))
  },
  'changing times: plan, own time, swap, hold, pause, and never near a release'() {
    const g = world()
    for (const n of [1, 2, 3]) { video(g, 'v' + n, n + '.mp4'); doc(g, 'd' + n, String(n), 'Title: T' + n) }
    g.begin(); g.run(MIN)
    const times = () => ['v1', 'v2', 'v3'].map(id => { const at = get(g, id).at; return at && local(at) }), onTube = () => ['yt1', 'yt2', 'yt3'].map(id => g.tube.get(id).status.publishAt || null).map(t => t && local(t))
    assert.deepEqual(times(), ['2026-12-24 18:00', '2026-12-25 18:00', '2026-12-26 18:00'])
    g.ask({ do: 'swap', first: 'v3', second: 'v1' }); g.run(MIN)
    assert.deepEqual(onTube(), ['2026-12-26 18:00', '2026-12-25 18:00', '2026-12-24 18:00'])
    g.ask({ do: 'edit', id: 'v2', fields: { hold: true } }); g.run(MIN)
    assert.equal(onTube()[1], null)
    g.ask({ do: 'edit', id: 'v2', fields: { hold: false } }); g.run(MIN)
    assert.equal(onTube()[1], '2026-12-25 18:00')
    const own = Date.parse('2026-12-28T04:00:00Z')
    g.ask({ do: 'edit', id: 'v1', fields: { at: own } })
    g.ask({ do: 'setup', settings: { times: ['09:00', '20:00'], days: [5] } }); g.run(MIN)
    assert.deepEqual(times(), ['2026-12-28 09:30', '2026-12-25 20:00', '2026-12-25 09:00'].map((t, i) => t)); assert.deepEqual(onTube(), times())
    assert.match(g.ask({ do: 'edit', id: 'v1', fields: { at: g.now } }).error, /10 minutes/)
    assert.match(g.ask({ do: 'edit', id: 'v1', fields: { title: 'x'.repeat(101) } }).error, /101/)
    g.ask({ do: 'setup', settings: { on: false } }); video(g, 'v4', '4.mp4'); doc(g, 'd4', '4', 'Title: T4'); g.run(HOUR)
    assert.equal(get(g, 'v4'), undefined)
    g.now = Date.parse('2026-12-25T03:29:00Z'); g.ask({ do: 'setup', settings: { on: true, times: ['21:00'] } }) // v3 goes out in a minute
    assert.equal(times()[2], '2026-12-25 09:00')
    g.ask({ do: 'edit', id: 'v3', fields: { description: 'new' } }); g.run(30 * MIN)
    assert.ok(['live', 'scheduled'].includes(get(g, 'v3').stage)); assert.equal(g.tube.get('yt3').updates > 0, true)
  },
  'a video that is out, or minutes from it, is never touched'() {
    const g = world()
    for (const n of [1, 2]) { video(g, 'v' + n, n + '.mp4'); doc(g, 'd' + n, String(n), 'Title: T' + n) }
    g.begin(); g.run(MIN)
    g.now = Date.parse('2026-12-24T12:27:00Z')
    assert.match(g.ask({ do: 'edit', id: 'v1', fields: { title: 'Late' } }).error, /right now/)
    g.tube.get('yt2').status = { privacyStatus: 'public' } // published early, by hand in Studio
    g.ask({ do: 'edit', id: 'v2', fields: { title: 'Late' } }); g.run(MIN)
    same([g.tube.get('yt2').status.privacyStatus, g.tube.get('yt2').snippet.title, get(g, 'v2').live], ['public', 'T2', 'live'])
    g.run(HOUR); assert.equal(get(g, 'v1').live, 'live')
  },
  'its own time passed: asks instead of publishing late'() {
    const g = world()
    video(g, 'v1', 'a.mp4'); doc(g, 'd1', 'a', 'Title: A\nPublish: 20 Dec 2026 6pm'); g.begin(); g.run(HOUR)
    assert.match(get(g, 'v1').problem, /passed/); assert.equal(g.tube.size, 0)
    g.ask({ do: 'edit', id: 'v1', fields: { at: null } }); g.run(HOUR)
    assert.equal(get(g, 'v1').stage, 'scheduled')
  },
  'talking to it'() {
    const g = world()
    for (const n of [1, 2, 3]) { video(g, 'v' + n, n + '.mp4'); doc(g, 'd' + n, String(n), 'Title: T' + n) }
    g.begin(); assert.match(g.ask({ do: 'say', text: 'hi' }).error, /Gemini key/)
    g.ask({ do: 'setup', settings: {}, aiKey: 'k' }); g.run(MIN)
    let asked; g.gemini = p => { asked = p; return { reply: 'Done.', actions: [{ do: 'plan', days: [1], times: ['10:00'] }, { do: 'hold', videos: [2] }, { do: 'edit', videos: [1], title: 'New' }] } }
    const got = g.ask({ do: 'say', text: 'only mondays at ten', before: [{ me: true, text: 'hello' }] })
    same([got.reply, got.settings.days, got.settings.times, get(g, 'v2').hold, get(g, 'v1').title], ['Done.', [1], ['10:00'], true, 'New'])
    assert.match(asked, /1\. "T1" .*Thu 2026-12-24 18:00/); assert.match(asked, /only mondays at ten/)
    g.gemini = () => ({ reply: 'Moved.', actions: [{ do: 'move', videos: [99], at: '2026-12-30 10:00' }] })
    assert.match(g.ask({ do: 'say', text: 'x' }).reply, /which video/)
    g.gemini = () => ({ reply: 'Ok', actions: [{ do: 'order', videos: [2] }] }); g.ask({ do: 'say', text: 'three first' })
    assert.ok(get(g, 'v3').at < get(g, 'v1').at)
  },
  'only the owner gets in, and nothing private leaves'() {
    const g = world(); g.begin({ aiKey: 'AIsecret' })
    assert.match(g.ask({ key: 'guess', do: 'state' }).error, /belong together/)
    assert.match(g.ask({ do: 'constructor' }).error, /older version/)
    assert.ok(!JSON.stringify(g.ask({ do: 'state' })).includes('AIsecret'))
    assert.match(g.ask({ do: 'setup', settings: { folder: "x' or '1" } }).error, /folder link/)
    g.file('other', 'tax.jpg', 'image/jpeg', 'x', 'elsewhere'); same(g.ask({ do: 'pics', ids: ['other'] }), { pics: {} })
    video(g, 'v1', 'a.mp4'); g.run(10 * MIN); assert.match(g.ask({ do: 'pics', ids: ['v1'] }).pics.v1, /^data:image\/jpeg;base64,/)
  },
  'long texts in any language fit in its memory'() {
    const g = world(), long = 'స్నేహం 🐶 '.repeat(500).trim()
    for (let n = 0; n < 12; n++) { video(g, 'v' + n, n + '.mp4', 10); doc(g, 'd' + n, String(n), `Title: T${n}\nDescription: ${long}`) }
    g.begin(); g.run(HOUR)
    assert.equal(g.tube.get('yt1').snippet.description, long); assert.equal(g.tube.size, 12)
    g.run(20 * DAY); assert.equal([...g.tube.values()].filter(v => v.status.privacyStatus === 'public').length, 12)
    assert.ok([...g.props].reduce((n, [k, v]) => n + k.length + v.length, 0) < 12000)
  },
  'dates as people write them'() {
    const { when } = pretend().box, now = Date.parse('2026-12-24T06:00:00Z'), s = { zone: ZONE, times: ['18:00'] }
    for (const [text, want] of Object.entries({
      '2026-12-25 18:00': '2026-12-25 18:00', '25 Dec 6pm': '2026-12-25 18:00', 'Dec 25, 2026 at 6:30 PM': '2026-12-25 18:30', '25/12/2026': '2026-12-25 18:00', '25th of December 2026, 9.05 a.m.': '2026-12-25 09:05',
      'Friday 1 January 2027 at 12am': '2027-01-01 00:00', '5 Jan 07:15': '2027-01-05 07:15', '03/01/27 12 pm': '2027-01-03 12:00',
    })) assert.equal(local(when(text, s, now)), want, text)
    for (const text of ['someday', '30 Feb 2027', '6pm', '2026-12-25 25:00', '']) assert.equal(when(text, s, now), null, text)
    assert.equal(local(when('12/25/2026 6pm', { ...s, zone: 'America/New_York' }, now)), '2026-12-26 04:30')
  },
  'names that look alike are not mixed up'() {
    const { match } = pretend().box, f = (id, name, type, folder = 'r') => ({ id, name, type, folder, size: 1 }), V = 'video/mp4', D = 'application/vnd.google-apps.document'
    const got = Object.fromEntries(match([f('1', 'ep 1.mp4', V), f('2', 'ep 1 part 2.mp4', V), f('10', 'ep 10.mp4', V), f('a', 'EP-1 description', D), f('b', 'ep_1_part_2.txt', 'text/plain'), f('c', 'content for ep 10', D, 'texts'), f('s', 'ep 10.vtt', 'text/vtt')]).map(v => [v.id, v.docs.map(d => d.id).join()]))
    assert.deepEqual(got, { 1: 'a', 2: 'b', 10: 'c' })
  },
}
let bad = 0
for (const [name, test] of Object.entries(tests)) try { test(); console.log('ok  ', name) } catch (e) { bad++; console.log('FAIL', name, '\n    ', (e.stack || e).split('\n').slice(0, 9).join('\n     ')) }
process.exit(bad ? 1 : 0)

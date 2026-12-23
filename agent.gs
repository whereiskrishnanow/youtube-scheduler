// The agent. It lives in your own Google account and wakes up by itself every 10 minutes: it looks in one
// Drive folder, reads the content of each video, uploads the video to YouTube and sets its publish time.
// Its remote control is https://whereiskrishnanow.github.io/youtube-scheduler/

const KEY = '' // filled in by the page when you copy this code. Only someone who has it can talk to the agent.
const VERSION = 1

const DRIVE = 'https://www.googleapis.com/drive/v3/files'
const TUBE = 'https://www.googleapis.com/youtube/v3/'
const TUBE_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/'
const AI = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent'
const PIECE = 20 * 1024 * 1024 // YouTube wants multiples of 256 KB, and one Apps Script request holds 50 MB at most
const MINUTE = 60e3
const WORK = 4.5 * MINUTE // Google stops a script after 6 minutes, and one more piece has to fit
const LEAD = 30 * MINUTE // time to upload before the earliest slot
const CATEGORIES = {
  1: 'Film & Animation', 2: 'Autos & Vehicles', 10: 'Music', 15: 'Pets & Animals', 17: 'Sports', 19: 'Travel & Events', 20: 'Gaming',
  22: 'People & Blogs', 23: 'Comedy', 24: 'Entertainment', 25: 'News & Politics', 26: 'Howto & Style', 27: 'Education', 28: 'Science & Technology',
}
const FULL = ['quotaExceeded', 'dailyLimitExceeded', 'uploadLimitExceeded'] // nothing to do but wait for hours
const BRIEF = ['rateLimitExceeded', 'userRateLimitExceeded', 'backendError'] // asked too fast, fine again in a minute

// ---------- what the page can ask for

const ACTIONS = {
  hello() {
    const got = tube('GET', 'channels', { part: 'snippet', mine: true }).items
    if (!got || !got.length) throw Error("This Google account has no YouTube channel. Set the agent up again with the account that owns your channel.")
    save('channel', { id: got[0].id, title: got[0].snippet.title, picture: got[0].snippet.thumbnails.default.url })
    return view()
  },
  state: () => view(),
  setup(ask) {
    const s = settings(ask.settings, load('settings', {}))
    const folder = google('GET', url(`${DRIVE}/${s.folder}`, { fields: 'id,name,mimeType', supportsAllDrives: true }), {}, "I can't open that folder. Check that the link is right and that this Google account can see it.")
    if (folder.mimeType !== 'application/vnd.google-apps.folder') throw Error('That link is for a file. I need the link of the folder that holds your videos.')
    s.folderName = folder.name
    if (ask.aiKey) save('aiKey', String(ask.aiKey).trim())
    keep(s)
    wake()
    soon()
    return view()
  },
  look() {
    const s = load('settings')
    if (s && begin()) try { scan(s, Date.now() + 40e3) } finally { save('busy', 0) }
    soon()
    return view()
  },
  edit(ask) { edit(ask.id, ask.fields); soon(); return view() },
  swap(ask) { order([ask.first, ask.second]); soon(); return view() },
  say(ask) { const reply = talk(String(ask.text).slice(0, 2000), ask.before || []); soon(); return { ...view(), reply } },
  pics: ask => ({ pics: pictures(ask.ids) }),
}

function doPost(e) {
  let out
  try {
    const ask = JSON.parse(e.postData.contents)
    if (!KEY || ask.key !== KEY) throw Error("This page and your agent don't belong together. Connect them again.")
    if (!Object.keys(ACTIONS).includes(ask.do)) throw Error('Your agent is an older version. Set it up again to update it.')
    out = ACTIONS[ask.do](ask)
  } catch (err) { out = { error: err.message } }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON)
}
function doGet() { return ContentService.createTextOutput("Your agent is ready. Copy this page's address and paste it into YouTube Scheduler.") }

// ---------- waking up

function tick() {
  if (!begin()) return
  const until = Date.now() + WORK
  try {
    const s = load('settings')
    if (!s || !s.on) return
    scan(s, until)
    confirmLive()
    const free = () => Date.now() < until && Date.now() > load('rest', 0) && load('settings').on
    for (const v of videos()) if (v.yt && v.dirty && !v.live && !(v.fails > 5) && free()) attempt(v, () => settle(v.id))
    let next
    while (free() && (next = waiting()[0])) attempt(next, () => upload(next.id, until))
    if (Date.now() >= until && waiting().length) soon()
    save('trouble', null)
  } catch (err) { save('trouble', err.message) } finally { save('busy', 0); save('ran', Date.now()) }
}
function tickSoon() {
  for (const t of ScriptApp.getProjectTriggers()) if (t.getHandlerFunction() === 'tickSoon') ScriptApp.deleteTrigger(t)
  tick()
}
const timer = name => ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === name)
function wake() { if (!timer('tick')) ScriptApp.newTrigger('tick').timeBased().everyMinutes(10).create() }
function soon() { if (!timer('tickSoon')) ScriptApp.newTrigger('tickSoon').timeBased().after(1000).create() }

const busy = () => Date.now() - load('busy', 0) < 7 * MINUTE
const begin = () => locked(() => { if (busy()) return false; save('busy', Date.now()); return true })
const waiting = () => videos().filter(v => !v.yt && !v.live && !v.hold && !v.problem && v.at)

// One video in trouble must not stop the others.
function attempt(v, work) {
  try { work() } catch (err) {
    if (err.full) {
      save('rest', Date.now() + 3 * 60 * MINUTE)
      return note("YouTube's upload limit is reached for now. I'll try again in three hours.")
    }
    const fails = err.final ? 99 : (v.fails || 0) + 1
    change(v.id, { fails, ...(fails > 5 ? { problem: err.message } : {}) })
    if (fails > 5) note(`I couldn't finish "${v.title}". ${err.message}`)
    else save('rest', Date.now() + 2 * MINUTE) // most likely a hiccup, so the next wake-up goes on where this one stopped
  }
}

// ---------- memory

const props = () => PropertiesService.getScriptProperties()
// One property holds 9 KB at most, so long values are split over several: "3|first part", then k~1 and k~2.
function save(k, v) {
  const parts = JSON.stringify(v).match(/[\s\S]{1,2000}/gu), before = parseInt(props().getProperty(k)) || 0
  const all = { [k]: parts.length + '|' + parts[0] }
  parts.slice(1).forEach((p, i) => { all[`${k}~${i + 1}`] = p })
  props().setProperties(all)
  for (let i = parts.length; i < before; i++) props().deleteProperty(`${k}~${i}`)
}
function unpack(all, k) {
  if (!all[k]) return null
  const cut = all[k].indexOf('|')
  let text = all[k].slice(cut + 1)
  for (let i = 1; i < Number(all[k].slice(0, cut)); i++) text += all[`${k}~${i}`]
  return JSON.parse(text)
}
function load(k, blank = null) {
  const first = props().getProperty(k), all = { [k]: first }
  for (let i = 1; i < parseInt(first); i++) all[`${k}~${i}`] = props().getProperty(`${k}~${i}`)
  const v = unpack(all, k)
  return v === null ? blank : v
}
function videos(all = props().getProperties()) {
  return Object.keys(all).filter(k => /^v:[^~]+$/.test(k)).map(k => unpack(all, k)).sort((a, b) => (a.at || Infinity) - (b.at || Infinity) || byName(a, b))
}
const byName = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })
function locked(work) {
  const lock = LockService.getScriptLock()
  lock.waitLock(20000)
  try { return work() } finally { lock.releaseLock() }
}
function change(id, fields) { return locked(() => { const v = { ...load('v:' + id), ...fields }; save('v:' + id, v); return v }) }
function forget(id) { locked(() => { for (const k of props().getKeys()) if (k === 'v:' + id || k.startsWith(`v:${id}~`)) props().deleteProperty(k) }) }
function note(text) { locked(() => { const log = load('log', []); if (!log.length || log[0].text !== text) save('log', [{ at: Date.now(), text }, ...log].slice(0, 25)) }) }

function view() {
  const memory = props().getProperties(), get = k => unpack(memory, k), all = videos(memory), live = all.filter(v => v.live).slice(-30)
  return {
    version: VERSION, channel: get('channel'), settings: get('settings'), ai: Boolean(get('aiKey')), busy: Date.now() - get('busy') < 7 * MINUTE, ran: get('ran'), rest: get('rest') || 0, trouble: get('trouble'), log: get('log') || [],
    videos: [...all.filter(v => !v.live), ...live].map(({ session, stamp, docs, ...v }) => ({ ...v, stage: stage(v) })),
  }
}
function stage(v) {
  if (v.live) return v.live
  if (v.problem) return 'stuck'
  if (v.hold) return 'held'
  if (!v.yt) return v.sent ? 'uploading' : 'waiting'
  return v.dirty ? 'changing' : 'scheduled'
}

// ---------- talking to Google

const url = (base, params) => base + '?' + Object.keys(params).filter(k => params[k] !== '' && params[k] != null).map(k => `${k}=${encodeURIComponent(params[k])}`).join('&')
const token = () => ({ Authorization: 'Bearer ' + ScriptApp.getOAuthToken() })
const header = (r, name) => { const all = r.getHeaders(), k = Object.keys(all).find(k => k.toLowerCase() === name); return k && all[k] }

function refusal(r, message) {
  let e = {}
  try { e = [].concat(JSON.parse(r.getContentText()))[0].error } catch (_) {}
  const reason = ((e.errors || [])[0] || {}).reason
  const err = Error(message || e.message || `Google answered with error ${r.getResponseCode()}.`)
  err.full = FULL.includes(reason)
  err.final = !err.full && !BRIEF.includes(reason) && [400, 403, 404].includes(r.getResponseCode())
  return err
}
function send(method, address, { body, raw, type, headers } = {}) {
  return UrlFetchApp.fetch(address, {
    method, muteHttpExceptions: true, headers: { ...token(), ...headers },
    ...(body && { contentType: 'application/json', payload: JSON.stringify(body) }), ...(raw && { contentType: type, payload: raw }),
  })
}
function google(method, address, options, message) {
  const r = send(method, address, options)
  if (r.getResponseCode() >= 300) throw refusal(r, message)
  const text = r.getContentText()
  return text ? JSON.parse(text) : {}
}
const tube = (method, path, params, body) => google(method, url(TUBE + path, params), { body })

function think(prompt, schema) {
  const key = load('aiKey')
  if (!key) throw Error('I need a Gemini key for that. Add one in Settings.')
  const r = UrlFetchApp.fetch(AI, {
    method: 'POST', muteHttpExceptions: true, contentType: 'application/json', headers: { 'x-goog-api-key': key },
    payload: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema }, store: false }),
  })
  const code = r.getResponseCode()
  if (code !== 200) {
    const err = Error(code === 429 ? "The AI's free limit is used up for now. Try again in a few minutes." : code >= 500 ? "Google's AI is busy. Try again in a minute." : "Google's AI refused the key. Paste it again in Settings.")
    err.later = true
    throw err
  }
  const answer = (JSON.parse(r.getContentText()).candidates || [])[0]
  try { return JSON.parse(answer.content.parts.filter(p => !p.thought).map(p => p.text || '').join('')) } catch (_) {
    const err = Error("The AI didn't give a usable answer. Try again.")
    err.later = true
    throw err
  }
}

// ---------- finding videos in Drive

function look(root) {
  const files = []
  let level = [root]
  for (let depth = 0; level.length && depth < 4; depth++) {
    const deeper = []
    for (let i = 0; i < level.length; i += 30) {
      const q = `(${level.slice(i, i + 30).map(id => `'${id}' in parents`).join(' or ')}) and trashed=false`
      let pageToken = ''
      do {
        const got = google('GET', url(DRIVE, { q, pageSize: 1000, pageToken, fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,parents)', supportsAllDrives: true, includeItemsFromAllDrives: true }), {}, "I can't open your Drive folder any more. Check that it still exists.")
        for (const f of got.files) {
          if (f.mimeType === 'application/vnd.google-apps.folder') deeper.push(f.id)
          else files.push({ id: f.id, name: f.name, type: f.mimeType, size: Number(f.size) || 0, changed: f.modifiedTime, folder: f.parents[0] })
        }
        pageToken = got.nextPageToken
      } while (pageToken)
    }
    level = deeper
  }
  return files
}

/* rules:start */
const stem = name => name.replace(/\.[a-z][a-z0-9]{1,4}$/i, '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
const isDoc = f => /^text\/|google-apps\.(document|spreadsheet)$/.test(f.type) && !/\.(srt|vtt|sbv)$/i.test(f.name)
const isLocked = f => /pdf$|msword|wordprocessingml|ms-excel|spreadsheetml/.test(f.type) // files only their own app can read

// Which documents and which picture belong to which video: by name first, then by sharing a folder with a single video.
function match(files) {
  const clips = files.filter(f => f.type.startsWith('video/') && f.size)
  const fits = (f, v) => { const a = stem(f.name), b = stem(v.name); return a === b || a.startsWith(b + ' ') || a.endsWith(' ' + b) }
  const owner = f => {
    const named = clips.filter(v => fits(f, v)).sort((a, b) => stem(b.name).length - stem(a.name).length || (b.folder === f.folder) - (a.folder === f.folder))
    if (named.length) return named[0].id
    const near = clips.filter(v => v.folder === f.folder)
    return near.length === 1 ? near[0].id : ''
  }
  const others = files.filter(f => !f.type.startsWith('video/')).map(f => ({ ...f, owner: owner(f) }))
  return clips.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })).map(v => {
    const mine = others.filter(f => f.owner === v.id), images = mine.filter(f => f.type.startsWith('image/'))
    const own = mine.filter(isDoc)
    return {
      ...v, docs: own.length ? own : others.filter(f => !f.owner && isDoc(f)).slice(0, 5), shared: !own.length,
      image: (images.find(f => /thumb/i.test(f.name)) || images[0] || {}).id || '', locked: (mine.find(isLocked) || {}).name || '',
    }
  })
}

const LABEL = /^[\s*_#>•-]*(file ?name|file|(?:video )?title|description|caption|tags|keywords|category|(?:publish|scheduled?)(?: (?:date|time|at|on|for|and|&))*|made for kids|kids)[\s*_]*[:：][\s*_]*(.*)$/i
const FIELD = { file: 'file', titl: 'title', vide: 'title', desc: 'description', capt: 'description', tags: 'tags', keyw: 'tags', cate: 'category', publ: 'publish', sche: 'publish', made: 'kids', kids: 'kids' }

// "Title: ... Description: ... Tags: ..." as written, one block per video. A "File:" line starts the next block.
function blocks(text) {
  const out = [{}]
  let field = ''
  for (const line of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(LABEL)
    if (m) {
      field = FIELD[m[1].slice(0, 4).toLowerCase()]
      if (field === 'file' && Object.keys(out[out.length - 1]).length) out.push({})
      out[out.length - 1][field] = m[2]
    } else if (field) out[out.length - 1][field] += '\n' + line
  }
  return out.map(b => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.trim()]))).filter(b => b.title)
}
// The same from a sheet: one row per video, with the labels as column names.
function rows(table) {
  const names = (table[0] || []).map(c => { if (/^(video|name)$/i.test(c)) return 'file'; const m = (String(c) + ':').match(LABEL); return m && FIELD[m[1].slice(0, 4).toLowerCase()] })
  return table.slice(1).map(r => Object.fromEntries(r.map((c, i) => [names[i], String(c).trim()]).filter(([k, c]) => k && c))).filter(b => b.title)
}
// In a document about several videos, only the block that names this one counts.
const pickBlock = (all, name, shared) => all.find(b => b.file && stem(b.file) === stem(name)) || all.find(b => stem(b.title) === stem(name)) || (shared ? undefined : all[0])

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
// "25 Dec 6pm", "2026-12-25 18:00", "Dec 25, 2026 at 6:30 pm" as a time in the owner's time zone. null if it isn't one.
function when(text, s, now) {
  let t = String(text), clock = s.times[0]
  const c = t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?m\b\.?|\b(\d{1,2}):(\d{2})/i)
  if (c) {
    const h = c[3] ? Number(c[1]) % 12 + (/p/i.test(c[3]) ? 12 : 0) : Number(c[4])
    clock = `${String(h).padStart(2, '0')}:${c[2] || c[5] || '00'}`
    t = t.replace(c[0], ' ')
  }
  let y, m, d, g
  if ((g = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/))) [y, m, d] = [g[1], g[2], g[3]]
  else if ((g = t.match(/(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}|\d{2}))?/))) [y, m, d] = s.zone.startsWith('America/') ? [g[3], g[1], g[2]] : [g[3], g[2], g[1]]
  else if ((g = t.match(/(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3,})\.?,?\s*(\d{4})?/i)) && MONTHS.includes(g[2].slice(0, 3).toLowerCase())) [y, m, d] = [g[3], MONTHS.indexOf(g[2].slice(0, 3).toLowerCase()) + 1, g[1]]
  else if ((g = t.match(/([a-z]{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?/i)) && MONTHS.includes(g[1].slice(0, 3).toLowerCase())) [y, m, d] = [g[3], MONTHS.indexOf(g[1].slice(0, 3).toLowerCase()) + 1, g[2]]
  else return null
  if (y && y.length === 2) y = '20' + y
  const on = year => { const iso = `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, day = new Date(iso + 'T12:00Z'); return !isNaN(day) && day.toISOString().startsWith(iso) && /^([01]\d|2[0-3]):[0-5]\d$/.test(clock) ? instant(iso, clock, s.zone) : null }
  if (y) return on(y)
  const year = new Date(now).getUTCFullYear(), first = on(year)
  return first && first < now ? on(year + 1) : first
}

const tagSize = tags => tags.reduce((n, t) => n + [...t].length + 1 + (t.includes(' ') ? 2 : 0), -1)
const clean = text => String(text || '').replace(/[<>]/g, '').trim()
// What a document says, turned into what YouTube accepts. Anything that needs a decision becomes a problem to show.
function content(raw, s, now) {
  const tags = []
  for (const t of (Array.isArray(raw.tags) ? raw.tags : String(raw.tags || '').split(/[,\n]|\s(?=#)/)).map(t => clean(t).replace(/[#"]/g, '').trim()))
    if (t && !tags.includes(t) && tagSize([...tags, t]) <= 500) tags.push(t)
  const v = { title: clean(raw.title), description: clean(raw.description), tags, problem: '' }
  const category = Object.keys(CATEGORIES).find(id => stem(CATEGORIES[id]) === stem(String(raw.category || '')))
  if (category) v.category = category
  if (/^(y|true)/i.test(raw.kids)) v.kids = true
  if (/^(n|false)/i.test(raw.kids)) v.kids = false
  if (raw.publish) {
    const at = when(raw.publish, s, now)
    if (at) Object.assign(v, { at, own: true })
    else v.problem = `I can't read the publish time "${String(raw.publish).slice(0, 60)}". Pick one here.`
  }
  v.problem = v.problem || wrong(v)
  return v
}
function wrong(v) {
  if (!v.title) return 'It needs a title.'
  if ([...v.title].length > 100) return `The title has ${[...v.title].length} characters, and YouTube allows 100.`
  if ([...v.description].length > 5000) return 'The description is longer than the 5,000 characters YouTube allows.'
  return ''
}

const instant = (day, clock, zone) => Utilities.parseDate(`${day} ${clock}`, zone, 'yyyy-MM-dd HH:mm').getTime()
// The next free times in the posting plan.
function slots(s, taken, count, from) {
  const out = [], first = Date.parse(Utilities.formatDate(new Date(from), s.zone, 'yyyy-MM-dd') + 'T12:00Z')
  for (let i = 0; i < 1500 && out.length < count; i++) {
    const day = new Date(first + i * 864e5)
    if (!s.days.includes(day.getUTCDay())) continue
    for (const clock of [...s.times].sort()) {
      const at = instant(day.toISOString().slice(0, 10), clock, s.zone)
      if (at > from && !taken.includes(at) && out.length < count) out.push(at)
    }
  }
  return out
}
// Gives a time to every video that has none, or that missed its own. Returns only what changed.
function place(list, s, now, fresh) {
  const open = list.filter(v => !v.live && !v.hold && !v.problem)
  const missed = v => v.at && v.at < now + 5 * MINUTE && (!v.yt || v.dirty)
  const late = open.filter(v => v.own && missed(v)).map(v => ({ id: v.id, at: null, own: false, problem: 'Its publish time passed before it was on YouTube. Pick a new one.' }))
  const settled = v => v.yt && !v.dirty && v.at < now + LEAD
  const flow = open.filter(v => !v.own && (!v.at || missed(v) || (fresh && !settled(v))))
  const taken = list.filter(v => !v.live && v.at && !flow.includes(v)).map(v => v.at)
  const free = slots(s, taken, flow.length, now + LEAD)
  return [...late, ...flow.map((v, i) => ({ id: v.id, at: free[i] || null })).filter((c, i) => c.at !== flow[i].at)]
}
/* rules:end */

function settings(from, old) {
  const s = { on: true, days: [1, 3, 5], times: ['18:00'], zone: 'Etc/UTC', kids: false, synthetic: false, category: '24', ...old, ...from }
  if (!/^[\w-]{10,}$/.test(s.folder || '')) throw Error("That doesn't look like a Drive folder link.")
  s.days = [...new Set(s.days.map(Number))].filter(d => d >= 0 && d < 7).sort()
  s.times = [...new Set(s.times)].filter(t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)).sort()
  if (!s.days.length || !s.times.length) throw Error('Pick at least one day and one time to post.')
  if (!CATEGORIES[s.category]) throw Error("YouTube doesn't have that category.")
  Utilities.formatDate(new Date(), s.zone, 'HH:mm')
  return s
}
// Saves the settings, and moves the waiting videos when the posting plan changed.
function keep(s) {
  const old = load('settings', {}), moved = ['days', 'times', 'zone'].some(k => JSON.stringify(old[k]) !== JSON.stringify(s[k]))
  save('settings', s)
  for (const v of videos()) if (!v.live && v.yt && (old.kids !== s.kids || old.synthetic !== s.synthetic || old.category !== s.category)) change(v.id, { dirty: true })
  if (moved) arrange(s, true)
}
const arrange = (s, fresh) => { for (const { id, ...c } of place(videos(), s, Date.now(), fresh)) change(id, { ...c, dirty: true }) }

const NOTHING = "I found no content for it. Add a document with the same name to the folder, or write it here."
function readDoc(f) {
  const type = /document$/.test(f.type) ? 'text/plain' : /spreadsheet$/.test(f.type) ? 'text/csv' : ''
  const r = send('GET', type ? url(`${DRIVE}/${f.id}/export`, { mimeType: type }) : url(`${DRIVE}/${f.id}`, { alt: 'media', supportsAllDrives: true }))
  if (r.getResponseCode() !== 200) throw refusal(r)
  return { name: f.name, text: r.getContentText().slice(0, 200000), table: type === 'text/csv' || /csv$/.test(f.type) }
}
function understand(m, docs, s) {
  const texts = docs.filter(d => d.text.trim())
  if (!texts.length) return { problem: m.locked ? `I can't read "${m.locked}". Open it in Google Docs and save it as a Google Doc.` : NOTHING }
  const found = pickBlock([].concat(...texts.map(d => d.table ? rows(Utilities.parseCsv(d.text)) : blocks(d.text))), m.name, m.shared)
  if (found) return content(found, s, Date.now())
  if (load('aiKey')) {
    const text = { type: 'string' }
    const raw = think(`Below are the documents a YouTube creator keeps next to their videos. Find the content meant for the video file "${m.name}".
Copy the creator's own words exactly: don't rewrite, shorten, translate or add anything. Leave a field empty if the documents don't give it.
- found: false if nothing in the documents is meant for this video.
- publish: the date and time it should go out, as "YYYY-MM-DD HH:MM", only if the documents say so.
- kids: "yes" or "no", only if the documents say whether it is made for kids.
Today is ${Utilities.formatDate(new Date(), s.zone, 'yyyy-MM-dd')}.

${texts.map(d => `<document name="${d.name}">\n${d.text.slice(0, 60000)}\n</document>`).join('\n')}`, {
      type: 'object', required: ['found', 'title', 'description', 'tags', 'category', 'publish', 'kids'],
      properties: { found: { type: 'boolean' }, title: text, description: text, tags: { type: 'array', items: text }, category: { type: 'string', enum: ['', ...Object.values(CATEGORIES)] }, publish: text, kids: { type: 'string', enum: ['', 'yes', 'no'] } },
    })
    return raw.found && raw.title ? content(raw, s, Date.now()) : { problem: NOTHING }
  }
  if (m.shared) return { problem: NOTHING }
  const [title, ...rest] = texts[0].text.replace(/^\uFEFF/, '').trim().split(/\r?\n/)
  return content({ title, description: rest.join('\n') }, s, Date.now())
}

function scan(s, until) {
  const known = Object.fromEntries(videos().map(v => [v.id, v])), found = match(look(s.folder)), texts = {}
  let aiRests = false
  for (const m of found) {
    const old = known[m.id], stamp = m.docs.map(d => d.id + d.changed).join() + m.locked
    if ((old && old.live) || Date.now() > until) continue
    if (old && old.size !== m.size && !old.yt) change(m.id, { size: m.size, session: '', sent: 0 }) // the file was replaced
    if (old && m.image && old.image !== m.image) change(m.id, { image: m.image, pictured: 0, dirty: Boolean(old.yt) || Boolean(old.dirty) })
    if (old && (old.stamp === stamp || old.edited)) continue
    const base = old ? {} : { id: m.id, name: m.name, size: m.size, type: m.type, image: m.image, title: '', description: '', tags: [] }
    let read
    try { read = aiRests ? null : understand(m, m.docs.map(d => texts[d.id] = texts[d.id] || readDoc(d)), s) } catch (err) {
      if (err.final) read = { problem: "I can't open its document. Check that this Google account can see it." }
      else if (err.later) aiRests = true
      else throw err
    }
    if (!read) { if (!old) change(m.id, { ...base, problem: "The AI that reads your documents is resting. I'll try again in a few minutes.", stamp: '' }); continue }
    change(m.id, { ...base, ...read, stamp, fails: 0, dirty: Boolean(old && old.yt) })
    if (!old) note(read.problem ? `I found "${m.name}", but it needs you.` : `I found "${read.title}".`)
    else if (!read.problem) note(`I read the new content for "${read.title}".`)
  }
  for (const v of Object.values(known)) if (!v.yt && !v.live && !found.some(m => m.id === v.id)) { forget(v.id); note(`"${v.title || v.name}" is no longer in the folder, so I dropped it.`) }
  arrange(s)
}

// ---------- putting videos on YouTube

function metadata(v, s) {
  return {
    snippet: { title: v.title, description: v.description, tags: v.tags, categoryId: v.category || s.category },
    status: {
      privacyStatus: 'private', license: 'youtube', embeddable: true, publicStatsViewable: true,
      selfDeclaredMadeForKids: v.kids === undefined ? s.kids : v.kids, containsSyntheticMedia: s.synthetic,
    },
  }
}

const put = (v, range, piece) => UrlFetchApp.fetch(v.session, { method: 'PUT', muteHttpExceptions: true, followRedirects: false, headers: { ...token(), 'Content-Range': range }, contentType: v.type, payload: piece || '' })

// Sent as private without a time, which settle() adds once it has arrived. So nothing can go public by accident,
// however long the upload takes or whatever changes meanwhile.
function upload(id, until) {
  let v = load('v:' + id), r
  if (v.session) r = put(v, `bytes */${v.size}`) // YouTube knows best how much it already has
  else {
    const start = send('POST', url(TUBE_UPLOAD + 'videos', { uploadType: 'resumable', part: 'snippet,status,paidProductPlacementDetails' }), {
      body: { ...metadata(v, load('settings')), paidProductPlacementDetails: { hasPaidProductPlacement: false } }, headers: { 'X-Upload-Content-Length': String(v.size), 'X-Upload-Content-Type': v.type },
    })
    if (start.getResponseCode() !== 200) throw refusal(start)
    v = change(id, { session: header(start, 'location'), sent: 0 })
  }
  for (;;) {
    const code = r ? r.getResponseCode() : 308
    if (code === 200 || code === 201) {
      change(id, { yt: JSON.parse(r.getContentText()).id, session: '', sent: v.size, landed: Date.now(), dirty: true, fails: 0 })
      return settle(id)
    }
    if (code === 404 || code === 410) { change(id, { session: '', sent: 0 }); throw Error('YouTube lost this upload, so I have to start it over.') }
    if (code !== 308) throw refusal(r)
    if (r) { const range = header(r, 'range'); v = change(id, { sent: range ? Number(range.split('-')[1]) + 1 : 0 }) }
    if (Date.now() > until || !load('settings').on || v.hold) return
    save('busy', Date.now())
    const to = Math.min(v.sent + PIECE, v.size) - 1
    const piece = send('GET', url(`${DRIVE}/${id}`, { alt: 'media', supportsAllDrives: true }), { headers: { Range: `bytes=${v.sent}-${to}` } })
    if (piece.getResponseCode() !== 206 && !(piece.getResponseCode() === 200 && to - v.sent + 1 === v.size)) throw refusal(piece, "I couldn't read the video from Drive.")
    r = put(v, `bytes ${v.sent}-${to}/${v.size}`, piece.getBlob())
  }
}

const onTube = ids => tube('GET', 'videos', { part: 'status', id: ids.join() }).items || []
const out = v => ({ id: v.id, name: v.name, title: v.title, yt: v.yt, at: v.at, image: v.image, live: v.live }) // all that is worth remembering

// Makes YouTube match what the agent knows: thumbnail, words, and publish time.
function settle(id) {
  const s = load('settings')
  arrange(s)
  const v = load('v:' + id), there = onTube([v.yt])[0]
  if (!there && Date.now() - v.landed < 60 * MINUTE) throw Error("YouTube doesn't show the video yet.")
  if (!there) return save('v:' + id, out({ ...v, live: 'gone' }))
  if (there.status.privacyStatus !== 'private') return save('v:' + id, out({ ...v, live: 'live' })) // never take a published video down
  if (v.image && !v.pictured) picture(v)
  const body = metadata(v, s)
  if (v.at && !v.hold && !v.problem) body.status.publishAt = new Date(v.at).toISOString()
  tube('PUT', 'videos', { part: 'snippet,status' }, { id: v.yt, ...body })
  locked(() => {
    const now = load('v:' + id), same = k => JSON.stringify(now[k]) === JSON.stringify(v[k])
    save('v:' + id, { ...now, fails: 0, dirty: !['title', 'description', 'tags', 'category', 'kids', 'at', 'hold', 'image'].every(same) }) // changed meanwhile: once more
  })
  if (body.status.publishAt) note(`"${v.title}" is on YouTube, set for ${Utilities.formatDate(new Date(v.at), s.zone, 'EEE d MMM, HH:mm')}.`)
}
function picture(v) {
  const file = send('GET', url(`${DRIVE}/${v.image}`, { alt: 'media', supportsAllDrives: true }))
  const r = file.getResponseCode() === 200 && send('POST', url(TUBE_UPLOAD + 'thumbnails/set', { videoId: v.yt }), { raw: file.getBlob(), type: header(file, 'content-type') || 'image/jpeg' })
  if (!r || r.getResponseCode() !== 200) note(`YouTube didn't take the thumbnail of "${v.title}".`)
  change(v.id, { pictured: 1 })
}
function confirmLive() {
  const due = videos().filter(v => v.yt && !v.live && !v.dirty && v.at && !v.hold && v.at < Date.now()).slice(0, 50)
  if (!due.length) return
  const there = Object.fromEntries(onTube(due.map(v => v.yt)).map(i => [i.id, i.status]))
  for (const v of due) {
    const is = there[v.yt]
    if (!is) save('v:' + v.id, out({ ...v, live: 'gone' }))
    else if (is.privacyStatus !== 'private') { save('v:' + v.id, out({ ...v, live: 'live' })); note(`"${v.title}" is live.`) }
    else if (['rejected', 'failed'].includes(is.uploadStatus)) change(v.id, { problem: 'YouTube refused this video. Open it in Studio to see why.' })
    else if (v.at < Date.now() - 60 * MINUTE) change(v.id, { problem: "It should be out by now, but YouTube still keeps it private. Check it in Studio." })
  }
}

// ---------- changing things

function edit(id, from) {
  const s = load('settings'), v = load('v:' + String(id))
  if (!v || v.live) throw Error("That video is already out, so change it in YouTube Studio.")
  if (v.yt && !v.problem && v.at && v.at < Date.now() + 5 * MINUTE) throw Error("That video is going out right now, so change it in YouTube Studio.")
  const c = {}
  for (const k of ['title', 'description']) if (from[k] !== undefined) c[k] = clean(from[k])
  if (from.tags !== undefined) c.tags = content({ title: 'x', tags: from.tags }, s, Date.now()).tags
  if (from.category !== undefined && CATEGORIES[from.category]) c.category = String(from.category)
  if (from.kids !== undefined) c.kids = Boolean(from.kids)
  if (Object.keys(c).length) c.edited = true
  if (from.at) {
    if (!(from.at > Date.now() + 10 * MINUTE)) throw Error('Pick a time at least 10 minutes from now.')
    Object.assign(c, { at: Number(from.at), own: true, hold: false })
  }
  if (from.at === null) Object.assign(c, { at: null, own: false }) // back to the plan
  if (from.hold !== undefined) Object.assign(c, { hold: Boolean(from.hold), ...(from.hold ? { at: null, own: false } : {}) })
  const next = { ...v, ...c }, bad = wrong(next)
  if (bad && c.edited) throw Error(bad)
  change(id, { ...c, problem: bad ? v.problem : '', fails: 0, dirty: true })
  arrange(s)
}
// The named videos take the earliest of the times in use, in the order given; the others keep their order behind them.
function order(ids) {
  const flow = videos().filter(v => !v.live && v.at && !v.hold && !v.problem), named = ids.map(id => flow.find(v => v.id === id)).filter(Boolean)
  const part = ids.length === 2 ? flow.filter(v => named.includes(v)) : flow
  const times = part.map(v => ({ at: v.at, own: v.own }))
  if (!named.length || times[0].at < Date.now() + 10 * MINUTE) throw Error('One of them goes out within minutes or has no time yet, so I left the order alone.')
  ;[...named, ...part.filter(v => !named.includes(v))].forEach((v, i) => { if (v.at !== times[i].at) change(v.id, { ...times[i], dirty: true }) })
}

function pictures(ids) {
  const known = videos().filter(v => (ids || []).includes(v.id)).slice(0, 12), headers = token()
  if (!known.length) return {}
  const links = UrlFetchApp.fetchAll(known.map(v => ({ url: url(`${DRIVE}/${v.image || v.id}`, { fields: 'thumbnailLink', supportsAllDrives: true }), headers, muteHttpExceptions: true })))
    .map((r, i) => ({ id: known[i].id, link: r.getResponseCode() === 200 && JSON.parse(r.getContentText()).thumbnailLink })).filter(l => l.link)
  if (!links.length) return {}
  const got = UrlFetchApp.fetchAll(links.map(l => ({ url: l.link.replace(/=s\d+$/, '=s400'), headers, muteHttpExceptions: true })))
  return Object.fromEntries(got.map((r, i) => [links[i].id, r]).filter(([, r]) => r.getResponseCode() === 200).map(([id, r]) => [id, `data:${header(r, 'content-type') || 'image/jpeg'};base64,${Utilities.base64Encode(r.getBlob().getBytes())}`]))
}

function talk(text, before) {
  const s = load('settings'), open = videos().filter(v => !v.live).slice(0, 80), show = at => Utilities.formatDate(new Date(at), s.zone, 'EEE yyyy-MM-dd HH:mm')
  const words = { type: 'string' }, numbers = { type: 'array', items: { type: 'integer' } }
  const answer = think(`You are the agent that runs a YouTube channel's uploads. Videos come from a Drive folder, and you upload them and set their publish times. The owner is talking to you.
It is now ${show(Date.now())} (${s.zone}). You are ${s.on ? 'working' : 'paused'}.
Posting plan: days ${s.days.join()} (0 is Sunday) at ${s.times.join()}.
Videos that are not out yet:
${open.map((v, i) => `${i + 1}. "${v.title || v.name}" (file ${v.name}) ${stage(v)}${v.at ? ', goes out ' + show(v.at) : ''}${v.problem ? ', problem: ' + v.problem : ''}`).join('\n') || 'none'}

Earlier in this chat:
${before.slice(-6).map(b => `${b.me ? 'Owner' : 'You'}: ${String(b.text).slice(0, 500)}`).join('\n') || 'nothing'}

The owner says: ${text}

Answer with:
- reply: one or two short, warm, plain sentences. Say what you did, or answer the question from the facts above. Never claim something that is not in your actions. If it is unclear which video or time is meant, ask and do nothing.
- actions: what to do, or an empty list. Use the video numbers above.
  plan: change the posting plan (days and times, both complete). move: give videos their own time (at). order: put the videos in this order. hold: don't publish these. release: publish them after all, in the next free slot.
  edit: change the title, description or tags of one video; give only what changes, and description in full. pause or resume: stop or restart all your work.
You can't publish at once, delete videos, or change videos that are already out. If asked for that, say it is done in YouTube Studio.`, {
    type: 'object', required: ['reply', 'actions'], properties: { reply: words, actions: { type: 'array', items: { type: 'object', required: ['do'], properties: {
      do: { type: 'string', enum: ['plan', 'move', 'order', 'hold', 'release', 'edit', 'pause', 'resume'] }, videos: numbers, days: numbers, times: { type: 'array', items: { type: 'string', description: 'HH:MM' } },
      at: { type: 'string', description: 'YYYY-MM-DD HH:MM' }, title: words, description: words, tags: { type: 'array', items: words },
    } } } },
  })
  const failed = []
  for (const a of answer.actions || []) {
    const ids = (a.videos || []).map(n => open[n - 1]).filter(Boolean).map(v => v.id)
    try {
      if (a.do === 'plan') keep(settings({ ...(a.days && a.days.length && { days: a.days }), ...(a.times && a.times.length && { times: a.times }) }, load('settings')))
      else if (a.do === 'pause' || a.do === 'resume') keep({ ...load('settings'), on: a.do === 'resume' })
      else if (!ids.length) throw Error("I couldn't tell which video you mean.")
      else if (a.do === 'order') order(ids)
      else if (a.do === 'edit') edit(ids[0], { ...(a.title && { title: a.title }), ...(a.description && { description: a.description }), ...(a.tags && a.tags.length && { tags: a.tags }) })
      else for (const id of ids) edit(id, a.do === 'move' ? { at: when(a.at, s, Date.now()) || 1 } : { hold: a.do === 'hold' })
    } catch (err) { failed.push(err.message) }
  }
  return failed.length ? failed.join(' ') : String(answer.reply)
}

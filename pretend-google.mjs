// A pretend Google for testing agent.gs: Apps Script with its limits, Drive, YouTube and Gemini, all in memory, with a clock you can move.
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

export function pretend({ start = '2026-12-24T06:00:00Z', key = 'secret', piece = 256 * 1024 } = {}) {
  const g = {
    now: Date.parse(start), step: 0, files: new Map(), tube: new Map(), sessions: new Map(), props: new Map(), triggers: [], calls: [], fail: () => null, gemini: () => ({}), picture: id => Buffer.from('picture of ' + id),
    folder(id, name, parent) { g.files.set(id, { id, name, mimeType: 'application/vnd.google-apps.folder', parents: [parent || 'top'] }) },
    file(id, name, mimeType, body, parent = 'rootfolder1') {
      const data = Buffer.from(body)
      g.files.set(id, { id, name, mimeType, parents: [parent], modifiedTime: new Date(g.now).toISOString(), data, ...(!mimeType.includes('google-apps') && { size: String(data.length) }) })
    },
    // Runs the timers that are due, like Google would, up to the given time.
    run(ms) {
      const end = g.now + ms
      for (;;) {
        const next = g.triggers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!next) break
        g.now = Math.max(g.now, next.at)
        if (next.every) next.at += next.every; else next.at = Infinity
        g.box[next.fn]()
        g.publish()
      }
      g.now = end
      g.publish()
    },
    publish() { for (const v of g.tube.values()) if (v.status.publishAt && Date.parse(v.status.publishAt) <= g.now) { v.status.privacyStatus = 'public'; v.publishedAt = v.status.publishAt; delete v.status.publishAt } },
    ask(body) { return JSON.parse(g.box.doPost({ postData: { contents: JSON.stringify({ key, ...body }) } }).text) },
  }
  class Clock extends Date { constructor(...a) { a.length ? super(...a) : super(g.now) } static now() { return (g.now += g.step) } }

  const reply = (code, body = '', headers = {}) => ({
    getResponseCode: () => code, getHeaders: () => headers, getContentText: () => Buffer.isBuffer(body) ? body.toString() : typeof body === 'string' ? body : JSON.stringify(body),
    getBlob: () => ({ bytes: Buffer.isBuffer(body) ? body : Buffer.from(String(body)), getBytes() { return this.bytes } }),
  })
  const error = (code, reason, message = reason) => reply(code, { error: { code, message, errors: [{ reason, message }] } })
  const isPast = s => s && Date.parse(s) <= g.now

  function fetch(address, o = {}) {
    const u = new URL(address), q = Object.fromEntries(u.searchParams), method = (o.method || 'GET').toUpperCase(), body = typeof o.payload === 'string' && o.payload ? JSON.parse(o.payload) : null
    g.calls.push(`${method} ${u.pathname}`)
    const bad = g.fail(method, u, o)
    if (bad) return bad.throw ? (() => { throw Error(bad.throw) })() : error(...bad)
    if (u.host === 'generativelanguage.googleapis.com') {
      const got = g.gemini(body.contents[0].parts[0].text)
      return typeof got === 'number' ? error(got, 'x') : reply(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(got) }] } }] })
    }
    if (u.host === 'pretend.drive') return reply(200, g.picture(u.pathname.slice(1)), { 'Content-Type': 'image/jpeg' })
    if (!o.headers?.Authorization?.startsWith('Bearer ')) return error(401, 'authError')
    let m
    if (u.pathname === '/drive/v3/files') {
      const parents = [...q.q.matchAll(/'([^']+)' in parents/g)].map(x => x[1])
      return reply(200, { files: [...g.files.values()].filter(f => parents.includes(f.parents[0])).map(({ data, ...f }) => f) })
    }
    if ((m = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)(\/export)?$/))) {
      const f = g.files.get(m[1])
      if (!f) return error(404, 'notFound')
      if (m[2]) return reply(200, f.data)
      if (q.alt !== 'media') return reply(200, { id: f.id, name: f.name, mimeType: f.mimeType, thumbnailLink: `https://pretend.drive/${f.id}=s220` })
      const range = o.headers.Range?.match(/bytes=(\d+)-(\d+)/)
      if (f.mimeType.includes('google-apps')) return error(403, 'fileNotDownloadable')
      return range ? reply(206, f.data.subarray(+range[1], +range[2] + 1)) : reply(200, f.data, { 'Content-Type': f.mimeType })
    }
    if (u.pathname === '/youtube/v3/channels') return reply(200, { items: [{ id: 'UC1', snippet: { title: 'Dom & Berry', thumbnails: { default: { url: '' } } } }] })
    if (u.pathname === '/upload/youtube/v3/videos') {
      if (body.status.publishAt) throw Error('the agent must never send a time with the upload')
      const id = 's' + (g.sessions.size + 1)
      g.sessions.set(id, { body, size: +o.headers['X-Upload-Content-Length'], got: Buffer.alloc(0) })
      return reply(200, '', { Location: 'https://pretend.upload/' + id })
    }
    if (u.host === 'pretend.upload') {
      const s = g.sessions.get(u.pathname.slice(1)), [, from, to, size] = o.headers['Content-Range'].match(/bytes (?:(\d+)-(\d+)|\*)\/(\d+)/)
      if (!s) return error(404, 'notFound')
      if (+size !== s.size) return error(400, 'invalidValue', 'wrong size')
      if (from !== undefined && !s.id) {
        const bytes = o.payload.getBytes()
        if (+from !== s.got.length || bytes.length !== to - from + 1) return error(400, 'invalidValue', `wrong bytes: ${from}, have ${s.got.length}, sent ${bytes.length}`)
        if (+to + 1 !== s.size && bytes.length % (256 * 1024)) return error(400, 'invalidValue', 'pieces must be multiples of 256 KB')
        s.got = Buffer.concat([s.got, bytes])
      }
      if (s.got.length < s.size) return reply(308, '', s.got.length ? { Range: `bytes=0-${s.got.length - 1}` } : {})
      if (!s.id) {
        s.id = 'yt' + (g.tube.size + 1)
        g.tube.set(s.id, { id: s.id, snippet: s.body.snippet, status: { ...s.body.status, uploadStatus: 'uploaded' }, bytes: s.got, thumbnails: 0 })
        if (g.dropLastReply) { g.dropLastReply = false; throw Error('Address unavailable') }
      }
      return reply(200, { id: s.id })
    }
    if (u.pathname === '/upload/youtube/v3/thumbnails/set') { g.tube.get(q.videoId).thumbnails++; return reply(200, {}) }
    if (u.pathname === '/youtube/v3/videos' && method === 'GET') return reply(200, { items: q.id.split(',').map(id => g.tube.get(id)).filter(Boolean).map(v => ({ id: v.id, status: v.status })) })
    if (u.pathname === '/youtube/v3/videos' && method === 'PUT') {
      const v = g.tube.get(body.id)
      if (!v) return error(404, 'videoNotFound')
      if (!body.snippet.title || !body.snippet.categoryId || [...body.snippet.title].length > 100) return error(400, 'invalidTitle')
      if (body.status.publishAt && v.status.privacyStatus !== 'private') return error(400, 'invalidPublishAt')
      if (isPast(body.status.publishAt)) throw Error('the agent must never set a time in the past')
      if (v.status.privacyStatus === 'public') throw Error('the agent must never change a published video')
      v.snippet = body.snippet; v.status = { ...body.status, uploadStatus: v.status.uploadStatus }; v.updates = (v.updates || 0) + 1
      return reply(200, { id: v.id })
    }
    throw Error('pretend Google does not know ' + method + ' ' + address)
  }

  const parts = (date, zone) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).formatToParts(date).map(p => [p.type, p.value]))
  const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const formatDate = (date, zone, pattern) => {
    const p = parts(date, zone), month = MONTH.findIndex(m => p.month.startsWith(m)) + 1
    return pattern.replace(/yyyy|MMM|MM|dd|d|EEE|HH|mm/g, k => ({ yyyy: p.year, MMM: MONTH[month - 1], MM: String(month).padStart(2, '0'), dd: p.day.padStart(2, '0'), d: p.day, EEE: p.weekday, HH: p.hour, mm: p.minute })[k])
  }
  const parseDate = (text, zone) => {
    const want = Date.parse(text.replace(' ', 'T') + ':00Z')
    let at = want
    for (let i = 0; i < 2; i++) at += want - Date.parse(formatDate(new Date(at), zone, 'yyyy-MM-dd HH:mm').replace(' ', 'T') + ':00Z')
    return new Date(at)
  }
  const setProperty = (k, v) => {
    if (typeof v !== 'string' || Buffer.byteLength(v) > 9 * 1024) throw Error('Argument too large: value')
    g.props.set(k, v)
    if ([...g.props].reduce((n, [k, v]) => n + k.length + Buffer.byteLength(v), 0) > 500 * 1024) throw Error('You have exceeded the property storage quota.')
  }
  let held = false
  g.box = vm.createContext({
    Date: Clock, console,
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => g.props.get(k) ?? null, setProperty, setProperties: o => Object.entries(o).forEach(([k, v]) => setProperty(k, v)), getProperties: () => Object.fromEntries(g.props), deleteProperty: k => g.props.delete(k), getKeys: () => [...g.props.keys()] }) },
    LockService: { getScriptLock: () => ({ waitLock() { if (held) throw Error('lock inside a lock'); held = true }, releaseLock() { held = false } }) },
    ScriptApp: {
      getOAuthToken: () => 'token', getProjectTriggers: () => g.triggers.slice(), deleteTrigger: t => { g.triggers = g.triggers.filter(x => x !== t) },
      newTrigger: fn => ({ timeBased: () => ({
        everyMinutes: n => ({ create: () => g.triggers.push({ fn, every: n * 6e4, at: g.now + n * 6e4, getHandlerFunction: () => fn }) }),
        after: ms => ({ create: () => { g.triggers.push({ fn, at: g.now + ms, getHandlerFunction: () => fn }); if (g.triggers.length > 20) throw Error('This script has too many triggers.') } }),
      }) }),
    },
    UrlFetchApp: { fetch, fetchAll: list => list.map(r => fetch(r.url, r)) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ text, setMimeType() { return this } }) },
    Utilities: { formatDate, parseDate, base64Encode: b => Buffer.from(b).toString('base64'), parseCsv: t => t.trim().split(/\r?\n/).map(l => [...l.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].slice(0, -1).map(m => m[1].replace(/^"|"$/g, '').replace(/""/g, '"'))) },
  })
  const code = readFileSync(new URL('agent.gs', import.meta.url), 'utf8').replace("const KEY = ''", `const KEY = '${key}'`).replace('20 * 1024 * 1024', String(piece))
  vm.runInContext(code + '\n;Object.assign(globalThis, { match, when, blocks, rows, content, slots, place })', g.box)
  return g
}

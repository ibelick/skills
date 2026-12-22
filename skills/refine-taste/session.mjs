#!/usr/bin/env node
// Refinement sessions for taste canvases. No dependencies.
//   node session.mjs serve <taste-dir>   print the URL of this taste dir's server, starting one if needed
//   node session.mjs wait <taste-dir>[/<slug>]   block until feedback is sent, print it, exit
//   node session.mjs reply <taste-dir>/<slug> <text>   answer on the page (a question, not a version)
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, existsSync, statSync, lstatSync, realpathSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { join, resolve, extname, dirname, relative, sep, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const [cmd, dirArg = 'taste', ...args] = process.argv.slice(2)
const portArg = cmd === 'listen' ? args.shift() || '4848' : '4848'
// a relative path is also looked for above the working folder, so taste/ is found from inside it
let arg = resolve(dirArg)
for (let d = dirname(process.cwd()); !existsSync(arg) && !isAbsolute(dirArg) && d !== dirname(d); d = dirname(d)) arg = join(d, dirArg)
if (cmd && !existsSync(arg)) {
  console.log(`No ${dirArg} in ${process.cwd()} or above it: run from the project that holds taste/.`)
  process.exit(1)
}
const isCanvas = existsSync(join(arg, 'index.html')) || existsSync(join(arg, 'canvas.js'))
const root = cmd ? realpathSync(isCanvas ? dirname(arg) : arg) : arg // the taste dir

const withinRoot = (path) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
// Resolve links before accessing existing files. Missing or escaping paths are unavailable.
const safePath = (path) => {
  if (!withinRoot(path)) return null
  try {
    const resolved = realpathSync(path)
    return withinRoot(resolved) ? resolved : null
  } catch { return null }
}
const safeFile = (path) => {
  const file = safePath(path)
  return file && statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null
}
const nameOk = (s) => typeof s === 'string' && /^[^/\\\0]+$/.test(s) && s !== '.' && s !== '..'
const canvasDir = (slug) => nameOk(slug) && safeFile(join(root, slug, 'index.html')) && safePath(join(root, slug))
const feedbackDir = (slug) => {
  const canvas = canvasDir(slug)
  if (!canvas) return null
  const path = join(canvas, 'feedback')
  const dir = safePath(path)
  // A feedback queue belongs to its canvas; never redirect writes through a link.
  return dir === path && statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : null
}

// Optional HTTPS proxy origin. The caller configures a trusted local proxy;
// its exact hostname must resolve only to loopback before enabling it.
async function proxyOrigin() {
  if (!args.length) return null
  if (args.length !== 2 || args[0] !== '--origin') throw new Error('Expected --origin https://<local-host>')
  const url = new URL(args[1])
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Expected an HTTPS origin without a path or credentials')
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true })
  if (!addresses.length || addresses.some(({ address }) => address !== '127.0.0.1' && address !== '::1')) throw new Error('Proxy origin must resolve only to loopback')
  return url.origin
}

// published versions = the `versions` list in the viewer; a vN file alone is not published yet
function state(slug) {
  const shell = canvasDir(slug) && safeFile(join(root, slug, 'index.html'))
  const files = shell ? [...readFileSync(shell, 'utf8').matchAll(/file:\s*'(v\d+\.html)'/g)].map((m) => m[1]) : []
  const count = files.length
  // the last message decides: feedback on the latest version = working; a reply = the agent asks
  const dir = feedbackDir(slug)
  const last = dir && readdirSync(dir).filter((f) => f.endsWith('.json')).sort().at(-1)
  let m = null
  try { const file = last && safeFile(join(dir, last)); m = file ? JSON.parse(readFileSync(file, 'utf8')) : null } catch {}
  const now = m && m.at === count
  return { count, latest: files.at(-1) || 'index.html', working: !!(now && !m.reply), reply: now && m.reply ? m.text : null }
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' }
// the queue holds the user's comments: kept out of git in any repo
function queue(slug) {
  const canvas = canvasDir(slug)
  if (!canvas) throw new Error('Invalid canvas')
  const path = join(canvas, 'feedback')
  try { mkdirSync(path) } catch (e) { if (e.code !== 'EEXIST') throw e }
  const dir = feedbackDir(slug)
  if (!dir) throw new Error('Invalid feedback directory')
  const ignore = join(dir, '.gitignore')
  try { writeFileSync(ignore, '*\n', { flag: 'wx' }) } catch (e) {
    if (e.code !== 'EEXIST' || !lstatSync(ignore).isFile()) throw e
    if (safeFile(ignore) !== ignore) throw new Error('Invalid feedback ignore file')
    if (readFileSync(ignore, 'utf8') !== '*\n') {
      // Keep all feedback ignored, replacing an ordinary file atomically.
      const temp = mkdtempSync(join(dir, '.ignore-'))
      try {
        const replacement = join(temp, '.gitignore')
        writeFileSync(replacement, '*\n', { flag: 'wx' })
        renameSync(replacement, ignore)
      } finally { rmSync(temp, { recursive: true, force: true }) }
    }
  }
  return dir
}

// serve: reuse this dir's server, else start one detached on the first free port from 4848 (a
// server for another dir keeps its port); prints the URL and exits, so it never blocks the agent
async function serve() {
  const origin = await proxyOrigin()
  const ours = async (p) => {
    try { const info = await (await fetch(`http://127.0.0.1:${p}/__root`, { signal: AbortSignal.timeout(500) })).json(); return info.root === root && (info.origin || null) === origin } catch { return null }
  }
  for (let p = 4848; p < 4868; p++) {
    let up = await ours(p)
    if (up === null) {
      spawn(process.execPath, [fileURLToPath(import.meta.url), 'listen', root, String(p), ...args], { detached: true, stdio: 'ignore' }).unref()
      for (let i = 0; i < 30 && up === null; i++) await new Promise((r) => setTimeout(r, 100)), (up = await ours(p))
      if (!up) return console.log(`Could not start the server on port ${p}.`)
    }
    if (up) return console.log(`http://localhost:${p}/`)
  }
  console.log('No free port from 4848 to 4867.')
}

async function listen() {
  const port = +portArg
  const origin = await proxyOrigin()
  const local = new Set([`localhost:${port}`, `127.0.0.1:${port}`])
  const origins = new Set([...local].map((host) => `http://${host}`))
  if (origin) { local.add(new URL(origin).host); origins.add(origin) }
  createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) }
    // Only this machine's own pages: a Host that isn't ours is DNS rebinding; feedback must come
    // from a page served here (same Origin, JSON body), so no other site can post into the queue.
    if (!local.has(req.headers.host)) return json(403, {})
    let url
    try { url = new URL(req.url, 'http://x'); if (decodeURIComponent(url.pathname).includes('\0')) return json(400, {}) } catch { return json(400, {}) }
    const slug = url.searchParams.get('slug')
    if (url.pathname === '/__session.js') { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }); return res.end(readFileSync(join(here, 'session.js'))) }
    if (url.pathname === '/__root') return json(200, { root, origin })
    if (url.pathname === '/__state') return canvasDir(slug) ? json(200, state(slug)) : json(404, {})
    if (url.pathname === '/__feedback' && req.method === 'POST') {
      const origin = req.headers.origin
      if (!origins.has(origin) || !/^application\/json\b/.test(req.headers['content-type'] || '')) return json(403, {})
      if (!canvasDir(slug)) return json(404, {})
      let body = ''
      req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy() })
      req.on('end', () => {
        let f
        try { f = JSON.parse(body) } catch { return json(400, {}) }
        if (!f || !nameOk(f.file) || !String(f.text || '').trim()) return json(400, {})
        try {
          const dir = queue(slug)
          writeFileSync(join(dir, `${Date.now()}.json`), JSON.stringify({ slug, file: String(f.file), at: state(slug).count, text: String(f.text) }, null, 2), { flag: 'wx' })
          json(200, state(slug))
        } catch { json(409, { error: 'Could not write feedback safely' }) }
      })
      return
    }
    if (url.pathname === '/') {
      const slugs = readdirSync(root).filter(canvasDir)
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(`<!doctype html><meta charset="utf-8"><title>Taste</title><body style="font:14px/1.8 system-ui;margin:40px">${slugs.map((s) => `<a href="/${encodeURIComponent(s)}/">${s.replace(/[<&]/g, '')}</a>`).join('<br>')}`)
    }
    let file = resolve(root, '.' + decodeURIComponent(url.pathname))
    if (!withinRoot(file)) return json(403, {})
    const resolved = safePath(file)
    if (!resolved) return json(404, {})
    if (statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) file = join(file, 'index.html')
    const source = safeFile(file)
    if (!source) return json(404, {})
    const type = TYPES[extname(file)] || 'application/octet-stream'
    let data = readFileSync(source)
    if (type === 'text/html') data = String(data).replace(/<\/head>/i, '<script src="/__session.js" defer></script></head>')
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(data)
  }).listen(port, '127.0.0.1')
}

// wait: oldest unseen feedback under <dir> (a canvas, or every canvas in a taste dir)
async function wait() {
  const slugs = isCanvas ? [arg.split(sep).at(-1)] : readdirSync(root).filter(canvasDir)
  if (isCanvas && !canvasDir(slugs[0])) throw new Error('Invalid canvas')
  for (;;) {
    for (const slug of slugs) {
      const d = feedbackDir(slug)
      if (!d) continue
      const next = readdirSync(d).filter((f) => /^\d+\.json$/.test(f) && safeFile(join(d, f))).sort()[0]
      if (!next) continue
      // claimed by renaming it: with two waits running, exactly one gets each feedback
      const seen = join(d, next.replace('.json', '.seen.json'))
      try { renameSync(join(d, next), seen) } catch { continue }
      let f
      try { const file = safeFile(seen); if (!file) continue; f = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
      if (!f || f.slug !== slug || !nameOk(f.file)) continue
      const s = state(slug)
      console.log(`Feedback on ${join(root, slug, f.file)} (latest: ${s.latest}, ${s.count} versions)\n\n${f.text}`)
      return
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
}

function reply() {
  const text = process.argv.slice(4).join(' ').trim()
  if (!isCanvas || !text) return console.log('node session.mjs reply <taste-dir>/<slug> <text>')
  const slug = arg.split(sep).at(-1)
  writeFileSync(join(queue(slug), `${Date.now()}.reply.json`), JSON.stringify({ slug, reply: true, at: state(slug).count, text }, null, 2), { flag: 'wx' })
  console.log('Shown on the page. Run wait again for the answer.')
}

const fail = (e) => { console.error(e.message); process.exitCode = 1 }
if (cmd === 'serve') serve().catch(fail)
else if (cmd === 'listen') listen().catch(fail)
else if (cmd === 'wait') wait().catch(fail)
else if (cmd === 'reply') reply()
else console.log('node session.mjs serve <taste-dir> | wait <taste-dir>[/<slug>] | reply <taste-dir>/<slug> <text>')

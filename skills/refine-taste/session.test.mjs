import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync, readdirSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'

const script = fileURLToPath(new URL('./session.mjs', import.meta.url))
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 5000 })

async function fixture(t, ...args) {
  const dir = mkdtempSync(join(tmpdir(), 'taste-session-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'taste')
  const canvas = join(root, 'canvas')
  mkdirSync(canvas, { recursive: true })
  writeFileSync(join(canvas, 'index.html'), '<head></head>local canvas')
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const child = spawn(process.execPath, [script, 'listen', root, String(port), ...args], { stdio: 'ignore' })
  const stopped = once(child, 'exit')
  t.after(async () => { child.kill(); await stopped })
  const get = (path, headers = {}, body) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', headers }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    req.setTimeout(2000, () => req.destroy(new Error('request timed out')))
    req.end(body)
  })
  const deadline = Date.now() + 5000
  for (;;) {
    try { if ((await get('/__root')).status === 200) break } catch {}
    if (Date.now() > deadline || child.exitCode !== null) throw new Error('session did not start')
    await delay(25)
  }
  return { dir, root, canvas, port, get }
}

function feedback(get, slug, origin, host) {
  const headers = { origin, 'content-type': 'application/json' }
  if (host) headers.host = host
  return get('/__feedback?slug=' + slug, headers, JSON.stringify({ file: 'index.html', text: 'fixture note' }))
}

test('default session accepts local feedback and rejects other origins', async (t) => {
  const { canvas, port, get } = await fixture(t)
  assert.match((await get('/canvas/')).text, /local canvas/)
  assert.equal((await get('/canvas/' + 'x'.repeat(300))).status, 404)
  assert.equal((await get('/__root', { host: 'external.test' })).status, 403)
  assert.equal((await feedback(get, 'canvas', 'https://localhost')).status, 403)
  assert.equal((await feedback(get, 'canvas', `http://localhost:${port}`)).status, 200)
  const waiting = run('wait', canvas)
  assert.equal(waiting.status, 0, waiting.stderr)
  assert.match(waiting.stdout, /fixture note/)
  writeFileSync(join(canvas, 'feedback', '.gitignore'), 'old rule\n')
  // A reply is visible on the page and does not replace the claimed feedback.
  assert.equal(run('reply', canvas, 'fixture answer').status, 0)
  assert.equal(readFileSync(join(canvas, 'feedback', '.gitignore'), 'utf8'), '*\n')
  assert.equal(JSON.parse((await get('/__state?slug=canvas')).text).reply, 'fixture answer')
})

test('explicit HTTPS proxy origin is allowed exactly', async (t) => {
  // localhost resolves locally without requiring a specific proxy or DNS setup.
  const { get } = await fixture(t, '--origin', 'https://localhost:9443')
  assert.equal((await get('/canvas/', { host: 'localhost:9443' })).status, 200)
  assert.equal((await get('/canvas/', { host: 'other.test' })).status, 403)
  assert.equal((await feedback(get, 'canvas', 'http://localhost:9443', 'localhost:9443')).status, 403)
  assert.equal((await feedback(get, 'canvas', 'https://localhost:9444', 'localhost:9443')).status, 403)
  assert.equal((await feedback(get, 'canvas', 'https://localhost:9443', 'localhost:9443')).status, 200)
})

test('session confines files and feedback to the taste workspace', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, root, canvas, port, get } = await fixture(t)
  const outside = join(dir, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'index.html'), 'outside fixture')
  const origin = `http://localhost:${port}`
  symlinkSync(outside, join(root, 'linked-canvas'))
  symlinkSync(join(outside, 'index.html'), join(canvas, 'linked.html'))
  assert.equal((await get('/linked-canvas/')).status, 404)
  assert.equal((await get('/canvas/linked.html')).status, 404)
  assert.equal((await get('/__state?slug=linked-canvas')).status, 404)
  assert.equal((await feedback(get, 'linked-canvas', origin)).status, 404)
  symlinkSync(outside, join(canvas, 'feedback'))
  assert.equal((await feedback(get, 'canvas', origin)).status, 409)
  assert.notEqual(run('reply', canvas, 'fixture answer').status, 0)
  assert.deepEqual(readdirSync(outside), ['index.html'])
  rmSync(join(canvas, 'feedback'))
  mkdirSync(join(canvas, 'feedback'))
  symlinkSync(join(outside, 'index.html'), join(canvas, 'feedback', '.gitignore'))
  assert.equal((await feedback(get, 'canvas', origin)).status, 409)
  assert.equal(readFileSync(join(outside, 'index.html'), 'utf8'), 'outside fixture')
})

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./session.mjs', import.meta.url))

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'taste-proxy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'canvas'))
  writeFileSync(join(root, 'canvas', 'index.html'), '<head></head>local canvas')
  return root
}

async function fixture(t, ...args) {
  const root = workspace(t)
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
  return { get, port }
}

function feedback(get, origin, host) {
  const headers = { origin, 'content-type': 'application/json' }
  if (host) headers.host = host
  return get('/__feedback?slug=canvas', headers, JSON.stringify({ file: 'index.html', text: 'fixture note' }))
}

test('direct HTTP keeps working and an unconfigured HTTPS origin is refused', async (t) => {
  const { get, port } = await fixture(t)
  assert.match((await get('/canvas/')).text, /local canvas/)
  assert.equal((await get('/__root', { host: 'localhost:9443' })).status, 403)
  assert.equal((await feedback(get, 'https://localhost:' + port)).status, 403)
  assert.equal((await feedback(get, 'localhost:' + port)).status, 403)
  assert.equal((await feedback(get, 'http://localhost:' + port)).status, 200)
})

test('configured local HTTPS host and origin work exactly, while direct HTTP remains available', async (t) => {
  const host = 'localhost:9443'
  const origin = 'https://' + host
  const { get, port } = await fixture(t, '--origin', origin)
  assert.equal(JSON.parse((await get('/__root')).text).origin, origin)
  assert.match((await get('/canvas/', { host })).text, /local canvas/)
  assert.equal((await get('/canvas/', { host: 'other.test' })).status, 403)
  assert.equal((await feedback(get, 'http://' + host, host)).status, 403)
  assert.equal((await feedback(get, 'https://localhost:9444', host)).status, 403)
  assert.equal((await feedback(get, origin, 'other.test')).status, 403)
  assert.equal((await feedback(get, origin, host)).status, 200)
  assert.equal((await feedback(get, 'http://127.0.0.1:' + port)).status, 200)
})

test('reject insecure, non-origin and non-loopback values at startup', (t) => {
  const root = workspace(t)
  for (const origin of ['http://localhost', 'https://localhost/path', 'https://user@localhost', 'https://localhost?query=1', 'https://localhost#fragment', 'https://192.0.2.1']) {
    const result = spawnSync(process.execPath, [script, 'listen', root, '0', '--origin', origin], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 1, origin + ': ' + result.stderr)
    assert.match(result.stderr, /Expected an HTTPS origin|must resolve only to loopback/)
  }
})

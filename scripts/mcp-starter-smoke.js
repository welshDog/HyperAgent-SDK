#!/usr/bin/env node
// End-to-end: scaffold the MCP starter, install it, run it and talk to it with the official MCP client.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const net = require('node:net')
const path = require('node:path')
const { execFileSync, execSync, spawn } = require('node:child_process')
const { createRequire } = require('node:module')

const CLI = path.resolve(__dirname, '..', 'cli', 'index.js')

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => resolve(port))
  })
})

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A plain (ref'd) timer, so a hung request cannot let Node exit early.
async function request(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(url, { ...options, signal: controller.signal })
    return { status: response.status, text: await response.text() }
  } finally {
    clearTimeout(timer)
  }
}

async function waitForOk(url) {
  const deadline = Date.now() + 30_000
  let lastError
  while (Date.now() < deadline) {
    try {
      const result = await request(url)
      if (result.status === 200) return result
      lastError = new Error(`${url}: HTTP ${result.status}`)
    } catch (error) {
      lastError = error
    }
    await pause(250)
  }
  throw lastError
}

async function main() {
  process.exitCode = 1 // only a run that reaches the summary may pass
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperagent-mcp-smoke-'))
  const agentDir = path.join(root, 'smoke-mcp-agent')
  let child
  let client
  let log = ''
  try {
    execFileSync(process.execPath, [CLI, 'init', agentDir, '--template', 'mcp'], { stdio: 'inherit' })
    execSync('npm install --omit=dev --no-audit --no-fund', { cwd: agentDir, stdio: 'inherit' })

    const port = await freePort()
    const healthPort = await freePort()
    child = spawn(process.execPath, ['index.js'], {
      cwd: agentDir,
      env: { ...process.env, PORT: String(port), HEALTH_PORT: String(healthPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (chunk) => { log += chunk })
    child.stderr.on('data', (chunk) => { log += chunk })

    await waitForOk(`http://127.0.0.1:${healthPort}/health`)

    const agentRequire = createRequire(path.join(agentDir, 'index.js'))
    const { Client } = agentRequire('@modelcontextprotocol/sdk/client/index.js')
    const { StreamableHTTPClientTransport } = agentRequire('@modelcontextprotocol/sdk/client/streamableHttp.js')
    const url = `http://127.0.0.1:${port}/mcp`

    client = new Client({ name: 'starter-smoke', version: '0.1.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((tool) => tool.name), ['hello_world'])
    const result = await client.callTool({ name: 'hello_world', arguments: { name: 'Smoke' } })
    assert.ok(!result.isError)
    assert.match(result.content[0].text, /Hey Smoke/)

    // A web page on another site must not be able to call the agent.
    const foreign = await request(url, { method: 'POST', headers: { Origin: 'https://example.com' }, body: '{}' })
    assert.equal(foreign.status, 403)

    console.log('MCP STARTER SMOKE PASSED: health OK, hello_world listed and called, foreign origin refused.')
    process.exitCode = 0
  } catch (error) {
    console.error(error.stack || error)
    console.error(`--- agent log ---\n${log}`)
    process.exitCode = 1
  } finally {
    if (client) await client.close().catch(() => {})
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.kill()
      await exited
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

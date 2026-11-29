const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const { dumpYaml } = require('../cli/lib/yaml')
const { buildGraduateBundle } = require('../cli/lib/graduateBuild')

function manifest(name, runtime = 'node') {
  return {
    name,
    version: '0.1.0',
    runtime,
    entrypoint: runtime === 'python' ? 'main.py' : 'index.js',
    tools: [{ name: 'do_thing', description: 'x', input_schema: {} }],
    mcp_compatible: false,
  }
}

async function makeFixture(t, { agents = [{ name: 'a1a' }], outsideAgent = false } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'hyperagent-sdk-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const clusterAgents = []

  for (const item of agents) {
    const agentDir = item.outside
      ? await fsp.mkdtemp(path.join(os.tmpdir(), 'hyperagent-outside-'))
      : path.join(root, item.name)
    if (item.outside) t.after(() => fsp.rm(agentDir, { recursive: true, force: true }))
    await fsp.mkdir(agentDir, { recursive: true })
    const runtime = item.runtime || 'node'
    await fsp.writeFile(path.join(agentDir, 'manifest.json'), JSON.stringify(manifest(item.name, runtime)), 'utf8')
    await fsp.writeFile(path.join(agentDir, runtime === 'python' ? 'main.py' : 'index.js'), 'console.log("ok")', 'utf8')
    if (runtime === 'node') {
      await fsp.writeFile(path.join(agentDir, 'package.json'), JSON.stringify({ name: item.name, version: '0.1.0' }), 'utf8')
    }
    if (item.secret) await fsp.writeFile(path.join(agentDir, '.env'), 'API_KEY=do-not-copy\n', 'utf8')
    clusterAgents.push({
      name: item.name,
      manifest_path: item.outside
        ? path.relative(root, path.join(agentDir, 'manifest.json'))
        : path.join(item.name, 'manifest.json'),
      ...(item.memory ? { memory: item.memory } : {}),
    })
  }

  const clusterPath = path.join(root, 'cluster.json')
  await fsp.writeFile(clusterPath, JSON.stringify({ cluster: 'test-cluster', agents: clusterAgents }), 'utf8')
  return { root, clusterPath, outDir: path.join(root, 'out') }
}

test('dumpYaml safely serializes nested compose data and quoted scalars', () => {
  const yml = dumpYaml({
    services: {
      'agent-test': {
        build: { context: './agents/test', dockerfile: 'Dockerfile' },
        environment: ['AGENT_ID=test', 'DATABASE_URL=postgres://user:${PASSWORD}@db/test'],
        depends_on: { postgres: { condition: 'service_healthy' } },
      },
    },
  })

  assert.match(yml, /"services":\n/)
  assert.match(yml, /"agent-test":\n/)
  assert.match(yml, /"condition": "service_healthy"/)
  assert.match(yml, /DATABASE_URL=postgres:\/\/user:\$\{PASSWORD\}@db\/test/)
})

test('bundle configures runtime-specific HTTP health checks for MCP agents', async (t) => {
  const fixture = await makeFixture(t, {
    agents: [
      { name: 'python-agent', runtime: 'python' },
      { name: 'deno-agent', runtime: 'deno' },
    ],
  })
  const cluster = JSON.parse(await fsp.readFile(fixture.clusterPath, 'utf8'))
  cluster.agents.forEach((agent, index) => {
    agent.port = 3700 + index
    const manifestPath = path.join(fixture.root, agent.name, 'manifest.json')
    const agentManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    agentManifest.mcp_compatible = true
    agentManifest.port = agent.port
    fs.writeFileSync(manifestPath, JSON.stringify(agentManifest))
  })
  await fsp.writeFile(fixture.clusterPath, JSON.stringify(cluster))
  await buildGraduateBundle(fixture)
  const compose = await fsp.readFile(path.join(fixture.outDir, 'docker-compose.agents.yml'), 'utf8')

  assert.match(compose, /- "python"\n\s+- "-c"/)
  assert.match(compose, /- "deno"\n\s+- "eval"/)
  assert.match(compose, /- "--allow-net=127\.0\.0\.1"/)
  assert.match(compose, /HEALTH_PORT=13700/)
  assert.match(compose, /HOST=0\.0\.0\.0/)
  assert.match(compose, /start_period/)
})

test('bundle refuses a stdio MCP agent with a clear message', async (t) => {
  const fixture = await makeFixture(t)
  const manifestPath = path.join(fixture.root, 'a1a', 'manifest.json')
  await fsp.writeFile(manifestPath, JSON.stringify({ ...manifest('a1a'), mcp_compatible: true, mcp_transport: 'stdio' }))
  await assert.rejects(buildGraduateBundle(fixture), /'a1a' uses the stdio MCP transport/)
})

test('bundle uses Dockerfile inside build context and excludes secrets', async (t) => {
  const fixture = await makeFixture(t, { agents: [{ name: 'a1a', secret: true }] })
  const result = await buildGraduateBundle(fixture)
  const compose = await fsp.readFile(path.join(fixture.outDir, 'docker-compose.agents.yml'), 'utf8')

  assert.equal(result.agents[0].memory, 'none')
  assert.match(compose, /"context": "\.\/agents\/a1a"/)
  assert.match(compose, /"dockerfile": "Dockerfile"/)
  assert.equal(fs.existsSync(path.join(fixture.outDir, 'agents', 'a1a', 'Dockerfile')), true)
  assert.equal(fs.existsSync(path.join(fixture.outDir, 'agents', 'a1a', 'index.js')), true)
  assert.equal(fs.existsSync(path.join(fixture.outDir, 'agents', 'a1a', 'package.json')), true)
  assert.equal(fs.existsSync(path.join(fixture.outDir, 'agents', 'a1a', '.env')), false)
  assert.equal(fs.existsSync(path.join(fixture.outDir, 'README.md')), true)
})

test('bundle provisions only requested Redis and Postgres services with health dependencies', async (t) => {
  const fixture = await makeFixture(t, {
    agents: [
      { name: 'redis-agent', memory: 'redis' },
      { name: 'postgres-agent', memory: 'postgres' },
    ],
  })
  await buildGraduateBundle(fixture)
  const compose = await fsp.readFile(path.join(fixture.outDir, 'docker-compose.agents.yml'), 'utf8')
  const readme = await fsp.readFile(path.join(fixture.outDir, 'README.md'), 'utf8')

  assert.match(compose, /"redis":\n/)
  assert.match(compose, /"postgres":\n/)
  assert.match(compose, /"condition": "service_healthy"/)
  assert.match(compose, /POSTGRES_PASSWORD=\$\{POSTGRES_PASSWORD:\?Set_POSTGRES_PASSWORD_in_\.env\}/)
  assert.match(compose, /postgresql:\/\/hypercode:\$\{POSTGRES_PASSWORD:/)
  assert.match(compose, /"postgres-data":/)
  assert.match(readme, /set `POSTGRES_PASSWORD`/)
})

test('bundle rejects manifest paths escaping the cluster directory', async (t) => {
  const fixture = await makeFixture(t, { agents: [{ name: 'outside-agent', outside: true }] })
  await assert.rejects(buildGraduateBundle(fixture), /must stay within the cluster directory/)
})

test('bundle rejects an entrypoint that escapes the agent directory', async (t) => {
  const fixture = await makeFixture(t)
  const manifestPath = path.join(fixture.root, 'a1a', 'manifest.json')
  const contents = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
  contents.entrypoint = '../outside.js'
  await fsp.writeFile(manifestPath, JSON.stringify(contents), 'utf8')
  await assert.rejects(buildGraduateBundle(fixture), /entrypoint for agent 'a1a' must stay within the agent directory/)
})

test('bundle rejects duplicate service names and unsupported memory backends', async (t) => {
  const duplicate = await makeFixture(t, { agents: [{ name: 'a1a' }, { name: 'a1a' }] })
  await assert.rejects(buildGraduateBundle(duplicate), /duplicate cluster agent name/)

  const unsupported = await makeFixture(t, { agents: [{ name: 'a1a', memory: 'mongo' }] })
  await assert.rejects(buildGraduateBundle(unsupported), /unsupported memory backend/)
})

test('graduate trigger prefers COURSE_SYNC_SECRET over SHOP_SYNC_SECRET', async () => {
  const { run } = require('../cli/commands/graduate')

  process.env.HYPERCODE_API_URL = 'http://example.invalid'
  process.env.COURSE_SYNC_SECRET = 'course-secret'
  process.env.SHOP_SYNC_SECRET = 'shop-secret'

  let seenHeader = null
  const originalFetch = global.fetch
  global.fetch = async (_url, opts) => {
    seenHeader = opts.headers['X-Sync-Secret']
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  try {
    await run(['trigger', '123', '--json'])
  } finally {
    global.fetch = originalFetch
    delete process.env.HYPERCODE_API_URL
    delete process.env.COURSE_SYNC_SECRET
    delete process.env.SHOP_SYNC_SECRET
  }

  assert.equal(seenHeader, 'course-secret')
})

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

const { validateAgent } = require('../validate')
const { dumpYaml } = require('./yaml')

function normalizeEntrypoint(entrypoint) {
  return String(entrypoint).replace(/\\/g, '/')
}

function httpHealthcheck(runtime, port) {
  if (runtime === 'python') {
    return ['CMD', 'python', '-c', `import urllib.request; urllib.request.urlopen('http://127.0.0.1:${port}/health', timeout=3)`]
  }
  if (runtime === 'node') {
    return ['CMD', 'node', '-e', `fetch('http://127.0.0.1:${port}/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))`]
  }
  if (runtime === 'deno') {
    return ['CMD', 'deno', 'eval', '--allow-net=127.0.0.1', `const r = await fetch('http://127.0.0.1:${port}/health'); if (!r.ok) Deno.exit(1);`]
  }
  throw new Error(`Unsupported runtime for HTTP healthcheck: ${runtime}`)
}

function dockerfileFor(runtime, entrypoint, agentDir) {
  const ep = normalizeEntrypoint(entrypoint)

  if (runtime === 'python') {
    const hasReq = fs.existsSync(path.join(agentDir, 'requirements.txt'))
    const lines = [
      'FROM python:3.11-slim',
      'WORKDIR /app',
      'COPY . .',
      hasReq ? 'RUN pip install --no-cache-dir -r requirements.txt' : null,
      `CMD ["python","${ep}"]`,
      '',
    ]
    return lines.filter(Boolean).join('\n')
  }

  if (runtime === 'node') {
    const hasLock = fs.existsSync(path.join(agentDir, 'package-lock.json'))
    const hasPkg = fs.existsSync(path.join(agentDir, 'package.json'))
    const install = hasLock ? 'RUN npm ci' : hasPkg ? 'RUN npm install --omit=dev' : null
    const lines = [
      'FROM node:20-alpine',
      'WORKDIR /app',
      'COPY . .',
      install,
      `CMD ["node","${ep}"]`,
      '',
    ]
    return lines.filter(Boolean).join('\n')
  }

  if (runtime === 'deno') {
    return [
      'FROM denoland/deno:alpine',
      'WORKDIR /app',
      'COPY . .',
      `CMD ["deno","run","--allow-net","--allow-env","${ep}"]`,
      '',
    ].join('\n')
  }

  throw new Error(`Unsupported runtime: ${runtime}`)
}

async function readJsonFile(filePath) {
  const raw = await fsp.readFile(filePath, 'utf8')
  return JSON.parse(raw)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function shouldCopyAgentEntry(root, sourceEntry) {
  const entryPath = path.resolve(sourceEntry)
  const relative = path.relative(root, entryPath)
  if (relative === '') return true
  const parts = relative.split(path.sep)
  const name = parts[parts.length - 1]
  if (parts.some((part) => ['.git', 'node_modules', '__pycache__', '.mypy_cache'].includes(part))) return false
  if (/^\.env(?:\..*)?$/.test(name) && name !== '.env.example') return false
  try {
    return !fs.lstatSync(entryPath).isSymbolicLink()
  } catch {
    return false
  }
}

async function buildGraduateBundle({ clusterPath, outDir, strict }) {
  if (!isNonEmptyString(clusterPath)) throw new Error('clusterPath is required')
  if (!isNonEmptyString(outDir)) throw new Error('outDir is required')

  const clusterAbsPath = path.resolve(clusterPath)
  const clusterDir = path.dirname(clusterAbsPath)
  const cluster = await readJsonFile(clusterAbsPath)

  if (!cluster || typeof cluster !== 'object' || Array.isArray(cluster)) throw new Error('cluster.json must be an object')
  if (!Array.isArray(cluster.agents) || cluster.agents.length === 0) throw new Error('cluster.json must include non-empty agents[]')

  const outAbsDir = path.resolve(outDir)
  const agentsOutDir = path.join(outAbsDir, 'agents')
  const clusterRealDir = await fsp.realpath(clusterDir)
  await fsp.mkdir(agentsOutDir, { recursive: true })

  const seenPorts = new Map()
  const services = {}
  const agents = []
  const files = []
  const agentNames = new Set()
  const memoryBackends = new Set()

  for (const agent of cluster.agents) {
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) throw new Error('cluster.agents[] must be objects')
    if (!isNonEmptyString(agent.name)) throw new Error('cluster.agents[] missing name')
    if (!isNonEmptyString(agent.manifest_path)) throw new Error(`cluster agent '${agent.name}' missing manifest_path`)

    const agentName = agent.name.trim()
    if (!/^[a-z][a-z0-9-]{1,48}[a-z0-9]$/.test(agentName)) throw new Error(`invalid cluster agent name '${agentName}'`)
    if (agentNames.has(agentName)) throw new Error(`duplicate cluster agent name '${agentName}'`)
    agentNames.add(agentName)

    const memory = isNonEmptyString(agent.memory) ? agent.memory : 'none'
    if (!['none', 'redis', 'postgres'].includes(memory)) {
      throw new Error(`unsupported memory backend '${memory}' for agent '${agentName}'`)
    }
    if (memory !== 'none') memoryBackends.add(memory)

    const manifestAbsPath = path.resolve(clusterDir, agent.manifest_path)
    if (path.basename(manifestAbsPath) !== 'manifest.json') {
      throw new Error(`manifest_path for agent '${agentName}' must point to manifest.json`)
    }
    if (!isWithin(clusterDir, manifestAbsPath)) {
      throw new Error(`manifest_path for agent '${agentName}' must stay within the cluster directory`)
    }

    let manifestRealPath
    try {
      manifestRealPath = await fsp.realpath(manifestAbsPath)
    } catch {
      throw new Error(`manifest not found for agent '${agentName}': ${agent.manifest_path}`)
    }
    if (!isWithin(clusterRealDir, manifestRealPath)) {
      throw new Error(`manifest_path for agent '${agentName}' resolves outside the cluster directory`)
    }
    const manifestStat = await fsp.stat(manifestRealPath)
    if (!manifestStat.isFile()) throw new Error(`manifest_path for agent '${agentName}' must be a file`)

    const agentDir = path.dirname(manifestRealPath)
    if (isWithin(agentDir, outAbsDir)) {
      throw new Error(`output directory must not overlap agent source directory for '${agentName}'`)
    }

    const validated = validateAgent(agentDir, { strict: !!strict, seenPorts })
    if (!validated.passed || !validated.manifest) throw new Error(`manifest invalid for agent '${agentName}'`)
    if (strict && validated.strictErrors > 0) throw new Error(`strict validation failed for agent '${agentName}'`)

    const manifest = validated.manifest
    if (manifest.name !== agentName) throw new Error(`cluster agent name '${agentName}' does not match manifest.name '${manifest.name}'`)

    if (manifest.mcp_compatible && manifest.mcp_transport === 'stdio') {
      throw new Error(`agent '${agentName}' uses the stdio MCP transport, which cannot run as a Compose service; leave it out of the cluster`)
    }

    const entrypointPath = path.resolve(agentDir, manifest.entrypoint)
    if (!isWithin(agentDir, entrypointPath)) {
      throw new Error(`entrypoint for agent '${agentName}' must stay within the agent directory`)
    }
    let entrypointRealPath
    try {
      entrypointRealPath = await fsp.realpath(entrypointPath)
    } catch {
      throw new Error(`entrypoint '${manifest.entrypoint}' not found for agent '${agentName}'`)
    }
    if (!isWithin(await fsp.realpath(agentDir), entrypointRealPath)) {
      throw new Error(`entrypoint for agent '${agentName}' resolves outside the agent directory`)
    }
    if (!(await fsp.stat(entrypointRealPath)).isFile()) {
      throw new Error(`entrypoint '${manifest.entrypoint}' for agent '${agentName}' must be a file`)
    }

    const agentDestDir = path.join(agentsOutDir, agentName)
    await fsp.rm(agentDestDir, { recursive: true, force: true })
    await fsp.cp(agentDir, agentDestDir, {
      recursive: true,
      filter: (source) => shouldCopyAgentEntry(agentDir, source),
    })
    await fsp.writeFile(path.join(agentDestDir, 'Dockerfile'), dockerfileFor(manifest.runtime, manifest.entrypoint, agentDir), 'utf8')
    files.push(path.join('agents', agentName), path.join('agents', agentName, 'Dockerfile'))

    const env = [`AGENT_ID=${agentName}`]
    if (manifest.mcp_compatible) {
      env.push(`PORT=${manifest.port}`)
      env.push('HOST=0.0.0.0')
      env.push(`HEALTH_PORT=${manifest.port + 10000}`)
    }
    if (memory === 'redis') env.push('REDIS_URL=redis://redis:6379')
    if (memory === 'postgres') env.push('DATABASE_URL=postgresql://hypercode:${POSTGRES_PASSWORD:?Set_POSTGRES_PASSWORD_in_.env}@postgres:5432/hypercode')

    const service = {
      build: { context: `./agents/${agentName}`, dockerfile: 'Dockerfile' },
      environment: env,
      networks: ['agents-net'],
    }
    if (memory !== 'none') service.depends_on = { [memory]: { condition: 'service_healthy' } }
    if (manifest.mcp_compatible) {
      service.ports = [`127.0.0.1:${manifest.port}:${manifest.port}`]
      service.healthcheck = {
        test: httpHealthcheck(manifest.runtime, manifest.port + 10000),
        interval: '10s',
        timeout: '5s',
        retries: 5,
        start_period: '10s',
      }
    }

    services[`agent-${agentName}`] = service
    agents.push({
      name: agentName,
      runtime: manifest.runtime,
      port: manifest.mcp_compatible ? manifest.port : null,
      memory,
    })
  }

  if (memoryBackends.has('redis')) {
    services.redis = {
      image: 'redis:7-alpine',
      healthcheck: {
        test: ['CMD', 'redis-cli', 'ping'],
        interval: '5s',
        timeout: '3s',
        retries: 10,
      },
      networks: ['agents-net'],
    }
  }
  if (memoryBackends.has('postgres')) {
    services.postgres = {
      image: 'postgres:16-alpine',
      environment: [
        'POSTGRES_USER=hypercode',
        'POSTGRES_DB=hypercode',
        'POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?Set_POSTGRES_PASSWORD_in_.env}',
      ],
      volumes: ['postgres-data:/var/lib/postgresql/data'],
      healthcheck: {
        test: ['CMD-SHELL', 'pg_isready -U hypercode -d hypercode'],
        interval: '5s',
        timeout: '3s',
        retries: 10,
      },
      networks: ['agents-net'],
    }
  }

  const compose = {
    services,
    networks: { 'agents-net': {} },
    ...(memoryBackends.has('postgres') ? { volumes: { 'postgres-data': {} } } : {}),
  }
  const composePath = path.join(outAbsDir, 'docker-compose.agents.yml')
  await fsp.writeFile(composePath, dumpYaml(compose), 'utf8')
  files.push('docker-compose.agents.yml')

  const readmePath = path.join(outAbsDir, 'README.md')
  const readme = [
    '# HyperAgent Graduate Bundle',
    '',
    '## Run (standalone)',
    ...(memoryBackends.has('postgres') ? [
      'Create a `.env` file beside the Compose file and set `POSTGRES_PASSWORD` to a strong, private password.',
      'Do not commit that `.env` file.',
      '',
    ] : []),
    '```bash',
    'docker compose -f docker-compose.agents.yml up --pull always -d --build',
    '```',
    '',
    '## Join HyperCode V2.4 network',
    'Find the real network name:',
    '```bash',
    'docker network ls | findstr agents-net',
    '```',
    '',
    'Then edit `docker-compose.agents.yml` to:',
    '```yaml',
    'networks:',
    '  agents-net:',
    '    external: true',
    '    name: hypercode-v2-4_agents-net',
    '```',
    '',
  ].join('\n')
  await fsp.writeFile(readmePath, readme, 'utf8')
  files.push('README.md')

  return {
    outDir: outAbsDir,
    cluster: isNonEmptyString(cluster.cluster) ? cluster.cluster : null,
    agents,
    files,
  }
}

module.exports = { buildGraduateBundle }

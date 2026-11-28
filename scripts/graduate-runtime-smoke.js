#!/usr/bin/env node
// End-to-end smoke test for generated Python/Postgres and Deno/Redis bundles.
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const net = require('node:net')
const { execFileSync } = require('node:child_process')
const { buildGraduateBundle } = require('../cli/lib/graduateBuild')

async function findFreePort(usedPorts = new Set()) {
  for (let port = 3100; port <= 3999; port += 1) {
    if (usedPorts.has(port)) continue
    try {
      await new Promise((resolve, reject) => {
        const server = net.createServer()
        server.once('error', reject)
        server.listen(port, '0.0.0.0', () => server.close(resolve))
      })
      usedPorts.add(port)
      return port
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
    }
  }
  throw new Error('No available ports in the manifest range 3100-3999')
}

function compose(args, cwd, env) {
  return execFileSync('docker', ['compose', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function waitForHealth(url, check) {
  const deadline = Date.now() + 150_000
  let lastError
  while (Date.now() < deadline) {
    // Not AbortSignal.timeout(): its timer is unref'd, so a fetch that never
    // settles lets Node drain the event loop and exit 0 mid-test.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await fetch(url, { signal: controller.signal })
      const body = await response.json()
      if (response.ok && check(body)) return body
      lastError = new Error(`${url}: HTTP ${response.status} ${JSON.stringify(body)}`)
    } catch (error) {
      lastError = error
    } finally {
      clearTimeout(timer)
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw lastError || new Error(`Timed out waiting for ${url}`)
}

async function waitForContainerHealth(project, composeFile, service, cwd, env) {
  const deadline = Date.now() + 90_000
  let lastStatus = 'container not created'
  while (Date.now() < deadline) {
    try {
      const id = compose(['-p', project, '-f', composeFile, 'ps', '-q', service], cwd, env).trim()
      if (id) {
        lastStatus = execFileSync('docker', ['inspect', '--format', '{{.State.Health.Status}}', id], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
        if (lastStatus === 'healthy') return
        if (lastStatus === 'unhealthy') throw new Error(`${service} container is unhealthy`)
      }
    } catch (error) {
      if (error.message.includes('is unhealthy')) throw error
      lastStatus = error.message
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw new Error(`${service} container health did not become healthy: ${lastStatus}`)
}

async function writePythonAgent(root, port) {
  const name = 'python-db-agent'
  const dir = path.join(root, name)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    name,
    version: '0.1.0',
    runtime: 'python',
    entrypoint: 'main.py',
    mcp_compatible: true,
    port,
    health_check: '/health',
    memory: 'postgres',
    tools: [{ name: 'db_smoke_test', description: 'Write and read a PostgreSQL row', input_schema: { type: 'object' } }],
  }, null, 2))
  await fs.writeFile(path.join(dir, 'requirements.txt'), 'psycopg[binary]==3.2.3\n')
  await fs.writeFile(path.join(dir, 'main.py'), `import json\nimport os\nfrom http.server import BaseHTTPRequestHandler, HTTPServer\nfrom threading import Thread\nimport psycopg\n\nclass Handler(BaseHTTPRequestHandler):\n    def do_GET(self):\n        if self.path == '/health':\n            body = json.dumps({'ok': True, 'status': 'healthy'}).encode()\n            self.send_response(200)\n        else:\n            try:\n                with psycopg.connect(os.environ['DATABASE_URL'], connect_timeout=5) as db:\n                    with db.cursor() as cursor:\n                        cursor.execute('CREATE TABLE IF NOT EXISTS smoke_runs (id SERIAL PRIMARY KEY, runtime TEXT NOT NULL)')\n                        cursor.execute('INSERT INTO smoke_runs (runtime) VALUES (%s) RETURNING id', ('python',))\n                        run_id = cursor.fetchone()[0]\n                        cursor.execute('SELECT runtime FROM smoke_runs WHERE id = %s', (run_id,))\n                        runtime = cursor.fetchone()[0]\n                body = json.dumps({'ok': True, 'postgres_runtime': runtime}).encode()\n                self.send_response(200)\n            except Exception as error:\n                body = json.dumps({'ok': False, 'error': str(error)}).encode()\n                self.send_response(500)\n        self.send_header('Content-Type', 'application/json')\n        self.send_header('Content-Length', str(len(body)))\n        self.end_headers()\n        self.wfile.write(body)\n\nThread(target=HTTPServer(('0.0.0.0', int(os.environ['HEALTH_PORT'])), Handler).serve_forever, daemon=True).start()\nHTTPServer(('0.0.0.0', int(os.environ['PORT'])), Handler).serve_forever()\n`)
  return name
}

async function writeDenoAgent(root, port) {
  const name = 'deno-redis-agent'
  const dir = path.join(root, name)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    name,
    version: '0.1.0',
    runtime: 'deno',
    entrypoint: 'main.ts',
    mcp_compatible: true,
    port,
    health_check: '/health',
    memory: 'redis',
    tools: [{ name: 'redis_smoke_test', description: 'Ping Redis', input_schema: { type: 'object' } }],
  }, null, 2))
  await fs.writeFile(path.join(dir, 'main.ts'), `const encoder = new TextEncoder()\nasync function pingRedis() {\n  const connection = await Deno.connect({ hostname: 'redis', port: 6379 })\n  try {\n    connection.write(encoder.encode('*1\\r\\n$4\\r\\nPING\\r\\n'))\n    const buffer = new Uint8Array(128)\n    const count = await connection.read(buffer)\n    return new TextDecoder().decode(buffer.subarray(0, count))\n  } finally {\n    connection.close()\n  }\n}\nDeno.serve({ hostname: '0.0.0.0', port: Number(Deno.env.get('HEALTH_PORT')) }, () => Response.json({ ok: true, status: 'healthy' }))\nDeno.serve({ hostname: '0.0.0.0', port: Number(Deno.env.get('PORT')) }, async () => {\n  try {\n    const response = await pingRedis()\n    return Response.json({ ok: response.includes('PONG'), redis: response.trim() })\n  } catch (error) {\n    return Response.json({ ok: false, error: String(error) }, { status: 500 })\n  }\n})\n`)
  return name
}

async function main() {
  // Fail by default: only a run that reaches the success summary may exit 0.
  process.exitCode = 1
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperagent-runtime-smoke-'))
  const outDir = path.join(root, 'bundle')
  const project = `ha-smoke-${path.basename(root).replace(/[^a-z0-9]/gi, '').toLowerCase()}`
  const composeFile = path.join(outDir, 'docker-compose.agents.yml')
  const env = { ...process.env, POSTGRES_PASSWORD: `smoke-${Date.now()}-temporary` }
  const usedPorts = new Set()
  const ports = { python: await findFreePort(usedPorts), deno: await findFreePort(usedPorts) }
  let composeTouched = false

  try {
    const pythonName = await writePythonAgent(root, ports.python)
    const denoName = await writeDenoAgent(root, ports.deno)
    const clusterPath = path.join(root, 'cluster.json')
    await fs.writeFile(clusterPath, JSON.stringify({
      cluster: 'runtime-smoke',
      agents: [
        { name: pythonName, manifest_path: `${pythonName}/manifest.json`, memory: 'postgres' },
        { name: denoName, manifest_path: `${denoName}/manifest.json`, memory: 'redis' },
      ],
    }, null, 2))

    await buildGraduateBundle({ clusterPath, outDir, strict: true })
    await fs.writeFile(path.join(outDir, '.env'), `POSTGRES_PASSWORD=${env.POSTGRES_PASSWORD}\n`)
    composeTouched = true
    compose(['-p', project, '-f', composeFile, 'config', '--quiet'], outDir, env)
    console.log('Generated Compose configuration is valid.')
    console.log(compose(['-p', project, '-f', composeFile, 'build'], outDir, env))
    console.log(compose(['-p', project, '-f', composeFile, 'up', '--pull', 'always', '-d', '--build'], outDir, env))

    const python = await waitForHealth(`http://127.0.0.1:${ports.python}/`, (body) => body.ok && body.postgres_runtime === 'python')
    const deno = await waitForHealth(`http://127.0.0.1:${ports.deno}/`, (body) => body.ok && body.redis.includes('PONG'))
    await waitForContainerHealth(project, composeFile, 'agent-python-db-agent', outDir, env)
    await waitForContainerHealth(project, composeFile, 'agent-deno-redis-agent', outDir, env)
    console.log(JSON.stringify({
      pythonContainerHealthAndPostgresInsertRead: python,
      denoContainerHealthAndRedisPing: deno,
      containerHealthchecks: 'both agents healthy',
    }, null, 2))
    process.exitCode = 0
  } catch (error) {
    console.error(error.stdout || '')
    console.error(error.stderr || '')
    console.error(error.stack || error)
    if (composeTouched) {
      try {
        console.error('--- Compose logs ---\n' + compose(['-p', project, '-f', composeFile, 'logs', '--no-color'], outDir, env))
      } catch (logError) {
        console.error(logError.stderr || logError.message)
      }
    }
    process.exitCode = 1
  } finally {
    if (composeTouched) {
      try {
        console.log(compose(['-p', project, '-f', composeFile, 'down', '-v', '--remove-orphans'], outDir, env))
      } catch (error) {
        console.error(error.stderr || error.message)
        process.exitCode = 1
      }
    }
    await fs.rm(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

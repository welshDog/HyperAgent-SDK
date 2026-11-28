// HyperAgent MCP Starter — minimal MCP server skeleton
// Replace tool logic with your agent's real behaviour.
//
// Install the MCP SDK before running:
//   npm install @modelcontextprotocol/sdk
//
// Port 3200 follows HyperAgent convention: 3200-3299 = code agents.

const http = require('node:http');

const PORT = Number(process.env.PORT || 3200);
const HEALTH_PORT = Number(process.env.HEALTH_PORT || PORT + 10000);

function helloWorld({ name }) {
  return {
    message: `Hey ${name}, BROski MCP is online! 🤖`,
    status: 'ok',
  };
}

const TOOLS = {
  hello_world: helloWorld,
};

function startHealthServer(port = HEALTH_PORT) {
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/health') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: 'healthy' }));
  });

  server.listen(port, '0.0.0.0');
  return server;
}

async function main() {
  const healthServer = startHealthServer();
  healthServer.on('error', (err) => {
    console.error(`✗ Health server failed on :${HEALTH_PORT}: ${err.message}`);
    process.exit(1);
  });

  let createServer;
  try {
    ({ createServer } = require('@modelcontextprotocol/sdk/server'));
  } catch {
    console.error('✗ Missing dependency: @modelcontextprotocol/sdk');
    console.error('  Run: npm install @modelcontextprotocol/sdk');
    process.exit(1);
  }

  const server = createServer({
    name: 'my-mcp-agent',
    version: '0.1.0',
    tools: TOOLS,
  });

  await server.listen(PORT);
  console.log(`◆ MCP agent listening on :${PORT}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { helloWorld, TOOLS, startHealthServer };

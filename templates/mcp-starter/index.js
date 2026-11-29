// HyperAgent MCP Starter — a minimal MCP server over Streamable HTTP
// Replace tool logic with your agent's real behaviour.
//
// Install dependencies, then run:
//   npm install
//   npm start        → MCP on http://127.0.0.1:3200/mcp
//
// Port 3200 follows HyperAgent convention: 3200-3299 = code agents.
// The server listens on this machine only. Set HOST=0.0.0.0 inside a container.

const http = require('node:http');

const PORT = Number(process.env.PORT || 3200);
const HOST = process.env.HOST || '127.0.0.1';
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

// Browsers send an Origin header. Refusing other sites stops a web page from calling your tools.
function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function reply(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

// Dependencies are loaded here so the health server can be tested without installing them.
function loadMcp() {
  try {
    return {
      ...require('@modelcontextprotocol/sdk/server/mcp.js'),
      ...require('@modelcontextprotocol/sdk/server/streamableHttp.js'),
      ...require('zod'),
    };
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    console.error('✗ Missing dependencies. Run: npm install');
    process.exit(1);
  }
}

function startMcpServer(port = PORT, host = HOST) {
  const { McpServer, StreamableHTTPServerTransport, z } = loadMcp();

  // Stateless: a fresh server and transport for every request.
  function buildServer() {
    const server = new McpServer({ name: 'my-mcp-agent', version: '0.1.0' });
    server.registerTool('hello_world', {
      description: 'Returns a greeting via MCP. Replace this with your real tool.',
      inputSchema: { name: z.string().describe('Who to greet') },
    }, (args) => ({ content: [{ type: 'text', text: JSON.stringify(TOOLS.hello_world(args)) }] }));
    return server;
  }

  const httpServer = http.createServer(async (req, res) => {
    if (!isAllowedOrigin(req.headers.origin)) return reply(res, 403, 'Origin not allowed');
    if (req.url !== '/mcp') return reply(res, 404, 'Not found');
    if (req.method !== 'POST') return reply(res, 405, 'Method not allowed');

    try {
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error(error);
      if (!res.headersSent) reply(res, 500, 'Internal server error');
    }
  });

  httpServer.listen(port, host, () => console.log(`◆ MCP agent listening on http://${host}:${port}/mcp`));
  return httpServer;
}

function main() {
  const fail = (label, port) => (err) => {
    console.error(`✗ ${label} server failed on :${port}: ${err.message}`);
    process.exit(1);
  };
  startHealthServer().on('error', fail('Health', HEALTH_PORT));
  startMcpServer().on('error', fail('MCP', PORT));
}

if (require.main === module) {
  main();
}

module.exports = { helloWorld, TOOLS, startHealthServer, startMcpServer, isAllowedOrigin };

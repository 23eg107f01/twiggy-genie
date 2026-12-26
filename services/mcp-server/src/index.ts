import { createServer } from 'node:http';
import { createMcpApp } from './app.js';

const app = createMcpApp();
const server = createServer(app);
const port = Number(process.env['MCP_SERVER_PORT'] ?? 4100);
server.listen(port, () => process.stdout.write(`MCP server listening on ${port}/mcp\n`));

// Helpers shared by every MCP server and client in the project.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export const toolJson = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

/** Reads the JSON payload out of a tool result. Falls back to the raw text. */
export function parseToolResult(result) {
  const text = (result?.content || [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

/**
 * Serves one stateless MCP request. `buildServer(req)` returns a fresh server
 * for the request, so no session state lives in the transport.
 */
export async function serveMcp(req, res, buildServer) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }));
  }
  const server = await buildServer(req);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

export async function connectMcp(endpoint, { name = 'mindoba-client', headers = {} } = {}) {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers } }));
  return client;
}

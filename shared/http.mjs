// A very small HTTP router on node:http: JSON bodies, CORS, path params and SSE.
import http from 'node:http';
import { loadInternalToken } from './crypto.mjs';

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function send(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  const type = req.headers['content-type'] || '';
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text));
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON');
  }
}

/** Opens a server-sent-events stream and returns a function that pushes one event. */
export function sse(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => clearInterval(ping));
  return (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
}

export function createApp(name) {
  const routes = [];
  const add = (method) => (pattern, handler) => {
    const keys = [];
    const source = pattern.replace(/:[a-zA-Z_]+/g, (key) => {
      keys.push(key.slice(1));
      return '([^/]+)';
    });
    routes.push({ method, regex: new RegExp(`^${source}/?$`), keys, handler });
  };

  const handler = async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();

    const parsed = new URL(req.url, 'http://localhost');
    for (const route of routes) {
      if (route.method !== 'ALL' && route.method !== req.method) continue;
      const match = route.regex.exec(parsed.pathname);
      if (!match) continue;
      req.params = Object.fromEntries(route.keys.map((key, i) => [key, decodeURIComponent(match[i + 1])]));
      req.query = Object.fromEntries(parsed.searchParams);
      try {
        if (req.method === 'POST') req.body = await readBody(req);
        const result = await route.handler(req, res);
        if (result !== undefined && !res.headersSent) send(res, 200, result);
      } catch (error) {
        if (!(error instanceof HttpError)) console.error(`[${name}]`, error);
        send(res, error.status || 500, {
          error: error.code || 'internal_error',
          message: error.message,
          ...(error.extra || {}),
        });
      }
      return;
    }
    send(res, 404, { error: 'not_found', message: `${req.method} ${parsed.pathname}` });
  };

  return {
    get: add('GET'),
    post: add('POST'),
    all: add('ALL'),
    handler,
    listen(port) {
      return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.on('error', reject);
        server.listen(port, '127.0.0.1', () => {
          console.log(`[${name}] http://127.0.0.1:${port}`);
          resolve(server);
        });
      });
    },
  };
}

export const INTERNAL_HEADER = 'x-mindoba-internal';

/** Guards a demo or admin endpoint: only a local service (or the authenticated console) may call it. */
export function requireInternal(req) {
  const token = loadInternalToken();
  if (!token || req.headers[INTERNAL_HEADER] !== token) {
    throw new HttpError(401, 'internal_only', 'This endpoint accepts calls from the Mindoba services only');
  }
}

/** fetch + JSON with a readable error. Calls between local services carry the internal token. */
export async function call(target, { method = 'GET', body, headers = {}, timeout = 15_000 } = {}) {
  const token = target.startsWith('http://127.0.0.1:') ? loadInternalToken() : null;
  const response = await fetch(target, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { [INTERNAL_HEADER]: token } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { ok: response.ok, status: response.status, data };
}

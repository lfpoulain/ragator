import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Pool } from 'pg';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { createRagatorServer } from './server.js';

/** Corps d'un message MCP accepté au plus : des arguments d'outils, jamais un fichier. */
const MAX_MCP_BODY_BYTES = 262_144;

/**
 * Serveur MCP en HTTP (streamable HTTP, sans session) : une instance par requête, servie sur `/mcp` par
 * l'interface web, derrière ses garde-fous (hôte, mot de passe ou réseau de confiance).
 */
export function createMcpHttp(pool: Pool): McpHttpHandler {
  return createMcpHandler(() => createRagatorServer(pool), { maxRequestBodySize: MAX_MCP_BODY_BYTES });
}

/** Passe une requête Node au gestionnaire web standard du SDK, puis recopie sa réponse (JSON ou flux SSE). */
export async function serveMcp(handler: McpHttpHandler, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(key, v);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const request = new Request(new URL(req.url ?? '/mcp', 'http://localhost'), {
    method: req.method ?? 'GET',
    headers,
    signal: abort.signal,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' } : {}),
  } as RequestInit);
  const response = await handler.fetch(request);
  const out: Record<string, string> = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
  response.headers.forEach((value, key) => {
    out[key] = value;
  });
  // Flux SSE : un proxy nginx ne le retient pas.
  if (response.headers.get('content-type')?.startsWith('text/event-stream')) out['X-Accel-Buffering'] = 'no';
  res.writeHead(response.status, out);
  if (!response.body) return void res.end();
  try {
    for await (const chunk of Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)) {
      if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve));
    }
  } catch {
    // Client parti en cours de flux.
  }
  res.end();
}

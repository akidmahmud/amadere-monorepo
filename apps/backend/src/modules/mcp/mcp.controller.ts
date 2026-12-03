import { Controller, Delete, Get, Logger, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { McpToolsService } from './mcp.tools';

/**
 * The Amader MCP server: POST /api/v1/mcp, MCP "Streamable HTTP" transport in
 * its simplest stateless form — every request is one JSON-RPC message (or a
 * batch), answered with plain JSON. No sessions and no server-sent events: a
 * read-only server has nothing to push. See MCP-GUIDE.md.
 *
 * ponytail: hand-rolled instead of @modelcontextprotocol/sdk (no new
 * dependency); covers initialize / tools/list / tools/call / ping. Switch to
 * the SDK if we ever need resources, prompts, sampling or streaming.
 *
 * Access: `Authorization: Bearer <MCP_API_KEY>`. No key configured = MCP off.
 * ponytail: one shared key; per-staff tokens + OAuth (needed for ChatGPT) next.
 */

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS =
  'Read-only data from the Amader e-commerce store (amadere.com, Bangladesh). Money is in BDT (৳). ' +
  'Dates are Asia/Dhaka, YYYY-MM-DD. "Sales" = order total billed incl. delivery, cancelled orders excluded ' +
  '(same as the admin Order Manager). Sources: Website, WhatsApp Official, WhatsApp Personal, Messenger, ' +
  'Telesale, each physical Shop, Wholesale and wholesale channels such as Cash Sale or Daraz. ' +
  'Note: the admin Daily Report uses an 8 PM-to-8 PM business day and splits out delivery, so its daily ' +
  'figures differ from these calendar-day totals.';

type RpcMsg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

const sha = (s: string) => createHash('sha256').update(s).digest();

@Controller('mcp')
export class McpController {
  private readonly log = new Logger('MCP');

  constructor(private readonly tools: McpToolsService) {}

  private authorized(req: Request): boolean {
    const key = process.env.MCP_API_KEY;
    if (!key) return false;
    // Claude's "No sign-in" connector can't set Authorization (reserved for its
    // OAuth), so the key may also come as `x-api-key`.
    const apiKey = req.headers['x-api-key'];
    const got =
      (typeof apiKey === 'string' && apiKey.trim()) ||
      (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    // Compared as hashes so the check takes the same time whatever is sent.
    return timingSafeEqual(sha(got), sha(key));
  }

  // No server-to-client stream and no sessions to end.
  @Get()
  get(@Res() res: Response) {
    res.status(405).set('Allow', 'POST').end();
  }

  @Delete()
  del(@Res() res: Response) {
    res.status(405).set('Allow', 'POST').end();
  }

  @Post()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async post(@Req() req: Request, @Res() res: Response) {
    if (!this.authorized(req)) {
      res
        .status(401)
        .set('WWW-Authenticate', 'Bearer realm="amader-mcp"')
        .json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
      return;
    }
    const body = req.body as RpcMsg | RpcMsg[];
    const msgs = Array.isArray(body) ? body : [body];
    const out = (await Promise.all(msgs.map((m) => this.handle(m)))).filter((x) => x !== null);
    if (!out.length) {
      res.status(202).end(); // only notifications: nothing to answer
      return;
    }
    res.status(200).json(Array.isArray(body) ? out : out[0]);
  }

  private async handle(m: RpcMsg): Promise<object | null> {
    if (!m || typeof m !== 'object' || typeof m.method !== 'string') {
      return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
    }
    if (m.id === undefined || m.id === null) return null; // a notification (e.g. notifications/initialized)
    const ok = (result: object) => ({ jsonrpc: '2.0', id: m.id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });

    switch (m.method) {
      case 'initialize': {
        const asked = String(m.params?.protocolVersion ?? '');
        return ok({
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'amader-store', title: 'Amader Store (read-only)', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({
          tools: this.tools.tools.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          })),
        });
      case 'tools/call': {
        const name = String(m.params?.name ?? '');
        const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
        this.log.log(`tools/call ${name} ${JSON.stringify(args).slice(0, 300)}`);
        try {
          const r = await this.tools.call(name, args);
          if ('error' in r) return ok({ content: [{ type: 'text', text: r.error }], isError: true });
          return ok({ content: [{ type: 'text', text: JSON.stringify(r.result) }] });
        } catch (e) {
          this.log.error(`tools/call ${name} failed`, e instanceof Error ? e.stack : String(e));
          return ok({ content: [{ type: 'text', text: 'The tool failed on the server. Try again or narrow the question.' }], isError: true });
        }
      }
      default:
        return fail(-32601, `Method not found: ${m.method}`);
    }
  }
}

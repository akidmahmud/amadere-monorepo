import { McpController } from './mcp.controller';

/** The MCP protocol layer: auth, handshake, tool list, tool calls, errors. */
function harness(callResult: unknown = { result: { ok: 1 } }) {
  const tools = {
    tools: [{ name: 't1', title: 'T1', description: 'd', inputSchema: { type: 'object' }, run: jest.fn() }],
    call: jest.fn().mockResolvedValue(callResult),
  };
  const c = new McpController(tools as never);
  const send = async (body: unknown, auth = 'Bearer k'.padEnd(40, 'x')) => {
    const res = { code: 0, body: undefined as unknown, headers: {} as Record<string, string> };
    const r = {
      status: (n: number) => ((res.code = n), r),
      set: (k: string, v: string) => ((res.headers[k] = v), r),
      json: (b: unknown) => ((res.body = b), r),
      end: () => r,
    };
    await c.post({ headers: { authorization: auth }, body } as never, r as never);
    return res;
  };
  return { send, tools };
}

describe('McpController', () => {
  beforeEach(() => (process.env.MCP_API_KEY = 'k'.padEnd(33, 'x')));
  const key = () => `Bearer ${process.env.MCP_API_KEY}`;

  it('refuses a wrong key with 401', async () => {
    const { send } = harness();
    const r = await send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'Bearer nope');
    expect(r.code).toBe(401);
  });

  it('accepts the key in an x-api-key header (Claude "No sign-in" connectors)', async () => {
    const { tools } = harness();
    const c = new McpController(tools as never);
    const res = { code: 0 };
    const r = { status: (n: number) => ((res.code = n), r), set: () => r, json: () => r, end: () => r };
    await c.post(
      { headers: { 'x-api-key': process.env.MCP_API_KEY }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } } as never,
      r as never,
    );
    expect(res.code).toBe(200);
  });

  it('is off when no key is configured', async () => {
    delete process.env.MCP_API_KEY;
    const { send } = harness();
    expect((await send({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'Bearer ')).code).toBe(401);
  });

  it('initialize echoes a supported protocol version', async () => {
    const { send } = harness();
    const r = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, key());
    expect(r.body).toMatchObject({ id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } });
  });

  it('lists tools as read-only', async () => {
    const { send } = harness();
    const r = await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, key());
    expect((r.body as { result: { tools: { annotations: { readOnlyHint: boolean } }[] } }).result.tools[0].annotations.readOnlyHint).toBe(true);
  });

  it('a notification gets 202 and no body', async () => {
    const { send } = harness();
    const r = await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, key());
    expect(r.code).toBe(202);
    expect(r.body).toBeUndefined();
  });

  it('tool input errors come back as isError content, not a protocol error', async () => {
    const { send } = harness({ error: 'Dates must be YYYY-MM-DD' });
    const r = await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 't1', arguments: {} } }, key());
    expect(r.body).toEqual({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'Dates must be YYYY-MM-DD' }], isError: true } });
  });

  it('unknown method → -32601', async () => {
    const { send } = harness();
    const r = await send({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, key());
    expect(r.body).toMatchObject({ error: { code: -32601 } });
  });
});

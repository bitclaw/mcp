import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createMcpServer,
  defineTool,
  PROTOCOL_VERSIONS,
  ToolError
} from './index.js';

type Ctx = { userId: string };

const errors: unknown[] = [];

const server = createMcpServer<Ctx>({
  name: 'example',
  version: '1.2.3',
  instructions: 'Call whoami first.',
  onError: error => errors.push(error),
  tools: {
    whoami: defineTool({
      description: 'The caller.',
      input: z.object({}),
      annotations: { readOnlyHint: true },
      run: (ctx: Ctx) => ({ userId: ctx.userId })
    }),
    greet: defineTool({
      description: 'Greets someone.',
      input: z.object({
        name: z.string().min(1),
        times: z.number().int().default(1)
      }),
      run: (_ctx: Ctx, args) => `hello ${args.name}`.repeat(args.times)
    }),
    find: defineTool({
      description: 'Fails like an unknown id.',
      input: z.object({ id: z.string() }),
      run: (_ctx: Ctx, args) => {
        throw new ToolError(`No item with id "${args.id}".`);
      }
    }),
    broken: defineTool({
      description: 'Fails like a bug.',
      input: z.object({}),
      run: async () => {
        throw new Error('database is gone');
      }
    })
  }
});

const ctx: Ctx = { userId: 'u1' };

// id null: a notification.
const rpc = (method: string, params?: object, id: number | null = 1) => ({
  jsonrpc: '2.0',
  ...(id !== null && { id }),
  method,
  ...(params && { params })
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://example.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });

const callText = async (name: string, args?: object) => {
  const answer = (await server.handleMessage(
    ctx,
    rpc('tools/call', { name, arguments: args })
  )) as { result: { content: { text: string }[]; isError: boolean } };
  return {
    text: answer.result.content[0]?.text,
    isError: answer.result.isError
  };
};

describe('handleMessage', () => {
  test('initialize echoes a supported version and describes the server', async () => {
    const answer = await server.handleMessage(
      ctx,
      rpc('initialize', { protocolVersion: '2025-03-26' })
    );
    expect(answer).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'example', version: '1.2.3' },
        instructions: 'Call whoami first.'
      }
    });
  });

  test('initialize offers the newest version for an unknown one', async () => {
    const answer = (await server.handleMessage(
      ctx,
      rpc('initialize', { protocolVersion: '1999-01-01' })
    )) as { result: { protocolVersion: string } };
    expect(answer.result.protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
  });

  test('a notification gets no answer', async () => {
    expect(
      await server.handleMessage(
        ctx,
        rpc('notifications/initialized', undefined, null)
      )
    ).toBeNull();
  });

  test('ping answers an empty result', async () => {
    expect(await server.handleMessage(ctx, rpc('ping'))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {}
    });
  });

  test('tools/list gives JSON schemas of the input and the annotations', async () => {
    const answer = (await server.handleMessage(ctx, rpc('tools/list'))) as {
      result: {
        tools: {
          name: string;
          inputSchema: { required?: string[] };
          annotations?: object;
        }[];
      };
    };
    const names = answer.result.tools.map(tool => tool.name);
    expect(names).toEqual(['whoami', 'greet', 'find', 'broken']);
    const greet = answer.result.tools[1];
    // A default makes the field optional for the caller.
    expect(greet?.inputSchema.required).toEqual(['name']);
    expect(answer.result.tools[0]?.annotations).toEqual({ readOnlyHint: true });
    expect(greet && 'annotations' in greet).toBe(false);
  });

  test('tools/call runs the tool with the context and parsed arguments', async () => {
    expect(await callText('whoami')).toEqual({
      text: JSON.stringify({ userId: 'u1' }, null, 2),
      isError: false
    });
    expect(await callText('greet', { name: 'Ada', times: 2 })).toEqual({
      text: 'hello Adahello Ada',
      isError: false
    });
  });

  test('invalid arguments are a tool error the agent can read', async () => {
    const { text, isError } = await callText('greet', { name: '' });
    expect(isError).toBe(true);
    expect(text).toStartWith('Invalid arguments:');
  });

  test('a ToolError message goes to the agent', async () => {
    expect(await callText('find', { id: 'x' })).toEqual({
      text: 'No item with id "x".',
      isError: true
    });
  });

  test('an unknown tool is a protocol error', async () => {
    expect(
      await server.handleMessage(ctx, rpc('tools/call', { name: 'toString' }))
    ).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: 'Unknown tool' }
    });
  });

  test('an unknown method and an invalid request are protocol errors', async () => {
    expect(
      await server.handleMessage(ctx, rpc('resources/list'))
    ).toMatchObject({
      error: { code: -32601 }
    });
    expect(
      await server.handleMessage(ctx, { id: 1, method: 'ping' })
    ).toMatchObject({
      id: null,
      error: { code: -32600 }
    });
  });
});

describe('handleRequest', () => {
  test('answers a POST with JSON', async () => {
    const response = await server.handleRequest(post(rpc('ping')), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {}
    });
  });

  test('refuses GET: no stream is offered', async () => {
    const response = await server.handleRequest(
      new Request('https://example.com/mcp'),
      ctx
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  test('answers 202 to notifications only', async () => {
    const response = await server.handleRequest(
      post(rpc('notifications/initialized', undefined, null)),
      ctx
    );
    expect(response.status).toBe(202);
  });

  test('answers a batch with an array, skipping notifications', async () => {
    const response = await server.handleRequest(
      post([
        rpc('ping', undefined, 1),
        rpc('notifications/x', undefined, null),
        rpc('ping', undefined, 2)
      ]),
      ctx
    );
    const answers = (await response.json()) as { id: number }[];
    expect(answers.map(answer => answer.id)).toEqual([1, 2]);
  });

  test('a body that is not JSON is a parse error', async () => {
    const response = await server.handleRequest(post('{nope'), ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32700 } });
  });

  test('a body over the cap is refused', async () => {
    const response = await server.handleRequest(
      post(rpc('ping', { pad: 'x'.repeat(200) })),
      ctx,
      {
        maxBodyBytes: 100
      }
    );
    expect(response.status).toBe(413);
  });

  test('an unsupported protocol version header is refused', async () => {
    const response = await server.handleRequest(
      post(rpc('ping'), { 'mcp-protocol-version': '1999-01-01' }),
      ctx
    );
    expect(response.status).toBe(400);
    const ok = await server.handleRequest(
      post(rpc('ping'), { 'mcp-protocol-version': '2025-06-18' }),
      ctx
    );
    expect(ok.status).toBe(200);
  });

  test('an error a tool throws is reported and answered 500 without its message', async () => {
    errors.length = 0;
    const response = await server.handleRequest(
      post(rpc('tools/call', { name: 'broken' })),
      ctx
    );
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain('Internal error');
    expect(body).not.toContain('database is gone');
    expect(errors).toHaveLength(1);
  });
});

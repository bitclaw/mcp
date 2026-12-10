import { z } from 'zod';

// MCP over stateless Streamable HTTP: every message is a POST answered with
// plain JSON, no session id and no SSE stream. Tools only.
// https://modelcontextprotocol.io/specification

/** Protocol versions this server speaks, newest first. */
export const PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
] as const;

/** Hints a client may show or act on. None of them is enforced. */
export type ToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type Tool<Ctx, S extends z.ZodType = z.ZodType> = {
  description: string;
  input: S;
  annotations?: ToolAnnotations;
  /**
   * Returns the result: a string is sent as is, anything else as indented
   * JSON. Throw a ToolError to answer with a message the agent can act on.
   */
  run: (ctx: Ctx, args: z.infer<S>) => unknown;
};

/**
 * A failure the agent should read and correct, such as an unknown id. The
 * message is sent to the client; any other error is logged and answered as
 * "Internal error".
 */
export class ToolError extends Error {
  override name = 'ToolError';
}

/** Types one tool: the input schema types the arguments of `run`. */
export const defineTool = <Ctx, S extends z.ZodType>(
  tool: Tool<Ctx, S>
): Tool<Ctx, S> => tool;

export type McpServerOptions<Ctx> = {
  /** Sent as serverInfo.name. */
  name: string;
  version: string;
  /** Tells the agent how to start, for example which tool to call first. */
  instructions?: string;
  // any: each tool has its own schema, which a common type cannot name.
  tools: Record<string, Tool<Ctx, any>>;
  /** Called with an error a tool threw that is not a ToolError. */
  onError?: (error: unknown) => void;
};

export type HandleRequestOptions = {
  /** Larger bodies get 413. Default 1 MiB. */
  maxBodyBytes?: number;
};

export type JsonRpcId = string | number | null;

const requestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.looseObject({}).optional()
});

const callSchema = z.object({
  name: z.string(),
  arguments: z.unknown().optional()
});

const initializeSchema = z.object({ protocolVersion: z.string() });

const result = (id: JsonRpcId, value: unknown) => ({
  jsonrpc: '2.0' as const,
  id,
  result: value
});

const failure = (id: JsonRpcId, code: number, message: string) => ({
  jsonrpc: '2.0' as const,
  id,
  error: { code, message }
});

const text = (value: string, isError = false) => ({
  content: [{ type: 'text', text: value }],
  isError
});

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

const isSupportedVersion = (version: string) =>
  (PROTOCOL_VERSIONS as readonly string[]).includes(version);

export const createMcpServer = <Ctx>(options: McpServerOptions<Ctx>) => {
  const { tools, onError = error => console.error('MCP tool failed', error) } =
    options;

  const listTools = () =>
    Object.entries(tools).map(([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.input, {
        io: 'input',
        unrepresentable: 'any'
      }),
      ...(tool.annotations && { annotations: tool.annotations })
    }));

  const callTool = async (ctx: Ctx, params: unknown) => {
    const call = callSchema.safeParse(params);
    if (!call.success || !Object.hasOwn(tools, call.data.name)) return null;
    const tool = tools[call.data.name] as Tool<Ctx>;
    // A failed tool is a result with isError, not a protocol error: the agent
    // should read the message and correct its call.
    const args = tool.input.safeParse(call.data.arguments ?? {});
    if (!args.success) {
      return text(`Invalid arguments: ${z.prettifyError(args.error)}`, true);
    }
    try {
      const value = await tool.run(ctx, args.data);
      return text(
        typeof value === 'string' ? value : JSON.stringify(value, null, 2)
      );
    } catch (error) {
      if (error instanceof ToolError) return text(error.message, true);
      throw error;
    }
  };

  /**
   * Answers one JSON-RPC message. Returns null for a notification, which
   * gets no answer. Throws what a tool threw, other than a ToolError.
   */
  const handleMessage = async (
    ctx: Ctx,
    raw: unknown
  ): Promise<object | null> => {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) return failure(null, -32600, 'Invalid request');
    const { id, method, params } = parsed.data;
    if (id === undefined) return null;

    switch (method) {
      case 'initialize': {
        const requested = initializeSchema.safeParse(params);
        const protocolVersion =
          requested.success &&
          isSupportedVersion(requested.data.protocolVersion)
            ? requested.data.protocolVersion
            : PROTOCOL_VERSIONS[0];
        return result(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: options.name, version: options.version },
          ...(options.instructions && { instructions: options.instructions })
        });
      }
      case 'ping':
        return result(id, {});
      case 'tools/list':
        return result(id, { tools: listTools() });
      case 'tools/call': {
        const called = await callTool(ctx, params);
        return called
          ? result(id, called)
          : failure(id, -32602, 'Unknown tool');
      }
      default:
        return failure(id, -32601, `Method not found: ${method}`);
    }
  };

  /**
   * Answers one HTTP request to the MCP endpoint. Authenticate first and pass
   * what the tools need as ctx: this function trusts the caller.
   */
  const handleRequest = async (
    request: Request,
    ctx: Ctx,
    requestOptions: HandleRequestOptions = {}
  ): Promise<Response> => {
    if (request.method !== 'POST') {
      // No server-to-client stream is offered.
      return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    }
    // Sent after initialize; an unknown version is refused (spec 2025-06-18).
    const version = request.headers.get('mcp-protocol-version');
    if (version && !isSupportedVersion(version)) {
      return Response.json(
        failure(null, -32600, `Unsupported protocol version: ${version}`),
        { status: 400 }
      );
    }
    const maxBodyBytes = requestOptions.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > maxBodyBytes) return new Response(null, { status: 413 });
    const body = await request.text();
    if (new TextEncoder().encode(body).length > maxBodyBytes) {
      return new Response(null, { status: 413 });
    }

    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return Response.json(failure(null, -32700, 'Parse error'), {
        status: 400
      });
    }

    try {
      // Batches were allowed up to protocol 2025-03-26.
      const messages = Array.isArray(message) ? message : [message];
      const answers: object[] = [];
      for (const one of messages) {
        const answer = await handleMessage(ctx, one);
        if (answer) answers.push(answer);
      }
      // Only notifications: nothing to answer.
      if (answers.length === 0) return new Response(null, { status: 202 });
      return Response.json(Array.isArray(message) ? answers : answers[0]);
    } catch (error) {
      onError(error);
      return Response.json(failure(null, -32603, 'Internal error'), {
        status: 500
      });
    }
  };

  return { handleMessage, handleRequest, listTools };
};

export type McpServer<Ctx> = ReturnType<typeof createMcpServer<Ctx>>;

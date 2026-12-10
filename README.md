# @bitclaw/mcp

A [Model Context Protocol](https://modelcontextprotocol.io/specification) server for your web app, in one file: tools defined with zod schemas, one `Request` in, one `Response` out. Stateless Streamable HTTP with plain JSON answers: no sessions, no SSE stream, no SDK. Works in any runtime with the Fetch API: Bun, Node, Deno, Cloudflare Workers.

> Part of [Warpkit](https://warpkit.dev/?utm_source=github&utm_medium=readme), my TypeScript SaaS starter.
> I'm open for consulting on this kind of work: [bitclaw.com/hire](https://bitclaw.com/hire?utm_source=github&utm_medium=readme).

## Install

```bash
npm install @bitclaw/mcp zod
```

zod 4 is a peer dependency: your tool schemas and the package share one copy.

## Define a server

```ts
import { createMcpServer, defineTool, ToolError } from '@bitclaw/mcp';
import { z } from 'zod';

type Ctx = { userId: string };

export const mcp = createMcpServer<Ctx>({
  name: 'acme',
  version: '1.0.0',
  instructions: 'Call list_projects first, then get_project with an id.',
  tools: {
    list_projects: defineTool({
      description: 'Projects of the account, newest first.',
      input: z.object({}),
      annotations: { readOnlyHint: true },
      run: (ctx: Ctx) => listProjects(ctx.userId)
    }),
    get_project: defineTool({
      description: 'One project, by id.',
      input: z.object({ id: z.string().describe('Project id, from list_projects.') }),
      annotations: { readOnlyHint: true },
      run: async (ctx: Ctx, args) => {
        const project = await getProject(ctx.userId, args.id);
        if (!project) throw new ToolError(`No project with id "${args.id}".`);
        return project;
      }
    })
  }
});
```

- `input` is checked before `run`; a failed check answers the agent with the zod error, so it can correct the call. `args` is typed from the schema.
- `run` returns the result: a string is sent as is, anything else as indented JSON.
- Throw a `ToolError` for a failure the agent should read, such as an unknown id. Any other error is passed to `onError` (default `console.error`) and answered as `Internal error`, so internals never reach the client.
- `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `title`) are hints a client may show. They enforce nothing: check permissions in `run`.

## Serve it

Authenticate first, then pass what the tools need as the context. The package trusts the caller: it has no auth of its own.

```ts
// Any route that receives a Request: TanStack Start, Hono, Next.js, Bun.serve.
export const POST = async (request: Request) => {
  const user = await userFromApiKey(request.headers.get('authorization'));
  if (!user) {
    return Response.json(
      { error: 'Send an API key: Authorization: Bearer <key>' },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } }
    );
  }
  return mcp.handleRequest(request, { userId: user.id }, { maxBodyBytes: 256 * 1024 });
};
export const GET = POST; // answered 405: no stream is offered
```

`handleRequest`:

| Request | Response |
|---|---|
| not `POST` | `405`, `Allow: POST` |
| `MCP-Protocol-Version` header with an unsupported version | `400` |
| body over `maxBodyBytes` (default 1 MiB) | `413` |
| body that is not JSON | `400`, JSON-RPC `-32700` |
| only notifications | `202`, no body |
| a message, or a batch (protocol 2025-03-26 and older) | `200` with the answer, or an array of answers |
| a tool threw something other than a `ToolError` | `500`, JSON-RPC `-32603` |

`mcp.handleMessage(ctx, message)` answers one parsed JSON-RPC message (or `null` for a notification), for a transport of your own. `mcp.listTools()` returns what `tools/list` sends, for docs or tests.

## Protocol

Methods: `initialize`, `ping`, `tools/list`, `tools/call`. Versions: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` (`PROTOCOL_VERSIONS`). `initialize` echoes the client's version when supported and offers the newest otherwise.

Not included: resources, prompts, sampling, server-to-client streams, sessions. A server that needs them wants the official SDK.

## Security

- Use an auth that a browser cannot send for the user, such as an API key in `Authorization`. Never accept the session cookie on this endpoint, or any page the user visits could call your tools.
- Rate-limit failed authentication by address, and tool calls per key.
- Mark tools that change data with `readOnlyHint: false`, and tools that cannot be undone with `destructiveHint: true`; tell the agent in the description to ask the user first.

## License

MIT

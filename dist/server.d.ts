import { z } from 'zod';
/** Protocol versions this server speaks, newest first. */
export declare const PROTOCOL_VERSIONS: readonly ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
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
export declare class ToolError extends Error {
    name: string;
}
/** Types one tool: the input schema types the arguments of `run`. */
export declare const defineTool: <Ctx, S extends z.ZodType>(tool: Tool<Ctx, S>) => Tool<Ctx, S>;
export type McpServerOptions<Ctx> = {
    /** Sent as serverInfo.name. */
    name: string;
    version: string;
    /** Tells the agent how to start, for example which tool to call first. */
    instructions?: string;
    tools: Record<string, Tool<Ctx, any>>;
    /** Called with an error a tool threw that is not a ToolError. */
    onError?: (error: unknown) => void;
};
export type HandleRequestOptions = {
    /** Larger bodies get 413. Default 1 MiB. */
    maxBodyBytes?: number;
};
export type JsonRpcId = string | number | null;
export declare const createMcpServer: <Ctx>(options: McpServerOptions<Ctx>) => {
    handleMessage: (ctx: Ctx, raw: unknown) => Promise<object | null>;
    handleRequest: (request: Request, ctx: Ctx, requestOptions?: HandleRequestOptions) => Promise<Response>;
    listTools: () => {
        annotations?: ToolAnnotations | undefined;
        name: string;
        description: string;
        inputSchema: z.core.ZodStandardJSONSchemaPayload<any>;
    }[];
};
export type McpServer<Ctx> = ReturnType<typeof createMcpServer<Ctx>>;
//# sourceMappingURL=server.d.ts.map
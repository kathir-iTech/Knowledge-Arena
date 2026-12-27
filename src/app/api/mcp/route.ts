import { NextRequest, NextResponse } from 'next/server';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { enforceRateLimit, getClientIp, Limits } from '@/lib/rate-limiter';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Accept, mcp-session-id, mcp-protocol-version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'mcp-session-id, mcp-protocol-version',
  'Access-Control-Max-Age': '86400',
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function createMcpServer(): Server {
  const server = new Server(
    {
      name: 'quorena-mcp',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'get_arena_status',
        description: 'Check whether the Quorena MCP server endpoint is live.',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === 'get_arena_status') {
      return {
        content: [
          {
            type: 'text',
            text: 'Quorena MCP is live!',
          },
        ],
      };
    }

    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Unknown tool: ${request.params.name}`,
        },
      ],
    };
  });

  return server;
}

async function handleMcpRequest(req: NextRequest): Promise<Response> {
  const ip = getClientIp(req);
  const rateLimitResponse = await enforceRateLimit(`mcp:${ip}`, Limits.MCP_PER_IP, {
    actor: ip,
    target: 'api:mcp',
  });
  if (rateLimitResponse) return withCors(rateLimitResponse);

  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  let keepOpenForStream = false;
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(req);
    const isSse = response.headers.get('content-type')?.includes('text/event-stream') ?? false;
    if (isSse) {
      keepOpenForStream = true;
      req.signal.addEventListener(
        'abort',
        () => {
          void server.close().catch(() => {});
        },
        { once: true }
      );
    }
    return withCors(response);
  } catch (err) {
    console.error('[MCP] Request handling error:', err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: 'Internal MCP server error',
        },
        id: null,
      },
      { status: 500, headers: CORS_HEADERS }
    );
  } finally {
    if (!keepOpenForStream) {
      await server.close().catch(() => {});
    }
  }
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(req: NextRequest) {
  return handleMcpRequest(req);
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;
  return handleMcpRequest(req);
}

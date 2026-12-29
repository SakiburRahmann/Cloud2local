import { NextRequest, NextResponse } from 'next/server';
import { getRelayStore } from '@/lib/relay-store';
import { TOOL_SPECS } from '@/lib/protocol';
import { extractBearerToken, normalizeToolCall } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcOk(id: string | number | null | undefined, result: unknown) {
  return NextResponse.json({ jsonrpc: '2.0', id: id ?? null, result });
}

function rpcErr(id: string | number | null | undefined, code: number, message: string, status = 200) {
  return NextResponse.json(
    { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
    { status }
  );
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const token = extractBearerToken(req.headers.get('authorization'));
  const store = getRelayStore();
  const auth = store.authenticate(id, token);

  if (!auth) {
    return rpcErr(null, -32001, 'Unauthorized or session not found.', 401);
  }
  if (auth.session.revoked) {
    return rpcErr(null, -32002, 'Session has been revoked.', 410);
  }

  let body: JsonRpcRequest;
  try {
    body = await req.json();
  } catch {
    return rpcErr(null, -32700, 'Parse error.', 400);
  }

  const method = body.method;
  if (method === 'initialize') {
    return rpcOk(body.id, {
      protocolVersion: '2025-03-26',
      serverInfo: {
        name: 'deskline-relay',
        version: '1.0.0',
      },
      capabilities: {
        tools: {},
      },
    });
  }

  // Per MCP / JSON-RPC 2.0 spec, notifications (like notifications/initialized) must not receive an error response
  if (method === 'notifications/initialized' || (typeof method === 'string' && method.startsWith('notifications/'))) {
    return new NextResponse(null, { status: 202 });
  }

  if (method === 'ping') {
    return rpcOk(body.id, {});
  }

  if (method === 'tools/list') {
    return rpcOk(body.id, {
      tools: TOOL_SPECS.map((spec) => ({
        name: spec.name,
        description: spec.description,
        inputSchema: spec.inputSchema,
      })),
    });
  }

  if (method === 'tools/call') {
    const params = body.params ?? {};
    const normalized = normalizeToolCall(params.name, params.arguments);
    if (!normalized.ok) {
      return rpcErr(body.id, -32602, normalized.error);
    }

    const call = store.enqueueCall(auth.session, normalized.tool, normalized.args, 'mcp-client');
    if (call.status === 'blocked') {
      return rpcOk(body.id, {
        isError: true,
        content: [{ type: 'text', text: call.reason || 'Blocked by session policy.' }],
      });
    }

    const resolved = await store.waitForCall(call.id, 45_000);
    if (!resolved) {
      return rpcOk(body.id, {
        isError: false,
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                callId: call.id,
                status: call.status,
                message: 'Queued on Deskline relay. Waiting for host approval or local daemon execution.',
              },
              null,
              2
            ),
          },
        ],
      });
    }

    return rpcOk(body.id, {
      isError: resolved.status !== 'completed',
      content: [
        {
          type: 'text',
          text: JSON.stringify(resolved.result ?? { status: resolved.status, reason: resolved.reason }, null, 2),
        },
      ],
    });
  }

  return rpcErr(body.id, -32601, `Method "${String(method)}" not found.`);
}

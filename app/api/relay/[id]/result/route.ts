import { NextRequest, NextResponse } from 'next/server';
import { getRelayStore } from '@/lib/relay-store';
import { extractBearerToken } from '@/lib/security';
import { ToolCallResult } from '@/lib/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const token = extractBearerToken(req.headers.get('authorization'));
  const store = getRelayStore();
  const auth = store.authenticate(id, token);

  if (!auth || auth.role !== 'host') {
    return NextResponse.json({ error: 'Host authorization required.' }, { status: 403 });
  }
  if (auth.session.revoked) {
    return NextResponse.json({ error: 'Session has been revoked.' }, { status: 410 });
  }

  let body: { callId?: unknown; ok?: unknown; result?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  if (typeof body.callId !== 'string') {
    return NextResponse.json({ error: 'callId is required.' }, { status: 400 });
  }

  const ok = body.ok !== false;
  const result =
    body.result && typeof body.result === 'object' && !Array.isArray(body.result)
      ? (body.result as ToolCallResult)
      : { message: String(body.result ?? '') };

  const call = store.completeCall(auth.session, body.callId, ok, result);
  if (!call) {
    return NextResponse.json({ error: 'Tool call not found.' }, { status: 404 });
  }

  return NextResponse.json({ call });
}

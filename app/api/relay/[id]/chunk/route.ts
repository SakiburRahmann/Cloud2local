import { NextRequest, NextResponse } from 'next/server';
import { getRelayStore } from '@/lib/relay-store';
import { extractBearerToken } from '@/lib/security';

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

  let body: { callId?: unknown; stream?: unknown; data?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  if (typeof body.callId !== 'string' || typeof body.data !== 'string') {
    return NextResponse.json({ error: 'callId and data strings are required.' }, { status: 400 });
  }

  const stream = body.stream === 'stderr' ? 'stderr' : 'stdout';
  const call = store.appendCallChunk(auth.session, body.callId, stream, body.data.slice(0, 16_384));
  if (!call) {
    return NextResponse.json({ error: 'Tool call not found.' }, { status: 404 });
  }

  return NextResponse.json({ ok: true });
}

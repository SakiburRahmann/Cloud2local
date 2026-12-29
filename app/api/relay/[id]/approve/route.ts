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

  let body: { callId?: unknown; approve?: unknown; reason?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  if (typeof body.callId !== 'string' || typeof body.approve !== 'boolean') {
    return NextResponse.json(
      { error: 'callId (string) and approve (boolean) are required.' },
      { status: 400 }
    );
  }

  const reason = typeof body.reason === 'string' ? body.reason : undefined;
  const call = store.decideCall(auth.session, body.callId, body.approve, reason);
  if (!call) {
    return NextResponse.json({ error: 'Tool call not found.' }, { status: 404 });
  }

  return NextResponse.json({ call });
}

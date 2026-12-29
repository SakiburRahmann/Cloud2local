import { NextRequest, NextResponse } from 'next/server';
import { getRelayStore } from '@/lib/relay-store';
import { extractBearerToken } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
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

  const calls = store.claimQueuedCalls(auth.session, 5);
  return NextResponse.json({ calls });
}

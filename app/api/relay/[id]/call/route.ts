import { NextRequest, NextResponse } from 'next/server';
import { getRelayStore } from '@/lib/relay-store';
import { extractBearerToken, normalizeToolCall } from '@/lib/security';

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

  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized or session not found.' }, { status: 401 });
  }
  if (auth.session.revoked) {
    return NextResponse.json({ error: 'Session has been revoked.' }, { status: 410 });
  }

  let body: { tool?: unknown; args?: unknown; source?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const normalized = normalizeToolCall(body.tool, body.args);
  if (!normalized.ok) {
    return NextResponse.json({ error: normalized.error }, { status: 400 });
  }

  const source =
    typeof body.source === 'string' && body.source.trim()
      ? body.source.trim()
      : auth.role === 'host'
        ? 'console-test'
        : 'cloud-agent';

  const call = store.enqueueCall(auth.session, normalized.tool, normalized.args, source);
  const wait = req.nextUrl.searchParams.get('wait') === 'true';

  if (
    wait &&
    call.status !== 'blocked' &&
    call.status !== 'denied' &&
    call.status !== 'completed' &&
    call.status !== 'error'
  ) {
    const resolved = await store.waitForCall(call.id, 45_000);
    if (resolved) {
      return NextResponse.json({ call: resolved, waited: true });
    }
    return NextResponse.json(
      {
        call,
        waited: true,
        timeout: true,
        note: 'Call is still pending approval or waiting for the local host daemon to respond.',
      },
      { status: 202 }
    );
  }

  return NextResponse.json({ call }, { status: call.status === 'blocked' ? 403 : 201 });
}

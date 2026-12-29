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

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const transport =
    body.transport === 'desktop'
      ? 'desktop'
      : body.transport === 'browser'
        ? 'browser'
        : 'daemon';
  const host = store.recordHeartbeat(auth.session, {
    transport,
    hostname: typeof body.hostname === 'string' ? body.hostname : undefined,
    platform: typeof body.platform === 'string' ? body.platform : undefined,
    workspaceRoot: typeof body.workspaceRoot === 'string' ? body.workspaceRoot : undefined,
    fullAccess: Boolean(body.fullAccess),
    nodeVersion: typeof body.nodeVersion === 'string' ? body.nodeVersion : undefined,
    gitBranch: typeof body.gitBranch === 'string' ? body.gitBranch : undefined,
  });

  return NextResponse.json({ ok: true, host });
}

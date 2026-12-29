import { NextRequest, NextResponse } from 'next/server';
import { getRelayStore } from '@/lib/relay-store';
import { extractBearerToken } from '@/lib/security';
import { PermissionMode } from '@/lib/protocol';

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

  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized or session not found.' }, { status: 401 });
  }

  return NextResponse.json({ session: store.toSnapshot(auth.session, auth.role) });
}

export async function PATCH(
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

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const patch: {
    name?: string;
    permissionMode?: PermissionMode;
    blockedPatterns?: string[];
    revoked?: boolean;
    rotateAgentToken?: boolean;
  } = {};

  if (typeof body.name === 'string') patch.name = body.name;
  if (
    body.permissionMode === 'ask' ||
    body.permissionMode === 'auto_safe' ||
    body.permissionMode === 'full_access'
  ) {
    patch.permissionMode = body.permissionMode;
  }
  if (Array.isArray(body.blockedPatterns)) {
    patch.blockedPatterns = body.blockedPatterns
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  if (body.revoked === true) patch.revoked = true;
  if (body.rotateAgentToken === true) patch.rotateAgentToken = true;

  const updated = store.updateSession(auth.session, patch);
  return NextResponse.json({ session: updated });
}

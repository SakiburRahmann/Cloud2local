import { NextRequest, NextResponse } from 'next/server';
import { getRelayStore } from '@/lib/relay-store';
import { PermissionMode } from '@/lib/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  let body: { name?: unknown; permissionMode?: unknown } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const name = typeof body.name === 'string' ? body.name : undefined;
  const permissionMode =
    body.permissionMode === 'ask' ||
    body.permissionMode === 'auto_safe' ||
    body.permissionMode === 'full_access'
      ? (body.permissionMode as PermissionMode)
      : 'auto_safe';

  const store = getRelayStore();
  const { session, snapshot } = store.createSession({ name, permissionMode });

  return NextResponse.json(
    {
      session: snapshot,
      hostToken: session.hostToken,
      agentToken: session.agentToken,
    },
    { status: 201 }
  );
}

import { NextResponse } from 'next/server';
import { getDaemonScriptSource } from '@/lib/daemon-template';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const source = getDaemonScriptSource();
  return new NextResponse(source, {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Disposition': 'attachment; filename="deskline-agent.mjs"',
      'Cache-Control': 'no-store',
    },
  });
}

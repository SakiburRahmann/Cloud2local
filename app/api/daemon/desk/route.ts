import { NextResponse } from 'next/server';
import { getDeskBashHelperSource } from '@/lib/daemon-template';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const source = getDeskBashHelperSource();
  return new NextResponse(source, {
    headers: {
      'Content-Type': 'text/x-shellscript; charset=utf-8',
      'Content-Disposition': 'attachment; filename="desk"',
      'Cache-Control': 'no-store',
    },
  });
}

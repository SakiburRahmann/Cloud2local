import fs from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { buildZipBuffer, ZipEntryInput } from '@/lib/zip';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DESKTOP_ROOT = path.resolve(process.cwd(), 'desktop');

async function collectFiles(dir: string, out: ZipEntryInput[] = []): Promise<ZipEntryInput[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name.startsWith('.')) {
      continue;
    }
    const full = path.resolve(dir, entry.name);
    if (!full.startsWith(DESKTOP_ROOT + path.sep)) {
      continue;
    }
    if (entry.isDirectory()) {
      await collectFiles(full, out);
    } else if (entry.isFile()) {
      const data = await fs.readFile(full);
      const rel = path.relative(DESKTOP_ROOT, full).replace(/\\/g, '/');
      out.push({ name: `deskline-desktop/${rel}`, data });
    }
  }
  return out;
}

export async function GET() {
  try {
    const entries = await collectFiles(DESKTOP_ROOT);
    const zip = buildZipBuffer(entries);
    return new NextResponse(new Uint8Array(zip), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="deskline-desktop-tauri.zip"',
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unable to package desktop app.' },
      { status: 500 }
    );
  }
}

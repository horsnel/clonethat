import { NextRequest, NextResponse } from 'next/server'
import { storage } from '@/lib/cloner/storage'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Download a gallery bundle ZIP (games/, zips/, catalog.md). */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  if (!/^[a-z0-9]{4,24}$/i.test(id)) {
    return NextResponse.json({ error: 'Invalid gallery id' }, { status: 400 })
  }
  try {
    const buf = await storage.read(`galleries/${id}/bundle.zip`)
    return new NextResponse(new Uint8Array(buf), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="gallery-${id}.zip"`,
        'Content-Length': String(buf.length),
      },
    })
  } catch {
    return NextResponse.json({ error: 'Gallery bundle not found or expired.' }, { status: 404 })
  }
}

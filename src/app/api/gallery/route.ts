import { NextRequest, NextResponse } from 'next/server'
import { cloneGallery } from '@/lib/cloner/gallery'
import { validateTargetUrl } from '@/lib/cloner/fetcher'
import { createJob, updateJob } from '@/lib/cloner/jobs'
import { clientIp, rateLimit } from '@/lib/ratelimit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

/**
 * Gallery auto-clone: discovers every template on a gallery page (detail-view
 * iframes => live app URLs), clones each with runtime asset capture, and
 * persists a bundle (games/, zips/, catalog.md, bundle.zip) under
 * galleries/<id>/ via the storage seam.
 *
 * Like /api/clone this starts a BACKGROUND job and returns { jobId } at once —
 * a full gallery takes many minutes. Poll /api/jobs/<id>; when done, the job
 * carries galleryId, and the bundle downloads at /api/gallery/<galleryId>/download.
 */

const GALLERY_RATE_LIMIT = Math.max(1, Number(process.env.GALLERY_RATE_LIMIT ?? 5))
const WINDOW_MS = 60 * 60 * 1000
const TOTAL_STEPS = 3

export async function POST(req: NextRequest) {
  try {
    let body: {
      url?: string
      consent?: boolean
      maxTemplates?: number
      itemUrlParam?: string
      cardSelector?: string
      iframeSelector?: string
      titleSelector?: string
      descSelector?: string
      slugPattern?: string
    }
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid request body.' }, { status: 400 })
    }

    // Same consent gate as /api/clone — never a one-click scraping kit.
    if (body.consent !== true) {
      return NextResponse.json(
        { ok: false, error: 'You must confirm you own this site or have permission to clone it.' },
        { status: 400 },
      )
    }

    const { url, error } = validateTargetUrl(body.url ?? '')
    if (!url) {
      return NextResponse.json({ ok: false, error: error ?? 'Invalid URL.' }, { status: 400 })
    }

    const rl = rateLimit(`gallery:${clientIp(req)}`, GALLERY_RATE_LIMIT, WINDOW_MS)
    if (!rl.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: `Rate limit reached (${GALLERY_RATE_LIMIT} galleries/hour). Try again in about ${Math.ceil(rl.retryAfterSec / 60)} min.`,
        },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } },
      )
    }

    const job = await createJob('gallery', url, TOTAL_STEPS, 'Queued…')

    void (async () => {
      try {
        await updateJob(job.id, { step: 0, message: 'Rendering gallery & discovering templates…' })
        const bundle = await cloneGallery({
          url,
          maxTemplates: Number(body.maxTemplates) || undefined,
          itemUrlParam: body.itemUrlParam,
          cardSelector: body.cardSelector,
          iframeSelector: body.iframeSelector,
          titleSelector: body.titleSelector,
          descSelector: body.descSelector,
          slugPattern: body.slugPattern,
          onProgress: (done, total, message) => {
            void updateJob(job.id, {
              step: Math.min(TOTAL_STEPS - 1, Math.round((done / Math.max(1, total)) * (TOTAL_STEPS - 1))),
              message: `${message} [${done}/${total || '?'}]`,
            })
          },
        })
        await updateJob(job.id, {
          status: 'done',
          step: TOTAL_STEPS - 1,
          message: `Gallery bundle ready — ${bundle.cloned.length} cloned, ${bundle.templates.length} discovered.`,
          galleryId: bundle.id,
        })
      } catch (err) {
        await updateJob(job.id, {
          status: 'error',
          error: err instanceof Error ? err.message : 'Unknown gallery error.',
        })
      }
    })()

    return NextResponse.json({ ok: true, jobId: job.id })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected server error.'
    return NextResponse.json({ ok: false, error: message }, { status: 500 })
  }
}

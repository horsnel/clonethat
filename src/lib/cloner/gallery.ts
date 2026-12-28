import JSZip from 'jszip'
import { getBrowser, DESKTOP_UA, type RuntimeAsset } from './renderer'
import { cloneSite } from './rewriter'
import { saveClone } from './store'
import { storage } from './storage'

/**
 * Gallery auto-clone: turn a template-gallery page (e.g. a "remix-ready"
 * showcase) into a complete offline code bundle in one call — no manual
 * clicking, no external tooling.
 *
 * Pipeline:
 *   1. discoverGalleryTemplates() — render the gallery in headless Chromium,
 *      scroll it (virtualized grids included), auto-detect how a card opens a
 *      detail view, and for every template extract its live URL + title +
 *      description (modal iframe => the actual hosted app).
 *   2. cloneSite() each discovered URL with keepScripts + browser render —
 *      including runtime network capture, so ES-module graphs, wasm physics
 *      engines and 3D models land in the mirror at their original pathnames.
 *   3. Build the bundle: games/<slug>/ (index.html + full source + README +
 *      _about.json), per-game ZIPs, catalog.md, bundle.zip — persisted through
 *      the storage seam at galleries/<id>/.
 *
 * Each cloned game is ALSO saved as a regular clone (saveClone), so it shows
 * up in the normal clones UI with its own id.
 *
 * Memory note: bundle.zip is accumulated in-memory (jszip). For very large
 * galleries this costs roughly the uncompressed bundle size plus the zip —
 * fine for gallery-sized workloads (tens of templates).
 */

export interface GalleryTemplate {
  slug: string
  /** live app URL from the detail-view iframe; null when the gallery only exposes media */
  url: string | null
  title: string
  description: string
}

export interface GalleryOptions {
  url: string
  /** hard cap on templates processed (default 45) */
  maxTemplates?: number
  /**
   * Query param that opens a template's detail view (e.g. 'item' for
   * ?item=<slug>). Auto-detected by clicking one card when omitted.
   */
  itemUrlParam?: string
  /** selector for clickable gallery cards (default '[class*="card"]') */
  cardSelector?: string
  /** selector for the detail-view iframe (default 'iframe') */
  iframeSelector?: string
  /** selector for the detail title (default '[class*="detail-title"], h1, h2') */
  titleSelector?: string
  /** selector for the detail description (default '[class*="detail-info"], [class*="description"]') */
  descSelector?: string
  /**
   * Regex source used to harvest template slugs from the gallery markup while
   * scrolling (default matches `/templates/<slug>/`-style asset paths).
   */
  slugPattern?: string
  onProgress?: (done: number, total: number, message: string) => void
}

export interface GalleryBundle {
  id: string
  galleryUrl: string
  templates: GalleryTemplate[]
  cloned: string[]
  failed: { slug: string; error: string }[]
  catalogRel: string
  bundleRel: string
}

const DEFAULT_SLUG_RE = /(?:templates|items|games|showcase)\/([a-z0-9_-]{2,})\//i
const SETTLE_MS = 2_500
const IFRAME_WAIT_MS = 9_000

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Collect template slugs currently present in the DOM (virtualized grids shift as you scroll). */
async function harvestSlugs(page: import('playwright-core').Page, reSource: string): Promise<string[]> {
  try {
    return await page.evaluate((src: string) => {
      const re = new RegExp(src, 'gi')
      const out = new Set<string>()
      const scan = (text: unknown) => {
        if (typeof text === 'string') {
          for (const m of text.matchAll(re)) if (m[1]) out.add(m[1])
        }
      }
      for (const el of document.querySelectorAll('*')) {
        for (const attr of el.getAttributeNames()) scan(el.getAttribute(attr))
      }
      return [...out]
    }, reSource)
  } catch {
    return []
  }
}

/** Find the page's actual scroll container (galleries often scroll an inner pane). */
async function findScroller(page: import('playwright-core').Page): Promise<string | null> {
  return page.evaluate(() => {
    let best: Element | null = null
    let bestDelta = 0
    for (const el of document.querySelectorAll('*')) {
      const cs = getComputedStyle(el)
      if (!/(auto|scroll)/.test(cs.overflowY)) continue
      const delta = el.scrollHeight - el.clientHeight
      if (delta > bestDelta && delta > 200) {
        best = el
        bestDelta = delta
      }
    }
    if (best) {
      let path = ''
      let n: Element | null = best
      while (n && n !== document.body) {
        let s = n.tagName.toLowerCase()
        if (n.classList.length) s += '.' + [...n.classList].slice(0, 2).join('.')
        path = s + (path ? ' > ' + path : '')
        n = n.parentElement
      }
      return path
    }
    return null
  })
}

async function scrollSweep(page: import('playwright-core').Page, reSource: string, maxRounds = 40): Promise<string[]> {
  const slugs = new Set<string>()
  for (let i = 0; i < maxRounds; i++) {
    for (const s of await harvestSlugs(page, reSource)) slugs.add(s)
    const st = await page.evaluate((sel: string | null) => {
      const el: Element | null = sel
        ? (() => {
            try {
              return document.querySelector(sel)
            } catch {
              return null
            }
          })()
        : (document.scrollingElement as Element | null)
      if (!el) return { done: true, top: 0 }
      const before = el.scrollTop
      el.scrollTop = before + Math.max(400, el.clientHeight * 0.85)
      return {
        done: el.scrollTop <= before,
        top: el.scrollTop,
      }
    }, await findScroller(page))
    if (st.done) break
    await sleep(900)
  }
  for (const s of await harvestSlugs(page, reSource)) slugs.add(s)
  return [...slugs]
}

/** Open the gallery, auto-detect the detail-view param, then extract every template's live URL. */
export async function discoverGalleryTemplates(opts: GalleryOptions): Promise<GalleryTemplate[]> {
  const browser = await getBrowser()
  if (!browser) throw new Error('Headless Chromium unavailable')
  const {
    url,
    maxTemplates = 45,
    cardSelector = '[class*="card"]',
    iframeSelector = 'iframe',
    titleSelector = '[class*="detail-title"], h1, h2',
    descSelector = '[class*="detail-info"], [class*="description"]',
    slugPattern = DEFAULT_SLUG_RE.source,
  } = opts

  const ctx = await browser.newContext({
    userAgent: DESKTOP_UA,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    deviceScaleFactor: 1,
  })
  const page = await ctx.newPage()
  const templates: GalleryTemplate[] = []
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {})
    await page.waitForTimeout(SETTLE_MS)

    let slugs = await scrollSweep(page, slugPattern)

    // -- auto-detect the item param by clicking the first card ----------------
    let itemParam = opts.itemUrlParam ?? null
    if (!itemParam) {
      const before = new URL(page.url())
      await page.evaluate((sel: string) => {
        const el = document.querySelector(sel)
        if (el) (el as HTMLElement).click()
      }, cardSelector).catch(() => {})
      await page.waitForTimeout(1_800)
      const after = new URL(page.url())
      for (const [k, v] of after.searchParams) {
        if (before.searchParams.get(k) !== v && v) {
          itemParam = k
          break
        }
      }
      if (slugs.length === 0 && after.searchParams.get(itemParam ?? '')) {
        slugs = [after.searchParams.get(itemParam ?? '') as string]
      }
      await page.keyboard.press('Escape').catch(() => {})
      await page.waitForTimeout(600)
    }
    if (!itemParam) itemParam = 'item'
    if (slugs.length === 0) throw new Error('No template slugs discovered — adjust slugPattern')
    slugs = slugs.slice(0, maxTemplates)

    const base = new URL(url)
    for (let i = 0; i < slugs.length; i++) {
      const slug = slugs[i]
      opts.onProgress?.(i, slugs.length, `Inspecting ${slug}`)
      const itemUrl = new URL(base.toString())
      itemUrl.searchParams.set(itemParam, slug)
      try {
        await page.goto(itemUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 30_000 })
      } catch {
        continue
      }
      // poll for the detail iframe (previews can be slow/cold-start to mount; retry once)
      let frameSrc: string | null = null
      for (let attempt = 0; attempt < 2 && !frameSrc; attempt++) {
        if (attempt > 0) {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
        }
        for (let t = 0; t < IFRAME_WAIT_MS / 700 && !frameSrc; t++) {
          await page.waitForTimeout(700)
          frameSrc = await page.evaluate((sel: string) => {
            const f = document.querySelector(sel) as HTMLIFrameElement | null
            return f?.src || null
          }, iframeSelector)
        }
      }
      // prefer a title/desc element that lives inside the detail/modal layer;
      // page-level headings (h1/h2) match generic fallbacks and come first in DOM order
      const pickText = (sel: string): Promise<string> =>
        page
          .evaluate((selector: string) => {
            const nodes = [...document.querySelectorAll(selector)]
            const inModal = nodes.find((n) =>
              n.closest('[class*="detail"], [class*="modal"], [class*="dialog"], [role="dialog"]'),
            )
            const el = inModal ?? nodes[nodes.length - 1]
            return el?.textContent?.trim() ?? ''
          }, sel)
          .catch(() => '')
      const title = await pickText(titleSelector)
      const description = await pickText(descSelector)
      templates.push({
        slug,
        url: frameSrc,
        title: (title || slug).slice(0, 120),
        description: description.replace(/\s+/g, ' ').slice(0, 800),
      })
      await page.keyboard.press('Escape').catch(() => {})
    }
  } finally {
    await ctx.close().catch(() => {})
  }
  return templates
}

function safeSlugFile(slug: string): string {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(slug) ? slug : 'template-' + slug.replace(/[^a-z0-9._-]/gi, '-')
}

/**
 * Full gallery pipeline: discover → clone each template → build + persist the
 * bundle. Every game is also saved as a standalone clone via saveClone().
 */
export async function cloneGallery(opts: GalleryOptions): Promise<GalleryBundle> {
  const onProgress = opts.onProgress ?? (() => {})
  onProgress(0, 0, 'Rendering gallery & discovering templates…')
  const templates = await discoverGalleryTemplates(opts)
  const live = templates.filter((t) => t.url)
  onProgress(0, live.length, `${templates.length} templates found, ${live.length} with live URLs — cloning…`)

  const id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const cloned: string[] = []
  const failed: { slug: string; error: string }[] = []
  const zip = new JSZip()

  for (let i = 0; i < templates.length; i++) {
    const t = templates[i]
    const fileSafe = safeSlugFile(t.slug)
    if (!t.url) {
      const about = {
        ...t,
        note: 'No live URL captured — the detail preview did not mount (cold start) or the template is media-only. Re-run the gallery or open this template manually.',
      }
      zip.file(`games/${fileSafe}/_about.json`, JSON.stringify(about, null, 2))
      onProgress(i + 1, templates.length, `Skipped (no live URL): ${t.slug}`)
      continue
    }
    try {
      const result = await cloneSite({
        url: t.url,
        keepScripts: true,
        renderMode: 'browser',
        crawl: false,
        onProgress: () => {},
      })
      await saveClone(result)

      // per-game folder in the bundle
      for (const [rel, buf] of result.files.entries()) {
        zip.file(`games/${fileSafe}/${rel}`, buf)
      }
      const about = {
        slug: t.slug,
        game_url: t.url,
        title: result.meta.title || t.title,
        gallery_title: t.title,
        prompt: t.description || result.meta.analysis?.description || '',
        sourceUrl: result.meta.sourceUrl,
        finalUrl: result.meta.finalUrl,
        capturedAt: new Date().toISOString(),
        cloneId: result.meta.id,
        warnings: result.meta.warnings,
      }
      zip.file(`games/${fileSafe}/_about.json`, JSON.stringify(about, null, 2))
      const nfiles = result.files.size
      const tech: string[] = (result.meta.analysis?.stack ?? []).map((s) => s.name)
      zip.file(
        `games/${fileSafe}/README.md`,
        `# ${about.title} — captured game code\n\n` +
          `- Original: ${t.url}\n- Files: ${nfiles}\n` +
          `- Detected stack: ${tech.join(', ') || 'see _about.json'}\n\n` +
          `## Run\n\n\`\`\`bash\ncd <this folder>\npython3 -m http.server 8080\n# open http://localhost:8080\n\`\`\`\n\n` +
          `Mirrored by Clonethat's gallery auto-clone (runtime asset capture keeps ES-module graphs intact).\n`,
      )

      // per-game zip entry
      const gameZip = new JSZip()
      gameZip.file('_about.json', JSON.stringify(about, null, 2))
      gameZip.file('README.md', `# ${about.title} — captured game code\n\nRun: python3 -m http.server 8080\n`)
      for (const [rel, buf] of result.files.entries()) gameZip.file(rel, buf)
      zip.file(`zips/${fileSafe}.zip`, await gameZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
      cloned.push(t.slug)
      onProgress(i + 1, templates.length, `Cloned ${t.slug} (${nfiles} files)`)
    } catch (err) {
      failed.push({ slug: t.slug, error: err instanceof Error ? err.message : String(err) })
      onProgress(i + 1, templates.length, `FAILED ${t.slug}`)
    }
  }

  // -- catalog ---------------------------------------------------------------
  const lines = [
    `# Clonethat gallery bundle`,
    ``,
    `- Gallery: ${opts.url}`,
    `- Templates discovered: ${templates.length}`,
    `- Cloned: ${cloned.length}${failed.length ? ` · Failed: ${failed.length}` : ''}`,
    `- Captured: ${new Date().toISOString()}`,
    ``,
    `| Template | Live URL | Files |`,
    `|---|---|---|`,
  ]
  for (const t of templates) {
    const n = t.slug
    lines.push(`| ${t.title} | ${t.url ?? '(preview did not mount / media-only)'} | games/${safeSlugFile(n)}/ |`)
  }
  if (failed.length) {
    lines.push(``, `## Failures`, ...failed.map((f) => `- ${f.slug}: ${f.error}`))
  }
  zip.file('catalog.md', lines.join('\n'))

  // -- persist ---------------------------------------------------------------
  const bundleRel = `galleries/${id}/bundle.zip`
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } })
  await storage.write(bundleRel, buf)
  await storage.write(`galleries/${id}/meta.json`, JSON.stringify({
    id,
    galleryUrl: opts.url,
    capturedAt: new Date().toISOString(),
    templates,
    cloned,
    failed,
  }, null, 2))
  onProgress(templates.length, templates.length, `Bundle ready: ${bundleRel}`)

  return {
    id,
    galleryUrl: opts.url,
    templates,
    cloned,
    failed,
    catalogRel: `galleries/${id}/catalog.md`,
    bundleRel,
  }
}

// re-export for CLI convenience (type-only consumers)
export type { RuntimeAsset }

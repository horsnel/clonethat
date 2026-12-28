/**
 * Gallery auto-clone CLI — one command, start to finish.
 *
 *   bun scripts/gallery-clone.ts <gallery-url> [--max N] [--out dir] [options]
 *
 * Discovers every template on a gallery page (headless render + detail-view
 * iframe extraction), clones each one with runtime asset capture (ES modules,
 * wasm, 3D models land in the mirror at original pathnames), and writes a
 * bundle: games/<slug>/ + zips/<slug>.zip + catalog.md.
 *
 * Examples:
 *   bun scripts/gallery-clone.ts "https://www.kimi.ai/inspiration?tab=game" --max 5
 *   bun scripts/gallery-clone.ts "https://example.com/gallery" --item-param item --out ./out
 */
import { mkdir, writeFile } from 'fs/promises'
import path from 'path'
import JSZip from 'jszip'
import { cloneGallery, type GalleryOptions } from '../src/lib/cloner/gallery'

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const url = process.argv[2]
if (!url || url.startsWith('--')) {
  console.error('Usage: bun scripts/gallery-clone.ts <gallery-url> [--max N] [--out dir] [--item-param p] [--card-selector sel] [--slug-pattern re]')
  process.exit(1)
}

const max = Number(arg('--max')) || 45
const outDir = path.resolve(arg('--out') ?? './gallery-output')

const opts: GalleryOptions = {
  url,
  maxTemplates: max,
  itemUrlParam: arg('--item-param'),
  cardSelector: arg('--card-selector'),
  iframeSelector: arg('--iframe-selector'),
  titleSelector: arg('--title-selector'),
  descSelector: arg('--desc-selector'),
  slugPattern: arg('--slug-pattern'),
  onProgress: (done, total, message) => {
    process.stdout.write(`\r[${done}/${total || '?'}] ${message.slice(0, 100)}`.padEnd(120))
    if (done >= (total || 1)) process.stdout.write('\n')
  },
}

console.log(`Gallery auto-clone → ${url} (max ${max})`)
const t0 = Date.now()

try {
  const bundle = await cloneGallery(opts)
  const dt = ((Date.now() - t0) / 60000).toFixed(1)

  console.log(`\nDone in ${dt} min — discovered ${bundle.templates.length}, cloned ${bundle.cloned.length}, failed ${bundle.failed.length}`)
  for (const f of bundle.failed) console.error(`  FAILED: ${f.slug}: ${f.error}`)

  // materialize the bundle on disk
  await mkdir(outDir, { recursive: true })
  const zipBuf = await import('../src/lib/cloner/storage').then(({ storage }) => storage.read(bundle.bundleRel))
  const zip = await JSZip.loadAsync(zipBuf)
  let files = 0
  for (const [rel, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue
    const dest = path.join(outDir, rel)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, await entry.async('nodebuffer'))
    files++
  }
  console.log(`Bundle written to ${outDir} (${files} files)`)
  console.log(`  games/<slug>/   — full captured source per game`)
  console.log(`  zips/<slug>.zip — per-game archive`)
  console.log(`  catalog.md      — index`)
} catch (err) {
  console.error('\nGallery failed:', err instanceof Error ? err.message : err)
  process.exit(1)
}

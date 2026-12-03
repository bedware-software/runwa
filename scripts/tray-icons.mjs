// Windows tray icons: the bedware plate with the desktop number or the runwa mark.
//
//   npm run tray-icons                    writes resources/tray-icons/plate/*.ico
//   npm run tray-icons -- --preview <png> also writes a before / after sheet
//
// The plate (cuts top-left and bottom-right, darker bottom edge) is the family
// mark shared with Starshoy, decision "C + II" in bedware-design DECISIONS.md.
// bedware-design `npm run icons:apps` draws it in an 8×8 grid with a 3×5 pixel
// font; in the Windows tray that left the plate short of the icon box and the
// number small and robotic. Here the plate fills the whole square, and the
// number is the largest that fits, in JetBrains Mono ExtraBold — the bedware
// heading font, from @bedware/ui. The macOS menu-bar PNGs (<name>.png,
// <name>@2x.png) still come from bedware-design and are not touched.
//
// Each size is drawn on its own pixel grid (16, 20, 24, 32, 40, 48: tray at
// 100–300 %), so the shell picks the bitmap for the display scale instead of
// shrinking a bigger one. Drawn in headless Chromium (Playwright, as
// `npm run screenshots` does): no window on the screen.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'resources', 'tray-icons', 'plate')
const SIZES = [16, 20, 24, 32, 40, 48]
const STATES = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '+', 'mark']
// @bedware/ui tokens: yellow, yellow-plate (edge, dark theme), on-yellow.
const COLORS = { plate: '#ffde5d', edge: '#b7974e', ink: '#000000' }

const previewArg = process.argv.indexOf('--preview')
const previewPath = previewArg > 0 ? resolve(process.argv[previewArg + 1]) : null

const uiDist = dirname(createRequire(import.meta.url).resolve('@bedware/ui'))
const font = readFileSync(join(uiDist, 'fonts', 'jetbrains-mono-latin-800-normal.woff2')).toString('base64')

// ICO with PNG entries: header, one record per size, then the PNGs.
const ico = (images) => {
  const head = Buffer.alloc(6 + 16 * images.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(images.length, 4)
  let offset = head.length
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i
    head.writeUInt8(size >= 256 ? 0 : size, e)
    head.writeUInt8(size >= 256 ? 0 : size, e + 1)
    head.writeUInt16LE(1, e + 4)
    head.writeUInt16LE(32, e + 6)
    head.writeUInt32LE(data.length, e + 8)
    head.writeUInt32LE(offset, e + 12)
    offset += data.length
  })
  return Buffer.concat([head, ...images.map((i) => i.data)])
}

// The PNG entries of an existing .ico, by size (for the "before" column).
const icoEntries = (buf) => {
  const out = {}
  for (let i = 0; i < buf.readUInt16LE(4); i++) {
    const e = 6 + 16 * i
    const size = buf.readUInt8(e) || 256
    const len = buf.readUInt32LE(e + 8)
    const off = buf.readUInt32LE(e + 12)
    out[size] = 'data:image/png;base64,' + buf.subarray(off, off + len).toString('base64')
  }
  return out
}

// Runs in the page. Returns a canvas with one icon.
function drawIcon(state, N, C) {
  const cv = document.createElement('canvas')
  cv.width = cv.height = N
  const g = cv.getContext('2d')
  const e = Math.max(1, Math.round(N / 16)) // bottom edge: 1 px at 16, 2 at 24–32, 3 at 40–48
  const c = Math.round((N * 3) / 16) // cut
  const h = N - e // the plate's face; the edge takes the rest of the square
  const poly = (pts, fill) => {
    g.beginPath()
    pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)))
    g.closePath()
    g.fillStyle = fill
    g.fill()
  }
  poly([[0, h], [N - c, h], [N, h - c], [N, N - c], [N - c, N], [0, N]], C.edge)
  poly([[c, 0], [N, 0], [N, h - c], [N - c, h], [0, h], [0, c]], C.plate)

  if (state === 'mark') {
    // The runwa mark from bedware-design plate-icons.mjs (chevron and cursor
    // block, plate 8×6 units), scaled evenly to the face's height and centred.
    const u = h / 6
    const [x0, cw, t, top, ch] = [1.2, 2.6, 1.2, 1, 4]
    const bx = x0 + cw + 0.8
    const right = 8 - 1.5
    const dx = (N / u - (right - x0)) / 2 - x0
    const R = ([x, y]) => [Math.round((x + dx) * u), Math.round(y * u)]
    poly([[x0, top], [x0 + t, top], [x0 + cw, top + ch / 2], [x0 + t, top + ch], [x0, top + ch], [x0 + cw - t, top + ch / 2]].map(R), C.ink)
    poly([[bx, top + ch - 1], [right, top + ch - 1], [right, top + ch], [bx, top + ch]].map(R), C.ink)
    return cv
  }

  // The number: its ink as tall as fits with a margin of ~2 px at 16, then,
  // for two digits, set tighter and smaller until it fits the width.
  // JetBrains Mono's zero has a dot inside (a blot at tray sizes, "10" reads
  // as "1θ") and the @bedware/ui subset has no plain zero: its capital O is
  // the same height and a plain oval.
  const text = state.replace(/0/g, 'O')
  const pad = Math.max(1, Math.round(N / 16))
  const ink = (size, spacing) => {
    g.font = `800 ${size}px JBM`
    g.letterSpacing = `${spacing}px`
    const m = g.measureText(text)
    return { m, w: m.actualBoundingBoxLeft + m.actualBoundingBoxRight, h: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent }
  }
  const per = ink(100, 0).h / 100 // ink height per px of font size
  const plus = state === '+'
  let H = Math.round(h * (plus ? 0.66 : 0.74))
  let size, spacing, m
  for (;;) {
    size = H / per
    spacing = state.length > 1 ? -Math.round(size * 0.1) : 0
    m = ink(size, spacing)
    if (m.w <= N - 2 * pad || H <= 6) break
    H--
  }
  const x = Math.round((N - m.w) / 2) + m.m.actualBoundingBoxLeft
  const y = Math.round((h - m.h) / 2) + m.m.actualBoundingBoxAscent
  g.fillStyle = C.ink
  g.fillText(text, x, y)
  return cv
}

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 })
  await page.setContent(
    `<style>@font-face{font-family:JBM;font-weight:800;src:url(data:font/woff2;base64,${font}) format("woff2")}` +
      `body{margin:0;font:13px system-ui;color:#999}</style>`
  )
  await page.evaluate(`window.drawIcon = ${drawIcon.toString()}`)
  await page.evaluate(() => document.fonts.load('800 20px JBM'))

  const pngs = await page.evaluate(
    ({ STATES, SIZES, C }) =>
      Object.fromEntries(STATES.map((s) => [s, SIZES.map((n) => window.drawIcon(s, n, C).toDataURL('image/png'))])),
    { STATES, SIZES, C: COLORS }
  )

  // The committed set (HEAD), for the preview's "before" column.
  const committed = (s) =>
    execFileSync('git', ['show', `HEAD:resources/tray-icons/plate/${s}.ico`], { cwd: root, maxBuffer: 1 << 24 })
  const before = previewPath ? Object.fromEntries(STATES.map((s) => [s, icoEntries(committed(s))])) : null

  for (const s of STATES) {
    const images = SIZES.map((size, i) => ({ size, data: Buffer.from(pngs[s][i].split(',')[1], 'base64') }))
    writeFileSync(join(outDir, `${s}.ico`), ico(images))
  }
  console.log(`tray icons: ${STATES.length} × [${SIZES.join(', ')}] → resources/tray-icons/plate/*.ico`)

  if (previewPath) {
    await page.evaluate(
      async ({ before, after, SIZES, sheetStates }) => {
        const zoom = { 16: 6, 20: 5, 24: 4, 32: 3 }
        const load = (src) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.src = src })
        const panels = [['тёмная панель', '#202020', '#ddd'], ['светлая панель', '#eeeeee', '#333']]
        const html = []
        for (const [name, bg, fg] of panels) {
          html.push(`<div style="background:${bg};color:${fg};padding:16px 20px;display:inline-block;vertical-align:top">`)
          html.push(`<div style="font-size:15px;margin-bottom:10px">${name}: 16 · 20 · 24 · 32 px, увеличено; справа — 1:1</div>`)
          for (const s of sheetStates) {
            html.push('<div style="display:flex;align-items:center;gap:14px;margin:8px 0">')
            for (const [label, set] of [['было', before], ['стало', after]]) {
              html.push(`<span style="width:44px;text-align:right">${label}</span>`)
              for (const n of Object.keys(zoom).map(Number)) {
                html.push(`<span style="outline:1px dashed ${fg}55;line-height:0" data-src="${set[s][n]}" data-z="${zoom[n]}" data-n="${n}"></span>`)
              }
              html.push('<span style="display:flex;gap:6px;align-items:center;margin-right:16px">')
              for (const n of [16, 24, 32]) html.push(`<span style="line-height:0" data-src="${set[s][n]}" data-z="1" data-n="${n}"></span>`)
              html.push('</span>')
            }
            html.push('</div>')
          }
          html.push('</div>')
        }
        document.body.innerHTML = `<div id="sheet" style="display:inline-block;background:#000">${html.join('')}</div>`
        for (const el of document.querySelectorAll('[data-src]')) {
          const img = await load(el.dataset.src)
          const n = +el.dataset.n, z = +el.dataset.z
          const cv = document.createElement('canvas')
          cv.width = cv.height = n * z
          const g = cv.getContext('2d')
          g.imageSmoothingEnabled = false
          g.drawImage(img, 0, 0, n * z, n * z)
          el.appendChild(cv)
        }
      },
      {
        before,
        after: Object.fromEntries(STATES.map((s) => [s, Object.fromEntries(SIZES.map((n, i) => [n, pngs[s][i]]))])),
        SIZES,
        sheetStates: ['1', '4', '8', '10', '+', 'mark']
      }
    )
    await page.setViewportSize({ width: 3000, height: 2000 })
    await page.locator('#sheet').screenshot({ path: previewPath })
    console.log(`preview → ${previewPath}`)
  }
} finally {
  await browser.close()
}

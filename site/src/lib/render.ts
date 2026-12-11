// Social cards and app icons are rendered at build time rather than committed:
// every server clones this repository, so binaries in it are weight every
// install carries forever. satori lays out the card, resvg rasterises it.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Resvg } from '@resvg/resvg-js'
import satori from 'satori'
import { COLORS, markSvg } from './brand'

const require = createRequire(import.meta.url)
// satori reads TTF, OTF and WOFF, but not WOFF2.
const font = (file: string) => readFileSync(require.resolve(`@fontsource/${file}`))

const FONTS = [
  {
    name: 'Geist',
    data: font('geist-sans/files/geist-sans-latin-400-normal.woff'),
    weight: 400 as const,
  },
  {
    name: 'Geist',
    data: font('geist-sans/files/geist-sans-latin-600-normal.woff'),
    weight: 600 as const,
  },
  {
    name: 'Geist',
    data: font('geist-sans/files/geist-sans-latin-700-normal.woff'),
    weight: 700 as const,
  },
  {
    name: 'Geist Mono',
    data: font('geist-mono/files/geist-mono-latin-400-normal.woff'),
    weight: 400 as const,
  },
]

type Node = { type: string; props: Record<string, unknown> }
const h = (type: string, style: Record<string, unknown>, ...children: unknown[]): Node => ({
  type,
  props: { style, children: children.length === 1 ? children[0] : children },
})

export function png(svg: string, width: number): Buffer {
  return new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: false },
  })
    .render()
    .asPng()
}

export function iconPng(size: number, { maskable = false } = {}): Buffer {
  if (!maskable) return png(markSvg({ size, rounded: false }), size)
  // A maskable icon is cropped to a circle or squircle by the platform, so the
  // mark sits inside the central safe zone on a full-bleed background.
  const inner = markSvg({ size: 64, rounded: false })
    .replace(/^<svg[^>]*>/, '')
    .replace(/<\/svg>$/, '')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><rect width="64" height="64" fill="${COLORS.accent}"/><g transform="translate(9.6 9.6) scale(0.7)">${inner}</g></svg>`
  return png(svg, size)
}

export interface Card {
  title: string
  subtitle: string
  footer: string
  badge: string
}

export async function socialCard(card: Card): Promise<Buffer> {
  const mark = `data:image/svg+xml;base64,${Buffer.from(markSvg({ size: 64 })).toString('base64')}`
  const tree = h(
    'div',
    {
      // satori sizes boxes content-box, so the padding is taken out of the
      // 1200x630 canvas here rather than added on top of it.
      width: 1200 - 160,
      height: 630 - 144,
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'space-between',
      padding: '72px 80px',
      backgroundColor: COLORS.bg,
      backgroundImage: `radial-gradient(circle at 12% 0%, rgba(180, 242, 78, 0.22), rgba(10, 10, 10, 0) 55%), radial-gradient(circle at 100% 100%, rgba(110, 190, 230, 0.10), rgba(10, 10, 10, 0) 50%)`,
      fontFamily: 'Geist',
      color: COLORS.fg,
    },
    h(
      'div',
      { display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
      h(
        'div',
        { display: 'flex', alignItems: 'center', gap: 20 },
        { type: 'img', props: { src: mark, width: 64, height: 64 } },
        h('div', { fontSize: 44, fontWeight: 600, letterSpacing: -1.5 }, 'agentoo'),
      ),
      h(
        'div',
        {
          display: 'flex',
          fontFamily: 'Geist Mono',
          fontSize: 22,
          color: COLORS.accent,
          border: `1px solid rgba(180, 242, 78, 0.35)`,
          borderRadius: 999,
          padding: '8px 20px',
        },
        card.badge,
      ),
    ),
    h(
      'div',
      { display: 'flex', flexDirection: 'column', gap: 24 },
      h(
        'div',
        { fontSize: 68, fontWeight: 700, lineHeight: 1.04, letterSpacing: -2.6, maxWidth: 1000 },
        card.title,
      ),
      h(
        'div',
        { fontSize: 30, color: COLORS.muted, lineHeight: 1.35, maxWidth: 960 },
        card.subtitle,
      ),
    ),
    h(
      'div',
      {
        display: 'flex',
        alignItems: 'center',
        fontFamily: 'Geist Mono',
        fontSize: 22,
        color: COLORS.muted,
        backgroundColor: COLORS.raised,
        border: '1px solid rgba(255, 255, 255, 0.12)',
        borderRadius: 14,
        padding: '16px 24px',
      },
      h('span', { color: COLORS.accent, marginRight: 14 }, '$'),
      card.footer,
    ),
  )
  const svg = await satori(tree as never, { width: 1200, height: 630, fonts: FONTS })
  return png(svg, 1200)
}

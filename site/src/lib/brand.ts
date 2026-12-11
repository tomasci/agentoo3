// Hex twins of the oklch tokens in styles/global.css, for the places CSS custom
// properties cannot reach: SVG favicons, the web manifest and the generated
// social images.
export const COLORS = {
  bg: '#0a0a0a',
  surface: '#121212',
  raised: '#191919',
  fg: '#fafafa',
  muted: '#ababab',
  faint: '#808080',
  accent: '#b4f24e',
  accentInk: '#111c02',
} as const

/**
 * The mark: the two o's of the name as eyes over a prompt cursor. Drawn on a
 * 64-unit grid so it stays crisp from a 16px favicon up.
 */
export function markSvg({ size = 64, rounded = true } = {}): string {
  const rx = rounded ? 16 : 0
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><rect width="64" height="64" rx="${rx}" fill="${COLORS.accent}"/><circle cx="22" cy="27" r="6.5" fill="${COLORS.accentInk}"/><circle cx="42" cy="27" r="6.5" fill="${COLORS.accentInk}"/><rect x="25" y="40" width="14" height="5" rx="2.5" fill="${COLORS.accentInk}"/></svg>`
}

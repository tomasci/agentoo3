// Telegram's `setHeaderColor` / `setBackgroundColor` take `#rrggbb` only: the
// SDK's own parser accepts hex and integer `rgb()` and throws on anything
// else, and this app's theme tokens (styles/globals.css) are all `oklch()`,
// which is also what `getComputedStyle` hands back for them. So the colour has
// to be converted here rather than passed through.

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
const OKLCH =
  /^oklch\(\s*(none|[\d.]+%?)\s+(none|[\d.]+%?)\s+(none|[\d.]+(?:deg)?)\s*(?:\/\s*(none|[\d.]+%?)\s*)?\)$/i

// Linear light -> an sRGB byte as two hex digits. Clamped first because the
// fractional power below is NaN for a negative (out-of-gamut) input.
function encode(linear: number): string {
  const clamped = Math.min(1, Math.max(0, linear))
  const gamma = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055
  return Math.round(gamma * 255)
    .toString(16)
    .padStart(2, '0')
}

// `none` is CSS's "missing component" and behaves as 0 for conversion.
function component(raw: string, percentScale: number): number | null {
  if (raw.toLowerCase() === 'none') return 0
  const value = Number.parseFloat(raw)
  if (Number.isNaN(value)) return null
  return raw.endsWith('%') ? (value / 100) * percentScale : value
}

function oklchToHex(match: RegExpExecArray): string | null {
  const [, rawL, rawC, rawH, rawAlpha] = match
  if (rawL === undefined || rawC === undefined || rawH === undefined) return null

  const lightness = component(rawL, 1)
  const chroma = component(rawC, 0.4)
  const hue = component(rawH.replace(/deg$/i, ''), 360)
  if (lightness === null || chroma === null || hue === null) return null

  // A translucent colour has no single opaque hex; Telegram would show the
  // wrong shade, so refuse rather than drop the alpha.
  if (rawAlpha !== undefined) {
    const alpha = component(rawAlpha, 1)
    if (alpha === null || alpha < 1) return null
  }

  // OKLab -> linear sRGB (Björn Ottosson's reference matrices).
  const a = chroma * Math.cos((hue * Math.PI) / 180)
  const b = chroma * Math.sin((hue * Math.PI) / 180)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3

  const red = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const green = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const blue = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s

  return `#${encode(red)}${encode(green)}${encode(blue)}`
}

/**
 * Converts a CSS colour to the lower-case `#rrggbb` Telegram accepts, or
 * `null` for anything it does not understand (named colours, `color-mix()`,
 * a translucent colour…). Callers treat `null` as "leave Telegram's own
 * colours alone", which is a cosmetic loss, never a failure.
 *
 * Out-of-gamut `oklch()` values are clipped per channel, not gamut-mapped —
 * every token in the stylesheet is a neutral, so the difference never shows.
 */
export function cssColorToHex(value: string): string | null {
  const text = value.trim()

  const hex = HEX.exec(text)
  if (hex) {
    const digits = hex[1] ?? ''
    const full = digits.length === 3 ? [...digits].map((d) => d + d).join('') : digits
    return `#${full.toLowerCase()}`
  }

  const oklch = OKLCH.exec(text)
  return oklch ? oklchToHex(oklch) : null
}

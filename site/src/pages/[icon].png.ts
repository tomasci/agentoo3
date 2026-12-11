import type { APIRoute, GetStaticPaths } from 'astro'
import { iconPng } from '../lib/render'

const ICONS: Record<string, { size: number; maskable?: boolean }> = {
  'favicon-32': { size: 32 },
  'apple-touch-icon': { size: 180 },
  'icon-192': { size: 192 },
  'icon-512': { size: 512 },
  'icon-maskable-512': { size: 512, maskable: true },
}

export const getStaticPaths = (() =>
  Object.keys(ICONS).map((icon) => ({ params: { icon } }))) satisfies GetStaticPaths

export const GET: APIRoute = ({ params }) => {
  const spec = ICONS[params.icon as string]
  if (!spec) return new Response('Not found', { status: 404 })
  const body = iconPng(spec.size, { maskable: spec.maskable })
  return new Response(new Uint8Array(body), { headers: { 'Content-Type': 'image/png' } })
}

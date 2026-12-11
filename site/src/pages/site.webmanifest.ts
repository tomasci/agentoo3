import type { APIRoute } from 'astro'
import { COLORS } from '../lib/brand'
import { DESCRIPTION, href } from '../lib/site'

export const GET: APIRoute = () =>
  Response.json({
    name: 'agentoo',
    short_name: 'agentoo',
    description: DESCRIPTION,
    start_url: href('/'),
    scope: href('/'),
    display: 'browser',
    background_color: COLORS.bg,
    theme_color: COLORS.bg,
    icons: [
      { src: href('/icon-192.png'), sizes: '192x192', type: 'image/png' },
      { src: href('/icon-512.png'), sizes: '512x512', type: 'image/png' },
      {
        src: href('/icon-maskable-512.png'),
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  })

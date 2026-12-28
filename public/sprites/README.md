# Mona & Guillo SVG Sprites

Custom traditional Catholic altar-server SVG illustrations (black cassock, white pleated surplice, warm gold accents, transparent background) animated locally with self-hosted Anime.js v5.

## Files
- `mona.svg` — Mona (girl altar server)
- `guillo.svg` — Guillo (boy altar server)

## Internal SVG Groups
Each SVG exposes clean semantic groups (and matching classes) so Anime.js can animate them smoothly without swapping image files per state:
- `#halo-glow` / `.halo-glow` — Golden ambient halo and sparkles behind the head (soft in `idle`, pulsing brightly in `celebrate`).
- `#body` / `.body` — Cassock, surplice, cross pendant, and shoes.
- `#arms` / `.arms` (`.arm-left`, `.arm-right`) — White-sleeved arms for joyful bounce/wave motion.
- `#head` / `.head` — Head, hair, eyes, cheeks, and smile for gentle idle tilt and `cooldown`/error horizontal shake.

When both SVGs are inlined on the same page by `server.js`, element IDs are prefixed (`mona-`, `guillo-`) to avoid duplicate DOM IDs while preserving the shared classes (`.halo-glow`, `.body`, `.arms`, `.head`).

## Animation States (`data-state`)
| State | Behavior |
| --- | --- |
| `idle` | Gentle slow breathing/bobbing loop on `/` and `/kiosk`. |
| `celebrate` | Joyful bounce, arm wave, and golden halo pulse on `/kiosk` after a successful `+1.0 hr` punch. |
| `cooldown` | Gentle horizontal head-shake on `/kiosk` when a punch is rejected (cooldown, daily cap, or error). |

All animations automatically respect `prefers-reduced-motion: reduce`.

# Mona & Guillo SVG Sprites

Editorial portrait illustrations (`140×160`, transparent background) of Mona and Guillo in traditional Catholic altar-server attire (walnut-black cassock with subtle rim light and brass buttons, pleated ivory linen surplice with scalloped lace edge, burnished gold trim, ornamental embroidered crosses, and pectoral cross).

## Files
- `mona.svg` — Mona (girl altar server, burnished gold hair bow)
- `guillo.svg` — Guillo (boy altar server, neat wavy hair & tuft)

## Internal SVG Groups
Each SVG exposes clean semantic groups (and matching classes) so Anime.js can animate them smoothly without swapping image files per state:
- `#halo-glow` / `.halo-glow` — Golden candlelight nimbus, dotted liturgical ring, and sparkles.
- `#body` / `.body` — Cassock, pleated surplice, lace hem, gold cross pendant, and shoes.
- `#arms` / `.arms` (`.arm-left`, `.arm-right`) — White-sleeved arms with gold cuffs for joyful bounce/wave motion.
- `#head` / `.head` — Head, shaded hair, warm rim light, eyes, cheeks, and smile for gentle idle tilt and `cooldown`/error horizontal shake.

When both SVGs are inlined inside the arched lectern portrait stage by `server.js`, generic element IDs are prefixed (`mona-`, `guillo-`) to prevent duplicate DOM IDs while keeping shared classes intact.

## Animation States (`data-state`)
| State | Behavior |
| --- | --- |
| `idle` | Gentle breathing bob, soft head tilt, halo shimmer, and subtle flanking candle flame flicker. |
| `celebrate` | Joyful bounce, alternating arm wave, bright golden halo bloom, and lifted candle flames. |
| `cooldown` | Gentle horizontal head-shake, dimmed halo, and muted candle dip with faint burgundy arch glow. |

All animations automatically respect `prefers-reduced-motion: reduce`.

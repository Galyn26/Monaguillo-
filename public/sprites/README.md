# Mascot Sprite Placeholders (Mona & Guillo)

The UI currently renders circular letter-badge placeholders (`M` and `G`) in `server.js` using `data-sprite` and `data-state` attributes on each `.sprite` element.

## Expected Characters
- **Mona** (`data-sprite="mona"`)
- **Guillo** (`data-sprite="guillo"`)

## Required States (`data-state`)
| State | When it appears |
| --- | --- |
| `idle` | Default resting state on the public board and kiosk, after status timeout, after undo, or after offline/generic errors. |
| `celebrate` | Shown briefly (8s) on the kiosk after a successful punch (`200 OK`). |
| `cooldown` | Shown briefly (5s) on the kiosk when a punch is rejected with `409 Conflict` (duplicate/cooldown window or daily limit reached). |

## Notes
- CSP currently allows `img-src 'self' data:;`. Static sprite serving is not wired up yet in `server.js` (only routes `/`, `/kiosk`, `/admin`, `/healthz`, and `/api/*` are mounted).
- Keep filenames predictable (e.g., `mona-idle.png`, `mona-celebrate.png`, `mona-cooldown.png`, `guillo-idle.png`, `guillo-celebrate.png`, `guillo-cooldown.png`) when artwork is ready and add static serving when integrating sprites.

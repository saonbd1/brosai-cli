---
name: ui-templates
description: Safely edit BrosAi's web UIs (public chat, admin dashboard, legal pages, admin login). Use when changing any visual design, layout, CSS, or page structure in src/*.html or the embedded UI strings.
---

# UI template editing rules

BrosAi's web interfaces are **self-contained HTML files embedded into TypeScript at build time**. Edit the `.html` source, regenerate the `.ts`, deploy both service restarts.

## File map — edit these, never the generated output

| Source (edit this) | Generates (never edit) | Served at |
|---|---|---|
| `src/public.html` | `src/public.ts` ← `node tools/embed-public.mjs` | `brosai public` (chat.saonbd.bond) |
| `src/dashboard.html` | `src/dashboard.ts` ← `node tools/embed-dashboard.mjs` or `npm run dashboard` | `brosai web` (admin.saonbd.bond) |
| `src/privacy.html` + `src/terms.html` | `src/legal.ts` ← `node tools/embed-legal.mjs` | `/privacy`, `/terms` on the public instance |
| `LOGIN_HTML` const inside `src/adminauth.ts` | n/a — inline string, edit directly | admin sign-in page |

## Hard rules

1. **Never edit the generated `.ts` files** (`public.ts`, `dashboard.ts`, `legal.ts`) — changes are overwritten on the next embed run.
2. **Preserve every element `id="..."`** the page's `<script>` references — the JS selects by id and fails silently if one is renamed/removed. Before restructuring, grep the file's own `<script>` for `$('...')`/`getElementById` and keep those ids intact.
3. **Keep `v__BROSAI_VERSION__`** in `dashboard.html` — replaced with the real version at serve time.
4. Both pages are fully self-contained: CSS in `<style>`, JS in `<script>`, no external assets except inline SVGs. Safe to restructure markup/CSS; keep scripts working.
5. Chat markdown is rendered by a small custom `md()` function in each page — if you change `.msg`/`.md` markup classes, check that function's output classes still match your CSS.

## Workflow

```bash
# 1. edit src/<page>.html
# 2. regenerate embed
node tools/embed-public.mjs       # or embed-dashboard.mjs / embed-legal.mjs
# 3. verify: node --experimental-strip-types -e "import('./src/publicweb.ts')"
# 4. commit + push
# 5. deploy:
scp src/public.ts src/dashboard.ts src/legal.ts src/adminauth.ts brosai-vm:~/.brosai-src/src/
ssh brosai-vm "sudo systemctl restart brosai-public && sudo systemctl restart brosai-web"
```

## Public chat page (`public.html`) specifics

- Views: `#authView` (login/register card), `#setView` (BYOK settings), `#chatView` (hero + messages), `#composerWrap` (footer input).
- Empty-state layout: `layoutComposer()` moves `#composerWrap` inside `#chatView` under `#composerSlot` when only the greeting `.msg` exists — preserve this or the landing flow breaks.
- Logged-out send stashes text in `sessionStorage.pb_pending` and redirects to `/login`; after auth it auto-sends. Don't break that key.
- BYOK endpoints: `PUT/DELETE /api/byok`, fields `byokProvider/byokKey/byokModel/byokBase`.

## Dashboard (`dashboard.html`) specifics

- Layout: `#sidePanel` (sessions/workspace), `#railPanel` (session details/activity), `#mcpDrawer`, palette, diff/undo overlays.
- `setTitle()` drives `#sessionTitle`, `#rSession`, `document.title` — keep them in sync when renaming.
- Session rows render `s.title || sessionLabel(s.file)`; titles come from the session index (first user message).
- Compact lives only in the rail (`#compactRail` → `doCompact()`); Diff/Undo are in `.ws-acts`.
- Activity feed collapses at 5 entries via `#actMore` toggle (`actExpanded` flag).

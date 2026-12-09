# BrosAI — Brand & Design Guide

Working document for the visual identity redesign. Design one asset per day; this file is the checklist + specs.

---

## 1. Brand identity

**Product**: BrosAI — a personal AI coding agent (CLI + web dashboard) plus a public chat service.
**Voice**: capable, friendly, builder-to-builder. "Your AI pair programmer" — not corporate, not hypey.
**Personality keywords**: sharp, warm, fast, trustworthy, a little playful (the name says it).

The mark must work for **two surfaces**:
- `brosai` CLI / admin dashboard (professional tool, dark IDE aesthetic)
- `chat.saonbd.bond` public landing (approachable, hero-driven)

---

## 2. Logo mark — concepts to explore (Day 1–2)

Sketch all five, pick one, refine:

| Concept | Description | Vibe |
|---|---|---|
| A | Brackets + face — `</>` or `{}` shaped into a friendly face/smiley | developer + personality in one glyph |
| B | Letter B merged with circuit node / chip trace | tech, minimal |
| C | Two paired figures / dots — "pair programmer" | warm, human |
| D | Terminal prompt `>_` mark | dev-native, stark |
| E | Paper plane / arrow — "ship it" momentum | energetic, launch-y |

**Rules**
- Must survive at **16px** (favicon). If mushy → simplify.
- Geometric, few anchors, works in mono.
- Avoid literal robots, brains, sparkles (AI cliché #1).
- The lowercase wordmark is `bros` + `ai` where `ai` is accent-colored (`bros`**`ai`** in `#22d3ee` today).

**Deliverables**
- [ ] 5 concept sketches
- [ ] 1 refined vector (SVG preferred — the codebase embeds SVGs inline)
- [ ] Tested at 16 / 24 / 32 / 48 px

---

## 3. Colorways (Day 3)

Export the mark in three variants:

| Variant | Color | Usage |
|---|---|---|
| Mono | `#eef2ff` (near-white) | dark UI, sidebar |
| Brand | `#5b5cf0` (indigo) | buttons, accents |
| Accent | `#22d3ee` (cyan) | the `ai` in wordmark, highlights |

Optional gradient: indigo→cyan (`#5b5cf0` → `#22d3ee`) for hero/social only — never in UI chrome.

### Existing palette (keep unless redesigning whole theme)

```
--bg:        #080d1c   page background
--card:      #0e1524   surfaces
--line:      #1f2d49   borders
--text:      #eef2ff   primary text
--muted:     #9aa8c2   secondary text
--dim:       #71809c   hints
--accent:    #5b5cf0   primary action
--accent-hi: #22d3ee   highlight
--green:     #35d399   success
--red:       #fb7185   error/danger
--mono:      ui-monospace, SFMono-Regular, "Cascadia Code", Menlo, monospace
--ui:        -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
```

---

## 4. Size ladder (Day 4)

| Asset | Sizes | Where it lands |
|---|---|---|
| Favicon | 16, 32, 48 px (+ `.ico`) | `<link rel="icon">` in `public.html`, `dashboard.html` |
| App icon | 180 px apple-touch, 192/512 px PWA | manifest + touch icon |
| Sidebar mark | ~24 px | replaces current PNG data-URI in `dashboard.html` (`.mark`, `.empty-mark`) |
| Header mark | ~28 px | `public.html` `.word` area |
| Social avatar | 400 px+ | GitHub org/profile |
| OG image | 1200×630 | link-preview card (hero + mark + tagline) |

---

## 5. UI icon set (Day 5–7)

**Style rule**: 1.6px stroke, rounded caps/joins, monochrome via `currentColor` (inherits text color — already how dashboard icons work). ~20 icons:

- **Navigation**: new chat (+), search, sessions/history, settings gear, sign out
- **Agent states**: thinking spinner, tool call (wrench), diff (split arrows), undo (curve arrow), compact (compress)
- **Composer**: send (paper plane), attach image, stop (filled square)
- **Status**: connection dot, check, x, warning triangle, key/BYOK badge
- **Rail**: provider chip, context bar, task checkbox, MCP plug, skills sparkle

Reference packs (free, consistent with existing icons): **Lucide**, **Phosphor**, **Tabler**. Current dashboard icons already look Lucide-style — stay in that family.

---

## 6. Illustrations & states (Day 8+)

- [ ] Empty-chat illustration for public landing (small scene, not clipart)
- [ ] "Thinking" animation (three dots or terminal cursor blink — CSS-only preferred)
- [ ] Error / offline state graphic
- [ ] 404 page for public instance

---

## 7. Copy tone (for any text in the UI)

- Short, concrete, second-person: "Ask BrosAI…", "What are we building?"
- No exclamation overload, no emoji in product UI (the `🔑` BYOK badge is the exception — replace with a key icon).
- Errors: say what happened + what to do. Never blame the user.

---

## 8. Integration map — where assets get wired

| Asset | File | Notes |
|---|---|---|
| Logo SVG | `src/public.html`, `src/dashboard.html` | Replace PNG data-URIs; keep `id`s intact |
| Favicon | both HTML `<head>` | add `<link rel="icon" href="data:image/svg+xml,...">` or file |
| OG/meta | `src/public.html` `<head>` | og:title/description/image for link previews |
| Legal pages | `src/privacy.html`, `src/terms.html` | minimal header mark only |
| Admin login | `LOGIN_HTML` in `src/adminauth.ts` | small mark above "brosai" wordmark |

**After editing any UI file**: run the matching embed tool, commit, deploy — see `skills/ui-templates/SKILL.md` for the exact workflow.

```bash
node tools/embed-public.mjs       # public.html → public.ts
node tools/embed-dashboard.mjs    # dashboard.html → dashboard.ts
node tools/embed-legal.mjs        # privacy/terms → legal.ts
scp src/public.ts src/dashboard.ts src/legal.ts src/adminauth.ts brosai-vm:~/.brosai-src/src/
ssh brosai-vm "sudo systemctl restart brosai-public && sudo systemctl restart brosai-web"
```

---

## 9. Daily checklist

- [ ] **Day 1** — logo concept sketches (all 5)
- [ ] **Day 2** — refine winner to vector; 16px legibility test
- [ ] **Day 3** — three colorways + gradient test
- [ ] **Day 4** — favicon + app icons + OG image
- [ ] **Day 5** — nav + composer icons
- [ ] **Day 6** — agent-state icons (tool, diff, undo, compact, thinking)
- [ ] **Day 7** — status icons (conn, check/x, warn, key)
- [ ] **Day 8** — empty-state illustration
- [ ] **Day 9** — loading + error states
- [ ] **Day 10** — wire everything into the templates, deploy, review on both domains

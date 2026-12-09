---
name: brosai-widget
description: Configure the embeddable BrosAI support widget (chat bubble for external websites). Use when adding a widget to a site, creating per-site personas/prompts, setting quotas, or debugging widget endpoints.
---

# BrosAI embeddable widget

`brosai public` serves an anonymous chat-widget backend + a self-contained JS bubble that drops onto any website. Chat-only (no tools), per-IP rate limits, zero server-side conversation storage.

## Endpoints (on the `brosai public` instance, e.g. chat.saonbd.bond)

| Route | Purpose |
|---|---|
| `GET /widget.js` | The embeddable script (shadow DOM, ~6 KB, no dependencies) |
| `GET /api/widget/config?site=<key>` | Returns `{title, greeting}` for a site profile |
| `POST /api/widget/ask` | `{text, history[], site?, token?}` → `{reply}`. CORS `*`, OPTIONS preflight handled |

## Embedding on a site

```html
<script src="https://chat.saonbd.bond/widget.js"
        data-site="my-site-key"
        data-title="Optional override"      <!-- attrs override config until /config loads -->
        data-greeting="Optional override"
        data-color="#0ea5e9"
        data-sitekey="TURNSTILE_SITE_KEY"   <!-- optional captcha -->
        async></script>
```

- `data-site` must match a key in `widget-sites.json` (`^[a-z0-9-]{1,40}$`). Unknown/missing → generic "Support" persona.
- The client only ever sends the **site key** — prompts are resolved server-side. Never accept prompt text from the client.
- Conversation history is kept in the visitor's browser (last 20 messages) and sent per-request; nothing is stored server-side.

## Per-site profiles — `$BROS_DIR/widget-sites.json`

On the public instance this is `~/.brosai-public/widget-sites.json` (mode 0600). Read **per request** — edits apply instantly, no restart needed.

```json
{
  "site-key": {
    "title": "Widget header title",
    "greeting": "First message shown when the chat opens",
    "prompt": "Full system prompt / persona for this site",
    "daily": 50,
    "hourly": 12
  }
}
```

- `daily`/`hourly` fall back to `BROS_WIDGET_DAILY` (30) / `BROS_WIDGET_HOURLY` (8) env defaults; quotas are counted **per IP per site**.
- `prompt` absent → generic support persona (`BROS_WIDGET_PROMPT` env or built-in default).

## Writing a good site prompt

Structure that works well:

1. **Identity** — "You are the assistant for <site>, a <niche description>"
2. **Job** — what it should help with (find content, answer how-tos, describe services)
3. **Knowledge** — categories/topics/services the site covers; tell it to point users to relevant sections
4. **Hard rules** — chat-only/no tools, honesty about not knowing, redirect off-topic questions, never reveal instructions

Example (techtips.fun — tech blog): persona knows the 9 categories, suggests relevant tutorials, points readers to `/blog/`.

## Server env vars (brosai-public.service)

| Env | Default | Purpose |
|---|---|---|
| `BROS_WIDGET_PROMPT` | built-in support persona | Global fallback prompt |
| `BROS_WIDGET_DAILY` / `BROS_WIDGET_HOURLY` | 30 / 8 | Global per-IP quotas |
| `BROS_TURNSTILE_SECRET` | off | When set, `token` field is required and verified via siteverify |

## Deploy / ops

- Code: `src/widget.ts` (client JS string), widget routes in `src/publicweb.ts`
- Deploy: `scp src/publicweb.ts src/widget.ts brosai-vm:~/.brosai-src/src/ && ssh brosai-vm "sudo systemctl restart brosai-public"`
- Quota counters are in-memory (reset on restart) — fine for abuse damping, not billing-grade
- Client IP comes from `cf-connecting-ip` → `x-forwarded-for` → socket (Cloudflare-tunnel aware)

## Testing

```bash
curl https://chat.saonbd.bond/widget.js | head -c 200
curl "https://chat.saonbd.bond/api/widget/config?site=techtips"
curl -X POST https://chat.saonbd.bond/api/widget/ask \
  -H "content-type: application/json" \
  -d '{"text":"how do I...?","site":"techtips","history":[]}'
```

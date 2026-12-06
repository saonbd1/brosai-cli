---
name: content-creation
description: Write articles, blog posts, and marketing content end-to-end — research, draft, images, publish to a site repo. Use when the user asks to write/create an article, blog post, or content piece.
---

# Content creation pipeline

## Workflow

1. **Clarify minimally** — topic, audience, target site/repo, length. If the
   user gives a topic only, pick sensible defaults and state them; don't
   interrogate.
2. **Research** — `web_search`/`webfetch` for facts, stats, and sources.
   Prefer primary sources; note anything time-sensitive (prices, versions).
3. **Draft** — ALWAYS `load_skill("simple-english")` first (it's the default
   writing style) and apply it. One idea per sentence, active voice, no filler.
4. **Images** — `generate_image` for hero/inline images when the target
   supports local assets; embed via `![alt](/api/file?path=...)` in web chat
   or relative paths when writing files into a repo.
5. **Deliver** — write the file into the target repo's content dir
   (e.g. `src/content/blog/<slug>.md` for Astro) with proper frontmatter,
   then build/check (`npm run build`) before declaring done.

## Frontmatter conventions (Astro blog)

```yaml
---
title: "Post title"
description: "One-sentence summary for SEO/social"
pubDate: "2026-01-01"
tags: [tag1, tag2]
---
```

## SEO checklist

- Keyword in title + first paragraph + one H2.
- `description` under ~160 chars.
- Short paragraphs, descriptive H2s, alt text on images.
- Internal links to related posts when they exist.

## Publishing

- Content repo → commit on a branch → PR (see `github-workflow` skill).
- Static site → push triggers Vercel auto-deploy (see `vercel-deploy`).
- Never publish directly to `main` of a production site repo without asking.

## Quality bar

- No fabricated stats, quotes, or sources — if unsure, search or omit.
- Match the existing site's voice — read 1-2 published posts first.
- End with a clear next step for the user (review link, deploy status).

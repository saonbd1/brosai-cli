---
name: astro-site
description: Create, build, and manage Astro websites — use when the user asks to scaffold, edit, build, or fix an Astro site, blog, or docs site.
---

# Astro site playbook

Execute directly — Astro conventions are stable; don't web-search basics.

## Scaffold

```bash
npm create astro@latest <dir> -- --template blog   # or "basics", "minimal"
cd <dir> && npm i
npm run dev        # dev server :4321
npm run build      # static output → dist/
npm run preview    # preview the build
```

## Project layout

- `src/pages/` — routes (`index.astro`, `blog/[...slug].astro` for dynamic)
- `src/content/` — content collections (`src/content.config.ts` defines them)
- `src/layouts/` — base layouts
- `src/components/` — reusable components
- `public/` — static assets copied as-is
- `astro.config.mjs` — integrations, output mode, site URL

## Common tasks

- **Add a page**: create `src/pages/<name>.astro` — auto-routed.
- **Add a blog post** (blog template): drop `src/content/blog/<slug>.md` with
  frontmatter `title`, `description`, `pubDate`.
- **New content collection**: define in `src/content.config.ts` with a zod
  schema, put entries in `src/content/<name>/`.
- **Add integration**: `npx astro add tailwind sitemap mdx` etc.
- **Static vs SSR**: default is static (no adapter). SSR needs
  `output: "server"` + an adapter (`@astrojs/node`, `@astrojs/vercel`).

## Build/check before declaring done

```bash
npm run build        # must exit 0
npx astro check      # types + diagnostics (needs @astrojs/check + typescript)
```

## Deploy

Static `dist/` deploys anywhere — for Vercel follow the `vercel-deploy` skill.

## Gotchas

- Frontmatter dates: quote them (`pubDate: "2026-01-01"`) or YAML may parse
  as timestamp objects.
- `Astro.glob()` is deprecated → use `getCollection()` from
  `astro:content` for content entries.
- Client-side scripts: use `is:inline` only when needed; Astro bundles
  `<script>` by default.

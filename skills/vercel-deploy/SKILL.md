---
name: vercel-deploy
description: Deploy and manage websites on Vercel — use when the user asks to deploy, ship, preview, or manage a site/project on Vercel, set env vars, domains, or check deployments.
---

# Vercel deploy playbook

Execute directly — do NOT web-search for Vercel basics. Only look up docs for
edge cases not covered here.

## CLI deploy (preferred — fast, scriptable)

```bash
npm i -g vercel            # once
vercel whoami             # check auth FIRST — if logged in, never run `vercel login` (interactive, hangs)
vercel                    # deploy cwd (preview)
vercel --prod             # production deploy
vercel env add NAME prod  # add env var (prompts for value)
vercel env ls             # list env vars
vercel logs <url>         # runtime logs
vercel ls                 # list deployments
vercel rollback           # promote previous deployment
vercel domains add <domain>  # attach domain (project must exist)
```

- First `vercel` in a new dir is interactive (link/create project) — pass
  `--yes` to accept defaults non-interactively.
- Framework is auto-detected; for Astro it just works (`output: "static"`).

## Non-interactive / CI

- Token auth: `vercel --token <TOKEN>` or `VERCEL_TOKEN` env var.
- Project linking without prompts: create `.vercel/project.json` or run
  `vercel link --yes --project <name>`.

## Astro on Vercel specifics

- `astro.config.mjs` needs NO adapter for static output — Vercel serves `dist/`.
- For SSR: `npm i @astrojs/vercel` + `adapter: vercel()` in config.
- Env vars: use `import.meta.env.PUBLIC_*` for client-visible values.

## Common failures

- "Not authorized": run `vercel login` or check token scope.
- Build fails on Vercel but works locally: Node version mismatch — set
  `engines` in package.json or Vercel project settings (Node 20/22).
- Env var missing at build: Vercel only exposes vars present at build time;
  rebuild after `vercel env add`.

## Dashboard alternative

If CLI auth is a blocker, the user can import the GitHub repo at
vercel.com/new — pushes to the connected branch auto-deploy.

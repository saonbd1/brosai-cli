---
name: link-builder
description: Build quality backlinks via article submission — web2.0 properties, doc sites, bookmark sites, wiki/profile links — using the user's OWN accounts at human pace with human review before anything publishes. Use for backlink campaigns, link prospecting, article submission workflows, and link tracking.
---

# Link builder — quality backlinks, human pace, your accounts

This is NOT a spam tool. Every submission goes out under the user's own
accounts, at human-plausible volume, with the user reviewing content before
publish. The agent's job: research, prepare, execute the mechanical parts,
track. The user's job: approve content, solve captchas/verification, own the
accounts.

## Hard rules (never violate)

1. **User's accounts only** — credentials come from the local vault file the
   user points to (default `~/.brosai/link-accounts.json`, mode 0600). Never
   create accounts, never use temp emails, never mass-register. If a platform
   needs signup the user hasn't done, flag it and stop — do not attempt.
2. **Human pace** — max 5-10 submissions/day across ALL platforms, max 2-3
   per platform per week. Spread submissions across days; never batch.
3. **Review gate** — nothing publishes without the user approving the exact
   content. Draft → show → wait for approval → submit.
4. **Quality over count** — prefer 20 real links over 100 thin ones. Every
   prospect must pass the quality filter below.
5. **No spun garbage** — article variants must be genuinely adapted per
   platform (intro, examples, formatting), not synonym-swapped duplicates.
   If the user provides one article, produce max 3-4 real variants, not 20.
6. **Captchas/verification = user** — when a captcha, email/SMS code, or
   identity check appears, pause and hand it to the user. Never try to solve
   or bypass.
7. **Secrets hygiene** — never print, log, or paste credentials. Reference
   them by account label only (e.g. "acct-main-gmail").

## Phase 1 — Prospect (research)

Build/update the platform list for the user's niche. Sources: user-provided
lists, competitor backlink analysis (if Ahrefs/Moz access exists), curated
web2.0/doc/bookmark directories.

**Quality filter — a platform qualifies only if ALL true:**
- Accepts article/doc submission (not just a bare link drop)
- Indexed by Google (check `site:platform.com` on a known page)
- Real referring domains or traffic — not a pure link farm
- Allows contextual or author-bio links (not nofollow-only for the main link)
- Not on Google's known webspam lists / not penalized

Record each prospect in the tracker (see templates). Tier them:
- **Tier 1**: doc sites (Scribd, Issuu, DocPlayer-class), authority web2.0 — submit first, best links
- **Tier 2**: niche-relevant blogs with open submission, quality bookmarks (Mix, Pocket-class)
- **Tier 3**: profile/wiki links — volume filler, lowest value, last

## Phase 2 — Accounts

- Check the vault (`~/.brosai/link-accounts.json`) for existing accounts per
  platform. Structure per entry: `{platform, label, email_ref, username,
  status: warm|new|banned, notes}` — passwords stay in the user's password
  manager; the vault stores references, not secrets, unless the user chooses
  otherwise.
- **Warm-up rule**: brand-new accounts must age ~2-4 weeks with a few organic
  actions before carrying links. New account + immediate link drop = spam
  signal. Track `created_at` and `first_link_at`.
- Report account gaps to the user — they create accounts themselves.

## Phase 3 — Content

- One cornerstone article per campaign (user provides or agent drafts for
  review). Variants per platform: genuinely adapted — different intro, one
  unique example/case, platform-appropriate formatting (doc sites want clean
  structure, web2.0 allows richer media embeds).
- Anchor text distribution (user's rules apply — typically): mostly branded +
  generic anchors ("click here", "read more", naked URL), exact-match ≤20%,
  spread across the campaign. No identical anchor on every submission.
- Author bio: one consistent bio per account, link placement per platform
  norms (in-content link preferred where allowed, else author box).

## Phase 4 — Submit (execution)

Two modes — pick per platform:

- **Browser agent** (browse.sh/Browserbase or equivalent): use for form
  uploads (doc sites), multi-step flows. The agent drives; the user solves
  any captcha/verification inline. Log each action.
- **Manual checklist**: for platforms where automation is fragile or ToS-
  sensitive — agent produces a step-by-step checklist with the exact content
  to paste; user executes. Often faster than fighting anti-bot.

Every submission logs to the tracker immediately: platform, account, URL
submitted, anchor used, date, status.

## Phase 5 — Verify + track

- After submission: verify the page is live + indexable (`site:` check after
  a few days; Google takes time).
- Track link status: live / pending moderation / rejected / removed.
- Weekly report to user: submissions this week, links confirmed live,
  indexation progress, next week's queue.

## Campaign setup (first run)

1. Ask the user: niche/site, target URL, cornerstone article (or ask agent to
   draft one for approval), how many links target (~100?), any platform
   exclusions, which accounts already exist.
2. Create campaign folder: `link-campaigns/<site-slug>/` with
   `tracker.md` (from template), `articles/`, `accounts.md`.
3. Build Tier-1 prospect list first (max ~15 platforms), get user approval
   on the list before any submission.
4. Start submissions at human pace — 3-5/day max, Tier 1 first.

## Templates

- `templates/tracker.md` — campaign tracker table
- `templates/account-record.md` — account/vault entry format
- `templates/article-brief.md` — cornerstone article spec + variant rules

## What success looks like

- ~100 live, indexed links over 2-3 months (not days) across tiers
- Zero account bans, zero manual actions by user beyond review+captchas
- Every link traceable in the tracker; weekly progress visible
- Referring-domain diversity up; anchored text profile looks natural

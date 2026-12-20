# Focana

Focana is a desktop focus app for ADHD users. This monorepo contains the Electron product and the web experience that supports discovery, checkout, downloads, licensing, feedback, and opt-in focus insights.

## Repository map

- `src/` — Electron main process and desktop React interface
- `web/` — Astro website, Lemon Squeezy checkout experience, Vercel APIs, and web analytics
- `supabase/` and `web/supabase/` — current Supabase function and migration sources; these remain separate during the first migration stage
- `scripts/` — desktop build, release, analytics, and cross-product release automation
- `tests/` and `web/tests/` — desktop and web test suites

## Common commands

Install both projects after a fresh clone:

```sh
npm ci
npm ci --prefix web
```

Then run either product from the same workspace:

```sh
npm run dev:desktop
npm run dev:web
npm run test:all
npm run build:renderer
npm run build:web
```

The desktop and web projects retain independent dependencies and deployment targets. GitHub Releases distributes the desktop app, while Vercel deploys from `web/`.

## Product usage report

Generate a privacy-safe live usage summary with name, email, activity windows, session counts, focus time, and last activity:

```sh
npm run metrics:report
```

Export every tracked person to a CSV that can be opened in Numbers or Excel:

```sh
npm run metrics:report -- --csv=/tmp/focana-usage-report.csv
```

The report uses precise opt-in Focus Ledger activity when available and labels session-feedback data as a lower-bound fallback. It never queries or exports task titles, notes, or detour text. Use `--help` for custom time windows and other output options.

Release operators should link the ignored local Vercel configuration once per clone:

```sh
vercel link --cwd web
```

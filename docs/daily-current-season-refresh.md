# Daily NBA season stats refresh

The refresh fetches regular-season NBA player averages, recalculates the credit price inputs, stages the season rows in Supabase, and then switches `is_current` to that season in one database function call. It runs daily at 14:00 UTC during October through June, after the overnight games, and can also be started manually from GitHub Actions. The NBA stats feed can lag the final game, and GitHub may delay scheduled runs.

## One-time setup

1. In the Supabase SQL Editor, run `supabase/current-season-refresh.sql`. This installs the restricted RPC the sync script uses to switch seasons atomically.
2. In GitHub repository Settings → Secrets and variables → Actions, add `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Use the existing project URL and the service-role key; keep the key in Actions secrets only.
3. Push the repository changes to `main`. GitHub Actions will then show **Refresh current NBA season stats**. Use **Run workflow** for a manual run. For a sync-only run using the checked-in `src/data/players.json` file, turn off the `refresh_stats` input. The first fetch succeeded locally and produced 484 2026–27 player rows; the GitHub runner could not connect to the NBA Stats endpoint on its first attempt.

The workflow updates the Supabase player pool used by game modes; it does not deploy the website. The updater detects the NBA season from the UTC date. Set `NBA_SEASON` (for example, `2026-27`) only when intentionally running it for a different season.

## Local usage

Run `npm run update-data` to fetch and write `src/data/players.json`. To sync that file to Supabase, run `npm run sync-current-season` with `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set and after applying the SQL setup above. A normal local data refresh alone does not change Supabase.

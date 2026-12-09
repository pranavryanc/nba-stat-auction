import { createClient } from '@supabase/supabase-js';

const endpoint = 'https://stats.nba.com/stats/leaguedashplayerstats';
const headers = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36',
  Referer: 'https://www.nba.com/',
  Origin: 'https://www.nba.com',
  Accept: 'application/json, text/plain, */*',
};
const commonParams = {
  College: '',
  Conference: '',
  Country: '',
  DateFrom: '',
  DateTo: '',
  Division: '',
  DraftPick: '',
  DraftYear: '',
  GameScope: '',
  GameSegment: '',
  Height: '',
  LastNGames: '0',
  LeagueID: '00',
  Location: '',
  Month: '0',
  OpponentTeamID: '0',
  Outcome: '',
  PORound: '0',
  PaceAdjust: 'N',
  PerMode: 'PerGame',
  Period: '0',
  PlayerExperience: '',
  PlayerPosition: '',
  PlusMinus: 'N',
  Rank: 'N',
  SeasonSegment: '',
  SeasonType: 'Regular Season',
  ShotClockRange: '',
  StarterBench: '',
  TeamID: '0',
  TwoWay: '0',
  VsConference: '',
  VsDivision: '',
  Weight: '',
};

const supabaseUrl = process.env.SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseUrl || !serviceRoleKey) {
  throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY before running this script.');
}

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function getSeasonRows(season) {
  const url = new URL(endpoint);
  Object.entries({ ...commonParams, MeasureType: 'Base', Season: season }).forEach(([key, value]) =>
    url.searchParams.set(key, value),
  );

  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error(`NBA Stats returned HTTP ${response.status}.`);
      const json = await response.json();
      const set = json.resultSets?.[0];
      if (!set) throw new Error('NBA Stats returned no player result set.');
      return set.rowSet.map((row) =>
        Object.fromEntries(set.headers.map((header, index) => [header, row[index]])),
      );
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
  throw lastError;
}

async function main() {
  const seasonSet = new Set();
  for (let start = 0; ; start += 1000) {
    const { data, error } = await supabase
      .from('player_seasons')
      .select('season')
      .range(start, start + 999);
    if (error) throw new Error(`Could not read database seasons: ${error.message}`);
    for (const row of data ?? []) seasonSet.add(row.season);
    if (!data || data.length < 1000) break;
  }

  const seasons = [...seasonSet].sort();
  if (!seasons.length) throw new Error('No player seasons were found to backfill.');

  let totalMatched = 0;
  for (const season of seasons) {
    const rows = await getSeasonRows(season);
    const updates = rows
      .filter((row) => Number.isInteger(Number(row.PLAYER_ID)) && Number.isFinite(Number(row.GP)))
      .map((row) => ({
        season,
        original_player_id: Number(row.PLAYER_ID),
        games_played: Number(row.GP),
      }));

    let updated = 0;
    for (let start = 0; start < updates.length; start += 500) {
      const { data, error } = await supabase.rpc('backfill_player_games_played', {
        p_rows: updates.slice(start, start + 500),
      });
      if (error) throw new Error(`Could not backfill ${season}: ${error.message}`);
      updated += Number(data ?? 0);
    }
    totalMatched += updated;
    console.log(`${season}: updated games played for ${updated} player-seasons.`);
    await new Promise((resolve) => setTimeout(resolve, 750));
  }

  const { count, error: countError } = await supabase
    .from('player_seasons')
    .select('id', { count: 'exact', head: true })
    .is('games_played', null);
  if (countError) throw new Error(`Could not verify backfill: ${countError.message}`);
  if (count !== 0) {
    throw new Error(`${count} player-seasons still have no games-played value.`);
  }
  console.log(
    `Backfill complete: ${totalMatched} player-seasons updated; no null GP values remain.`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

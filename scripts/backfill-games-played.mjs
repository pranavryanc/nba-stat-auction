import { createClient } from '@supabase/supabase-js';

const endpoint = 'https://stats.nba.com/stats/leaguedashplayerstats';
const espnEndpoint =
  'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete';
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
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
      if (!response.ok) throw new Error(`NBA Stats returned HTTP ${response.status}.`);
      const json = await response.json();
      const set = json.resultSets?.[0];
      if (!set) throw new Error('NBA Stats returned no player result set.');
      return set.rowSet.map((row) =>
        Object.fromEntries(set.headers.map((header, index) => [header, row[index]])),
      );
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  throw lastError;
}

async function getEspnSeasonRows(season) {
  const url = new URL(espnEndpoint);
  url.searchParams.set('category', 'offensive');
  url.searchParams.set('season', String(Number(season.slice(0, 4)) + 1));
  url.searchParams.set('seasontype', '2');
  url.searchParams.set('limit', '1000');
  url.searchParams.set('page', '1');

  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`ESPN returned HTTP ${response.status}.`);
  const json = await response.json();
  if (!Array.isArray(json.athletes) || !Array.isArray(json.categories)) {
    throw new Error('ESPN returned an unexpected player result set.');
  }
  if (json.pagination?.pages > 1 || json.athletes.length < 1) {
    throw new Error('ESPN returned an incomplete or empty player result set.');
  }

  const general = json.categories.find((category) => category.name === 'general');
  const gamesPlayedIndex = general?.names?.indexOf('gamesPlayed') ?? -1;
  if (gamesPlayedIndex < 0) throw new Error('ESPN did not include games played.');

  return json.athletes
    .filter(({ athlete, categories }) => athlete?.displayName && Array.isArray(categories))
    .map(({ athlete, categories }) => {
      const generalStats = categories.find((category) => category.name === 'general');
      return {
        PLAYER_NAME: athlete.displayName,
        GP: Number(generalStats?.values?.[gamesPlayedIndex]),
      };
    })
    .filter((row) => Number.isFinite(row.GP));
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
    let rows;
    let source = 'ESPN';
    try {
      rows = await getEspnSeasonRows(season);
    } catch (espnError) {
      source = 'NBA Stats fallback';
      console.warn(
        `${season}: ESPN unavailable (${espnError instanceof Error ? espnError.message : espnError}); trying NBA Stats.`,
      );
      rows = await getSeasonRows(season);
    }
    const updates = rows
      .filter(
        (row) =>
          Number.isFinite(Number(row.GP)) &&
          (Number.isInteger(Number(row.PLAYER_ID)) || typeof row.PLAYER_NAME === 'string'),
      )
      .map((row) => ({
        season,
        original_player_id: Number.isInteger(Number(row.PLAYER_ID)) ? Number(row.PLAYER_ID) : null,
        player_name: row.PLAYER_NAME ?? null,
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
    console.log(`${season}: updated games played for ${updated} player-seasons using ${source}.`);
    await new Promise((resolve) => setTimeout(resolve, 750));
  }

  const { count, error: countError } = await supabase
    .from('player_seasons')
    .select('id', { count: 'exact', head: true })
    .is('games_played', null);
  if (countError) throw new Error(`Could not verify backfill: ${countError.message}`);
  if (count > 0) {
    console.warn(
      `${count} player-seasons have no verified games-played value and will be excluded from player pools.`,
    );
  }
  console.log(`Backfill complete: ${totalMatched} player-seasons updated.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

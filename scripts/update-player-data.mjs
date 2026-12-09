import { mkdir, readFile, writeFile } from 'node:fs/promises';
import {
  fetchBasketballReferencePositions,
  findPositionRecord,
  normalizePlayerName,
  POSITION_ELIGIBILITY_THRESHOLD,
} from './basketball-reference-positions.mjs';

const season =
  process.env.NBA_SEASON ??
  (() => {
    const now = new Date();
    const startYear = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
  })();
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
  Season: season,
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

async function getRows(measureType) {
  const url = new URL(endpoint);
  Object.entries({ ...commonParams, MeasureType: measureType }).forEach(([k, v]) =>
    url.searchParams.set(k, v),
  );
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok)
    throw new Error(`NBA Stats request failed (${response.status}) for ${measureType}`);
  const json = await response.json();
  const set = json.resultSets?.[0];
  if (!set) throw new Error(`No ${measureType} result set returned.`);
  return set.rowSet.map((row) =>
    Object.fromEntries(set.headers.map((header, i) => [header, row[i]])),
  );
}

const nbaTeamAbbreviations = {
  GS: 'GSW',
  NY: 'NYK',
  NO: 'NOP',
  SA: 'SAS',
  PHO: 'PHX',
};

function categoryValues(player, definitions, categoryName) {
  const definition = definitions.get(categoryName);
  const category = player.categories?.find((item) => item.name === categoryName);
  if (!definition || !category?.values) return {};
  return Object.fromEntries(
    definition.names.map((name, index) => [name, Number(category.values[index]) || 0]),
  );
}

async function getESPNRows() {
  const seasonYear = Number(season.slice(0, 4)) + 1;
  const url = new URL(espnEndpoint);
  url.searchParams.set('season', String(seasonYear));
  url.searchParams.set('seasontype', '2');
  url.searchParams.set('category', 'offensive');
  url.searchParams.set('limit', '1000');
  url.searchParams.set('page', '1');

  let response;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      });
      if (response.ok) break;
      if (attempt === 2) throw new Error(`ESPN request failed (${response.status}) for ${season}.`);
    } catch (error) {
      if (attempt === 2) throw error;
      console.warn(`ESPN request failed; retrying once (${error.message}).`);
    }
  }

  const json = await response.json();
  if (!Array.isArray(json.athletes) || !Array.isArray(json.categories))
    throw new Error('ESPN returned an unexpected player statistics response.');
  if (json.pagination?.pages > 1 && json.athletes.length < json.pagination.count)
    throw new Error(
      `ESPN returned only ${json.athletes.length} of ${json.pagination.count} players; refusing a partial refresh.`,
    );

  const definitions = new Map(json.categories.map((category) => [category.name, category]));
  const existing = JSON.parse(
    await readFile(new URL('../src/data/players.json', import.meta.url), 'utf8'),
  );
  const existingByName = new Map(
    existing.map((player) => [normalizePlayerName(player.name), player]),
  );

  return json.athletes
    .map(({ athlete, categories }) => {
      if (!athlete?.displayName || !Array.isArray(categories)) return null;
      const player = { athlete, categories };
      const general = categoryValues(player, definitions, 'general');
      const offense = categoryValues(player, definitions, 'offensive');
      const defense = categoryValues(player, definitions, 'defensive');
      const prior = existingByName.get(normalizePlayerName(athlete.displayName));
      const rawTeam = athlete.teamShortName ?? athlete.teams?.[0]?.abbreviation ?? '';
      const teamAbbreviation = nbaTeamAbbreviations[rawTeam] ?? rawTeam;
      const games = general.gamesPlayed ?? 0;
      const points = offense.avgPoints ?? 0;
      const rebounds = general.avgRebounds ?? 0;
      const assists = offense.avgAssists ?? 0;
      const steals = defense.avgSteals ?? 0;
      const blocks = defense.avgBlocks ?? 0;
      const fga = offense.avgFieldGoalsAttempted ?? 0;
      const fta = offense.avgFreeThrowsAttempted ?? 0;
      const minutes = general.avgMinutes ?? 0;
      const impactProxy = clamp(
        (points + rebounds * 0.7 + assists * 0.9 + steals * 1.8 + blocks * 1.6) / 4.2 - 5,
        -8,
        14,
      );
      const usageProxy = clamp(15 + points * 0.42 + assists * 0.22, 8, 42);
      const trueShooting = fga + 0.44 * fta > 0 ? (points / (2 * (fga + 0.44 * fta))) * 100 : 0;
      const listedPosition = String(athlete.position?.abbreviation ?? '').toUpperCase();
      const mappedPosition = listedPosition.includes('C')
        ? 'C'
        : listedPosition.includes('G')
          ? 'G'
          : 'F';

      return {
        PLAYER_ID: prior?.id ?? n(athlete.id),
        PLAYER_NAME: athlete.displayName,
        TEAM_ABBREVIATION: teamAbbreviation,
        GP: games,
        MIN: minutes,
        PTS: points,
        REB: rebounds,
        AST: assists,
        STL: steals,
        BLK: blocks,
        FG3_PCT: (offense.threePointFieldGoalPct ?? 0) / 100,
        PLAYER_POSITION: prior?.position ?? mappedPosition,
        _photo: prior?.id
          ? `https://cdn.nba.com/headshots/nba/latest/1040x760/${prior.id}.png`
          : athlete.headshot?.href,
        _teamName: athlete.teamName,
        _prior: prior,
        _advanced: {
          PIE: 0.1 + impactProxy / 55,
          TS_PCT: trueShooting / 100,
          OFF_RATING: clamp(108 + impactProxy * 1.15, 88, 132),
          DEF_RATING: clamp(113 - (steals * 1.6 + blocks * 1.4 + rebounds * 0.18), 92, 124),
          USG_PCT: usageProxy / 100,
          AST_PCT: clamp(assists * 4.2, 2, 55) / 100,
          REB_PCT: clamp(rebounds * 1.45, 2, 30) / 100,
        },
      };
    })
    .filter((player) => player && player.GP > 0 && player.TEAM_ABBREVIATION);
}

const teamNames = {
  ATL: 'Atlanta Hawks',
  BOS: 'Boston Celtics',
  BKN: 'Brooklyn Nets',
  CHA: 'Charlotte Hornets',
  CHI: 'Chicago Bulls',
  CLE: 'Cleveland Cavaliers',
  DAL: 'Dallas Mavericks',
  DEN: 'Denver Nuggets',
  DET: 'Detroit Pistons',
  GSW: 'Golden State Warriors',
  HOU: 'Houston Rockets',
  IND: 'Indiana Pacers',
  LAC: 'Los Angeles Clippers',
  LAL: 'Los Angeles Lakers',
  MEM: 'Memphis Grizzlies',
  MIA: 'Miami Heat',
  MIL: 'Milwaukee Bucks',
  MIN: 'Minnesota Timberwolves',
  NOP: 'New Orleans Pelicans',
  NYK: 'New York Knicks',
  OKC: 'Oklahoma City Thunder',
  ORL: 'Orlando Magic',
  PHI: 'Philadelphia 76ers',
  PHX: 'Phoenix Suns',
  POR: 'Portland Trail Blazers',
  SAC: 'Sacramento Kings',
  SAS: 'San Antonio Spurs',
  TOR: 'Toronto Raptors',
  UTA: 'Utah Jazz',
  WAS: 'Washington Wizards',
};

const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const pct = (value) => n(value) * 100;
const round1 = (value) => Math.round(value * 10) / 10;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const inferPosition = (p) =>
  n(p.REB) >= 8 || (n(p.BLK) >= 1.4 && n(p.AST) < 4) ? 'C' : n(p.AST) >= 5 ? 'G' : 'F';
const inferEligiblePositions = (_p, primary) => [primary];

try {
  console.log(
    `Using a ${Math.round(POSITION_ELIGIBILITY_THRESHOLD * 100)}% positional-minutes threshold for eligibility.`,
  );
  console.log(`Downloading ${season} NBA base statistics…`);
  let base;
  let advancedById;
  let source = 'NBA Stats';
  try {
    base = await getRows('Base');
    console.log(`Downloading ${season} NBA advanced statistics…`);
    const advanced = await getRows('Advanced');
    advancedById = new Map(advanced.map((row) => [row.PLAYER_ID, row]));
  } catch (error) {
    console.warn(
      `NBA Stats was unavailable (${error instanceof Error ? error.message : error}); trying ESPN's season feed.`,
    );
    base = await getESPNRows();
    advancedById = new Map(base.map((row) => [row.PLAYER_ID, row._advanced]));
    source = 'ESPN';
  }
  let positionMap = new Map();
  try {
    console.log('Downloading Basketball-Reference positional-minute estimates…');
    positionMap = await fetchBasketballReferencePositions(season, {
      attempts: 1,
      timeoutMs: 15000,
    });
    console.log(`Matched positional estimates for ${positionMap.size} player names.`);
  } catch (error) {
    console.warn(
      `Position estimates were unavailable; using the statistical fallback (${error instanceof Error ? error.message : error}).`,
    );
  }

  const players = base
    .filter((p) => n(p.GP) > 0 && p.TEAM_ABBREVIATION)
    .map((p) => {
      const a = advancedById.get(p.PLAYER_ID) ?? {};
      const points = round1(n(p.PTS));
      const rebounds = round1(n(p.REB));
      const assists = round1(n(p.AST));
      const steals = round1(n(p.STL));
      const blocks = round1(n(p.BLK));
      const impactProxy = round1((n(a.PIE) - 0.1) * 55);
      const fallbackPosition = inferPosition(p);
      const positionRecord = findPositionRecord(positionMap, p.PLAYER_NAME, p.TEAM_ABBREVIATION);
      const position = positionRecord?.position ?? p.PLAYER_POSITION ?? fallbackPosition;
      const previous = p._prior ?? {};
      return {
        id: n(p.PLAYER_ID),
        name: p.PLAYER_NAME,
        team: teamNames[p.TEAM_ABBREVIATION] ?? p._teamName ?? p.TEAM_ABBREVIATION,
        teamAbbreviation: p.TEAM_ABBREVIATION,
        position,
        eligiblePositions:
          positionRecord?.eligiblePositions ??
          previous.eligiblePositions ??
          inferEligiblePositions(p, position),
        detailedPositions: positionRecord?.detailedPositions ?? previous.detailedPositions,
        primaryDetailedPosition:
          positionRecord?.primaryDetailedPosition ?? previous.primaryDetailedPosition,
        listedDetailedPosition:
          positionRecord?.listedDetailedPosition ?? previous.listedDetailedPosition,
        positionPercentages: positionRecord?.positionPercentages ?? previous.positionPercentages,
        positionSource:
          positionRecord?.positionSource ?? previous.positionSource ?? 'statistical-fallback',
        photo: p._photo ?? `https://cdn.nba.com/headshots/nba/latest/1040x760/${p.PLAYER_ID}.png`,
        teamLogo: `https://cdn.nba.com/logos/nba/${p.TEAM_ABBREVIATION}/global/L/logo.svg`,
        points,
        rebounds,
        assists,
        steals,
        blocks,
        season,
        gamesPlayed: n(p.GP),
        price: Math.round(points + rebounds + assists + steals + blocks),
        threePointPercentage: round1(pct(p.FG3_PCT)),
        trueShooting: round1(pct(a.TS_PCT)),
        offensiveRating: round1(n(a.OFF_RATING)),
        defensiveRating: round1(n(a.DEF_RATING)),
        usageRate: round1(pct(a.USG_PCT)),
        assistPercentage: round1(pct(a.AST_PCT)),
        reboundPercentage: round1(pct(a.REB_PCT)),
        stealPercentage: round1((n(p.STL) / Math.max(n(p.MIN), 1)) * 48),
        blockPercentage: round1((n(p.BLK) / Math.max(n(p.MIN), 1)) * 48),
        playerEfficiencyRating: round1(clamp(15 + impactProxy * 1.5, 3, 35)),
        winShares: round1(clamp((n(p.GP) * Math.max(0, impactProxy + 2)) / 55, 0, 18)),
        boxPlusMinus: impactProxy,
        estimatedPlusMinus: round1(impactProxy * 0.85),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  if (players.length < 80)
    throw new Error(
      `Only ${players.length} players were returned; refusing to overwrite the database.`,
    );
  await mkdir(new URL('../src/data/', import.meta.url), { recursive: true });
  await writeFile(
    new URL('../src/data/players.json', import.meta.url),
    `${JSON.stringify(players, null, 2)}\n`,
  );
  console.log(
    `Updated src/data/players.json with ${players.length} players from the ${season} regular season (${source}).`,
  );
} catch (error) {
  console.error('\nCould not update player data.');
  console.error(error instanceof Error ? error.message : error);
  console.error(
    'Your existing players.json file was not changed. Try again on a normal internet connection.',
  );
  process.exitCode = 1;
}

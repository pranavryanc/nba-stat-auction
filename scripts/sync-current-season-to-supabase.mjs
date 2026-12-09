import fs from 'node:fs';
import process from 'node:process';

import { createClient } from '@supabase/supabase-js';

const playersPath = process.argv[2] ?? 'src/data/players.json';
const expectedSeason = process.env.NBA_SEASON;
const supabaseUrl = process.env.SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BATCH_SIZE = 500;

function required(value, field, player) {
  if (value === undefined || value === null || value === '') {
    throw new Error(
      `Missing ${field} for ${player.name ?? 'unknown player'} (${player.id ?? 'no id'}).`,
    );
  }
  return value;
}

async function main() {
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY before running this script.');
  }
  const players = JSON.parse(fs.readFileSync(playersPath, 'utf8'));
  if (!Array.isArray(players) || players.length < 80) {
    throw new Error('Current player data must be an array with at least 80 players.');
  }
  const seasons = [...new Set(players.map((player) => player.season))];
  if (seasons.length !== 1 || !seasons[0]) {
    throw new Error('players.json must contain exactly one NBA season.');
  }
  const season = seasons[0];
  if (expectedSeason && expectedSeason !== season) {
    throw new Error(`Expected ${expectedSeason}, but players.json contains ${season}.`);
  }
  const rows = players.map((player) => {
    const playerId = Number(player.id);
    if (!Number.isInteger(playerId)) throw new Error(`Invalid player id for ${player.name}.`);
    return {
      id: `${season}-${playerId}`,
      original_player_id: playerId,
      name: required(player.name, 'name', player),
      season,
      team_name: player.team && player.team !== player.teamAbbreviation ? player.team : null,
      team_abbreviation: required(player.teamAbbreviation, 'teamAbbreviation', player),
      position: required(player.position, 'position', player),
      eligible_positions: player.eligiblePositions ?? [],
      detailed_positions: player.detailedPositions ?? null,
      primary_detailed_position: player.primaryDetailedPosition ?? null,
      listed_detailed_position: player.listedDetailedPosition ?? null,
      position_percentages: player.positionPercentages ?? null,
      position_source: required(player.positionSource, 'positionSource', player),
      photo: player.photo ?? null,
      team_logo: player.teamLogo ?? null,
      points: required(player.points, 'points', player),
      rebounds: required(player.rebounds, 'rebounds', player),
      assists: required(player.assists, 'assists', player),
      steals: required(player.steals, 'steals', player),
      blocks: required(player.blocks, 'blocks', player),
      games_played: required(player.gamesPlayed, 'gamesPlayed', player),
      price: required(player.price, 'price', player),
      three_point_percentage: required(player.threePointPercentage, 'threePointPercentage', player),
      true_shooting: required(player.trueShooting, 'trueShooting', player),
      offensive_rating: required(player.offensiveRating, 'offensiveRating', player),
      defensive_rating: required(player.defensiveRating, 'defensiveRating', player),
      usage_rate: required(player.usageRate, 'usageRate', player),
      assist_percentage: required(player.assistPercentage, 'assistPercentage', player),
      rebound_percentage: required(player.reboundPercentage, 'reboundPercentage', player),
      steal_percentage: required(player.stealPercentage, 'stealPercentage', player),
      block_percentage: required(player.blockPercentage, 'blockPercentage', player),
      player_efficiency_rating: required(
        player.playerEfficiencyRating,
        'playerEfficiencyRating',
        player,
      ),
      win_shares: required(player.winShares, 'winShares', player),
      box_plus_minus: required(player.boxPlusMinus, 'boxPlusMinus', player),
      estimated_plus_minus: required(player.estimatedPlusMinus, 'estimatedPlusMinus', player),
      is_current: false,
      source_file: 'players.json',
      updated_at: new Date().toISOString(),
    };
  });
  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: activeRows, error: activeError } = await supabase
    .from('player_seasons')
    .select('season')
    .eq('is_current', true);
  if (activeError) throw new Error(`Could not read active season: ${activeError.message}`);
  const activeSeasons = [...new Set((activeRows ?? []).map((row) => row.season))];
  if (activeSeasons.length > 1) {
    throw new Error(`Multiple seasons are marked current: ${activeSeasons.join(', ')}.`);
  }
  // Keep the current pool available while refreshing the same season. New-season rows
  // are staged inactive until the SQL function switches all season flags atomically.
  if (activeSeasons[0] === season)
    rows.forEach((row) => {
      row.is_current = true;
    });
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE);
    const { error } = await supabase.from('player_seasons').upsert(batch, { onConflict: 'id' });
    if (error)
      throw new Error(
        `Upload failed for rows ${start + 1}-${start + batch.length}: ${error.message}`,
      );
    console.log(`Uploaded ${Math.min(start + BATCH_SIZE, rows.length)}/${rows.length} rows.`);
  }
  const { error: switchError } = await supabase.rpc('set_current_player_season', {
    p_season: season,
  });
  if (switchError) {
    throw new Error(
      `Rows uploaded, but current-season switch failed: ${switchError.message}. Apply supabase/current-season-refresh.sql first.`,
    );
  }
  console.log(
    `Refreshed ${rows.length} player records for ${season}; the current-season flag was switched atomically.`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

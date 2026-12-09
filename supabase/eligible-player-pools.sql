-- Phase 2: run only after the backfill workflow reports zero missing GP values.
do $$
begin
  if exists (select 1 from public.player_seasons where games_played is null) then
    raise exception 'Games-played backfill is incomplete; eligible player pools were not enabled.';
  end if;
end;
$$;

alter table public.player_seasons
  alter column games_played set not null;

create index if not exists player_seasons_season_team_games_idx
  on public.player_seasons (season, team_abbreviation, games_played desc);

create or replace function public.get_random_historic_players(
  p_limit integer default 100
) returns setof public.player_seasons
language sql
volatile
security invoker
set search_path = public
as $$
  with team_game_counts as (
    select season, team_abbreviation, max(games_played) as team_games
    from public.player_seasons
    group by season, team_abbreviation
  ), eligible as (
    select ps.*
    from public.player_seasons ps
    join team_game_counts tgc
      on tgc.season = ps.season
      and tgc.team_abbreviation = ps.team_abbreviation
    where not ps.is_current
      and ps.season < coalesce(
        (select max(current_season.season)
         from public.player_seasons current_season
         where current_season.is_current),
        '9999-99'
      )
      and ps.games_played >= ceil(tgc.team_games * 0.70)
  ), one_season_per_player as (
    select distinct on (lower(eligible.name)) eligible.*
    from eligible
    order by lower(eligible.name), random()
  )
  select *
  from one_season_per_player
  order by random()
  limit greatest(1, least(coalesce(p_limit, 100), 100));
$$;

revoke execute on function public.get_random_historic_players(integer) from public;
grant execute on function public.get_random_historic_players(integer) to anon, authenticated;

create or replace function public.create_game_session_secure(
  p_mode text,
  p_difficulty text default 'normal'
) returns table(
  session_id uuid,
  budget integer,
  challenge_date date,
  resets_at timestamptz,
  pool_ids text[]
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_mode text := lower(trim(p_mode));
  v_difficulty text := lower(trim(coalesce(p_difficulty, 'normal')));
  v_budget integer;
  v_date date := public.nba_auction_today();
  v_reset timestamptz := public.nba_auction_next_reset();
  v_pool text[];
  v_session_id uuid;
  v_expires timestamptz;
begin
  if v_user_id is null then
    raise exception 'Authentication required';
  end if;
  if v_mode not in ('classic', 'daily', 'unlimited', 'historic') then
    raise exception 'Invalid game mode';
  end if;
  if v_difficulty not in ('easy', 'normal', 'hard') then
    raise exception 'Invalid difficulty';
  end if;

  v_budget := case
    when v_mode = 'daily' then 150
    when v_difficulty = 'easy' then 175
    when v_difficulty = 'hard' then 125
    else 150
  end;

  if v_mode = 'daily' then
    with team_game_counts as (
      select season, team_abbreviation, max(games_played) as team_games
      from public.player_seasons
      where is_current
      group by season, team_abbreviation
    )
    select array_agg(id order by sort_key)
    into v_pool
    from (
      select ps.id, md5(v_date::text || ':' || ps.id) as sort_key
      from public.player_seasons ps
      join team_game_counts tgc
        on tgc.season = ps.season
        and tgc.team_abbreviation = ps.team_abbreviation
      where ps.is_current
        and ps.games_played >= ceil(tgc.team_games * 0.70)
      order by sort_key
      limit 80
    ) q;
    v_expires := v_reset;
  elsif v_mode in ('classic', 'unlimited') then
    with team_game_counts as (
      select season, team_abbreviation, max(games_played) as team_games
      from public.player_seasons
      where is_current
      group by season, team_abbreviation
    )
    select array_agg(id)
    into v_pool
    from (
      select ps.id
      from public.player_seasons ps
      join team_game_counts tgc
        on tgc.season = ps.season
        and tgc.team_abbreviation = ps.team_abbreviation
      where ps.is_current
        and ps.games_played >= ceil(tgc.team_games * 0.70)
      order by random()
      limit 80
    ) q;
    v_expires := now() + interval '12 hours';
  else
    with team_game_counts as (
      select season, team_abbreviation, max(games_played) as team_games
      from public.player_seasons
      group by season, team_abbreviation
    ), eligible as (
      select ps.id, ps.name
      from public.player_seasons ps
      join team_game_counts tgc
        on tgc.season = ps.season
        and tgc.team_abbreviation = ps.team_abbreviation
      where not ps.is_current
        and ps.season < coalesce(
          (select max(current_season.season)
           from public.player_seasons current_season
           where current_season.is_current),
          '9999-99'
        )
        and ps.games_played >= ceil(tgc.team_games * 0.70)
    ), one_season_per_player as (
      select distinct on (lower(eligible.name)) eligible.id, eligible.name
      from eligible
      order by lower(eligible.name), random()
    )
    select array_agg(id)
    into v_pool
    from (
      select id
      from one_season_per_player
      order by random()
      limit 100
    ) q;
    v_expires := now() + interval '12 hours';
  end if;

  if cardinality(v_pool) < (case when v_mode = 'historic' then 100 else 80 end) then
    raise exception 'Not enough players meet the 70-percent games-played pool requirement';
  end if;

  insert into public.game_sessions(
    user_id, mode, difficulty, budget, challenge_date, pool_ids, expires_at
  )
  values (
    v_user_id,
    v_mode,
    v_difficulty,
    v_budget,
    case when v_mode = 'daily' then v_date else null end,
    v_pool,
    v_expires
  )
  returning id into v_session_id;

  return query
  select
    v_session_id,
    v_budget,
    case when v_mode = 'daily' then v_date else null end,
    case when v_mode = 'daily' then v_reset else v_expires end,
    v_pool;
end;
$$;

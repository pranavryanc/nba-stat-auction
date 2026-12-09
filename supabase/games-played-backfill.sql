-- Phase 1: add the field and the service-role-only backfill endpoint.
-- Run this before .github/workflows/backfill-games-played.yml.
alter table public.player_seasons
  add column if not exists games_played integer;

alter table public.player_seasons
  drop constraint if exists player_seasons_games_played_nonnegative;
alter table public.player_seasons
  add constraint player_seasons_games_played_nonnegative
  check (games_played is null or games_played >= 0);

create or replace function public.backfill_player_games_played(p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  updated_count integer;
begin
  if jsonb_typeof(p_rows) <> 'array' then
    raise exception 'Player games-played updates must be a JSON array.';
  end if;

  update public.player_seasons ps
  set games_played = updates.games_played
  from jsonb_to_recordset(p_rows) as updates(
    season text,
    original_player_id bigint,
    player_name text,
    games_played integer
  )
  where ps.season = updates.season
    and (
      (updates.original_player_id is not null and ps.original_player_id = updates.original_player_id)
      or (
        updates.original_player_id is null
        and updates.player_name is not null
        and lower(btrim(ps.name)) = lower(btrim(updates.player_name))
      )
    )
    and updates.games_played >= 0;

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

revoke all on function public.backfill_player_games_played(jsonb) from public, anon, authenticated;
grant execute on function public.backfill_player_games_played(jsonb) to service_role;

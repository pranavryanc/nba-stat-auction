-- Apply once in the Supabase SQL Editor before enabling the scheduled refresh.
create or replace function public.set_current_player_season(p_season text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_season !~ '^[0-9]{4}-[0-9]{2}$' then
    raise exception 'Invalid season format: %', p_season;
  end if;
  if not exists (select 1 from public.player_seasons where season = p_season) then
    raise exception 'No player rows found for season %', p_season;
  end if;
  update public.player_seasons
  set is_current = (season = p_season), updated_at = now()
  where is_current is distinct from (season = p_season);
end;
$$;

revoke all on function public.set_current_player_season(text) from public, anon, authenticated;
grant execute on function public.set_current_player_season(text) to service_role;


-- Historic Mode excludes the active season, so the previous season remains
-- available there after the current-season flag moves to the new season.
create or replace function public.get_random_historic_players(
  p_limit integer default 100
) returns setof public.player_seasons
language sql
volatile
security invoker
set search_path = public
as $$
  with one_season_per_player as (
    select distinct on (lower(ps.name)) ps.*
    from public.player_seasons ps
    where not ps.is_current
    order by lower(ps.name), random()
  )
  select *
  from one_season_per_player
  order by random()
  limit greatest(1, least(coalesce(p_limit, 100), 100));
$$;

revoke execute on function public.get_random_historic_players(integer) from public;
grant execute on function public.get_random_historic_players(integer) to anon, authenticated;

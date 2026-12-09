-- Pool-relative team ratings for NBA Stat Auction.
-- Run this complete script in the Supabase SQL editor before releasing the app.

alter table public.high_scores add column if not exists rating_version integer not null default 1;
alter table public.daily_scores add column if not exists rating_version integer not null default 1;

create table if not exists public.pool_rating_benchmarks (
  session_id uuid primary key references public.game_sessions(id) on delete cascade,
  player_ids text[] not null,
  raw_overall integer not null,
  created_at timestamptz not null default now()
);
alter table public.pool_rating_benchmarks enable row level security;
revoke all on public.pool_rating_benchmarks from anon, authenticated;

create or replace function public.nba_rating_roster_valid(p_ids text[])
returns boolean language sql stable set search_path = public as $$
  with recursive picked as (
    select ps.id, case when cardinality(coalesce(ps.eligible_positions, '{}'::text[])) = 0
      then array[ps.position] else ps.eligible_positions end as positions
    from public.player_seasons ps where ps.id = any(p_ids)
  ), assigned(slot, ids) as (
    select 0, '{}'::text[]
    union all
    select a.slot + 1, a.ids || p.id
    from assigned a join picked p on not (p.id = any(a.ids)) and
      case a.slot when 0 then 'G' = any(p.positions) when 1 then 'G' = any(p.positions)
        when 2 then 'F' = any(p.positions) when 3 then 'F' = any(p.positions)
        when 4 then 'C' = any(p.positions) else false end
    where a.slot < 5
  )
  select cardinality(p_ids) = 5 and (select count(*) from picked) = 5
    and exists (select 1 from assigned where slot = 5)
$$;

create or replace function public.nba_lineup_rating(p_ids text[])
returns table(raw_overall integer, projected_wins integer, net_rating numeric, star_power double precision)
language plpgsql stable security definer set search_path = public as $$
declare
  pts float8; ast_pct float8; reb_pct float8; ts float8; def_rtg float8; three_pct float8;
  stocks float8; avg_impact float8; min_impact float8; max_impact float8; second_impact float8;
  creators int; elite_creators int; shooters int; elite_shooters int; nonshooters int;
  high_usage int; extreme_usage int; usage_spread float8; scoring float8; efficiency float8;
  playmaking float8; rebounding float8; spacing float8; defense float8; skill float8;
  size_rating float8; usage_penalty float8 := 0; fit float8; offense float8; def_cat float8;
  off_rtg float8; def_rating float8; win_pct float8; base_wins float8;
  weak_adj float8 := 0; fit_adj float8 := 0; two_way_adj float8 := 0; flaw_adj float8 := 0;
  gap float8;
begin
  if cardinality(p_ids) <> 5 or not public.nba_rating_roster_valid(p_ids) then
    raise exception 'A valid five-player 2G/2F/1C lineup is required.';
  end if;
  select avg(ps.points), avg(ps.assist_percentage), avg(ps.rebound_percentage), avg(ps.true_shooting),
    avg(ps.defensive_rating), avg(ps.three_point_percentage), avg(ps.steal_percentage + ps.block_percentage),
    avg(ps.box_plus_minus * .4 + ps.estimated_plus_minus * .4 + (ps.player_efficiency_rating - 15) * .2),
    min(ps.box_plus_minus * .4 + ps.estimated_plus_minus * .4 + (ps.player_efficiency_rating - 15) * .2),
    max(ps.box_plus_minus * .4 + ps.estimated_plus_minus * .4 + (ps.player_efficiency_rating - 15) * .2),
    count(*) filter (where ps.assist_percentage >= 25), count(*) filter (where ps.assist_percentage >= 35),
    count(*) filter (where ps.three_point_percentage >= 37), count(*) filter (where ps.three_point_percentage >= 40),
    count(*) filter (where ps.three_point_percentage < 30), count(*) filter (where ps.usage_rate >= 29),
    count(*) filter (where ps.usage_rate >= 34), max(ps.usage_rate) - min(ps.usage_rate)
  into pts, ast_pct, reb_pct, ts, def_rtg, three_pct, stocks, avg_impact, min_impact, max_impact,
    creators, elite_creators, shooters, elite_shooters, nonshooters, high_usage, extreme_usage, usage_spread
  from public.player_seasons ps where ps.id = any(p_ids);
  select impact into second_impact from (
    select ps.box_plus_minus * .4 + ps.estimated_plus_minus * .4
      + (ps.player_efficiency_rating - 15) * .2 as impact
    from public.player_seasons ps where ps.id = any(p_ids)
    order by impact desc limit 2
  ) top_two order by impact limit 1;

  star_power := greatest(0, least(100, 50 + max_impact * 5 + coalesce(second_impact, 0) * 2));
  scoring := greatest(0, least(100, 60 + (pts - 18) * 4));
  efficiency := greatest(0, least(100, 55 + (ts - 55) * 4));
  playmaking := greatest(0, least(100, 50 + (ast_pct - 15) * 2.3 + creators * 3 + elite_creators * 2));
  rebounding := greatest(0, least(100, 55 + (reb_pct - 10) * 5));
  spacing := greatest(0, least(100, 55 + (three_pct - 33) * 3.2 + shooters * 3 + elite_shooters * 2
    - greatest(0, nonshooters - 1) * 5));
  defense := greatest(0, least(100, 70 + (114 - def_rtg) * 2.4 + (stocks - 3) * 3));
  skill := greatest(0, least(100, 50 + avg_impact * 6));
  size_rating := greatest(0, least(100, 71 + (reb_pct - 10) * 2));
  if high_usage > 2 then usage_penalty := usage_penalty + (high_usage - 2) * 4; end if;
  if extreme_usage > 2 then usage_penalty := usage_penalty + (extreme_usage - 2) * 3; end if;
  if usage_spread < 5 then usage_penalty := usage_penalty + 4; end if;
  fit := 79 + case when shooters >= 3 then 6 when shooters >= 2 then 3 else -6 end
    + case when creators >= 2 then 5 when creators = 0 then -8 else 0 end
    + case when size_rating >= 70 then 4 else 0 end + case when size_rating < 55 then -5 else 0 end
    + case when defense >= 80 then 4 when defense < 60 then -5 else 0 end - usage_penalty;
  fit := greatest(0, least(100, fit));
  offense := greatest(0, least(100, scoring * .45 + efficiency * .35 + spacing * .1 + playmaking * .1 - usage_penalty * .25));
  def_cat := greatest(0, least(100, defense * .78 + rebounding * .14 + size_rating * .08));
  raw_overall := round(greatest(0, least(100, offense * .25 + def_cat * .22 + skill * .18 + fit * .22
    + playmaking * .05 + rebounding * .04 + spacing * .04)))::integer;
  off_rtg := round((104 + offense * .18)::numeric, 1)::float8;
  def_rating := round((121 - def_cat * .17)::numeric, 1)::float8;
  net_rating := round((off_rtg - def_rating)::numeric, 1);
  win_pct := power(off_rtg, 14) / (power(off_rtg, 14) + power(def_rating, 14));
  base_wins := 41 + (win_pct * 82 - 41) * .85;
  if min_impact >= 3 then weak_adj := .75; elsif min_impact >= 1 then weak_adj := .25;
  elsif min_impact < -4 then weak_adj := -4; elsif min_impact < -2 then weak_adj := -2.5;
  elsif min_impact < 0 then weak_adj := -1.25; end if;
  if fit >= 85 then fit_adj := 1.25; elsif fit >= 75 then fit_adj := .5;
  elsif fit < 50 then fit_adj := -4; elsif fit < 60 then fit_adj := -2.5; elsif fit < 70 then fit_adj := -1; end if;
  gap := abs(offense - def_cat);
  if offense >= 82 and def_cat >= 82 then two_way_adj := 1;
  elsif offense < 55 and def_cat < 55 then two_way_adj := -5;
  elsif offense < 60 and def_cat < 60 then two_way_adj := -3;
  elsif gap >= 25 then two_way_adj := -2; elsif gap >= 18 then two_way_adj := -1; end if;
  if shooters < 2 then flaw_adj := flaw_adj - 1.5; end if;
  if creators = 0 then flaw_adj := flaw_adj - 2; end if;
  if def_cat < 50 then flaw_adj := flaw_adj - 2.5; end if;
  if rebounding < 45 then flaw_adj := flaw_adj - 1.5; end if;
  projected_wins := round(greatest(9, least(73, base_wins + greatest(0, least(.75, (star_power - 65) * .025))
    + weak_adj + fit_adj + two_way_adj + flaw_adj)))::integer;
  return next;
end;
$$;

create or replace function public.nba_best_pool_benchmark(p_session uuid)
returns table(player_ids text[], raw_overall integer)
language plpgsql security definer set search_path = public as $$
declare s public.game_sessions%rowtype; cached_benchmark public.pool_rating_benchmarks%rowtype; ids text[]; rating int;
begin
  select * into cached_benchmark from public.pool_rating_benchmarks where session_id = p_session;
  if found then player_ids := cached_benchmark.player_ids; raw_overall := cached_benchmark.raw_overall; return next; return; end if;
  select * into s from public.game_sessions where id = p_session;
  if not found then raise exception 'Game session not found.'; end if;
  with recursive pool as materialized (
    select ps.id, ps.name, ps.price,
      case when cardinality(coalesce(ps.eligible_positions, '{}'::text[])) = 0 then array[ps.position] else ps.eligible_positions end as positions,
      'G' = any(case when cardinality(coalesce(ps.eligible_positions, '{}'::text[])) = 0 then array[ps.position] else ps.eligible_positions end) as can_g,
      'F' = any(case when cardinality(coalesce(ps.eligible_positions, '{}'::text[])) = 0 then array[ps.position] else ps.eligible_positions end) as can_f,
      'C' = any(case when cardinality(coalesce(ps.eligible_positions, '{}'::text[])) = 0 then array[ps.position] else ps.eligible_positions end) as can_c,
      ps.points * 1.8 + ps.assists * 1.5 + ps.rebounds * 1.15 + ps.steals * 2.2 + ps.blocks * 2
        + ps.true_shooting * .22 + ps.box_plus_minus * 2.4 + ps.estimated_plus_minus * 2.2 - ps.price * .12 as value,
      u.ord as original_ord
    from unnest(s.pool_ids) with ordinality u(id, ord)
    join public.player_seasons ps on ps.id = u.id where ps.price <= s.budget
  ), top_pool as materialized (
    select p.* from pool p order by p.value desc, p.original_ord limit 40
  ), ordered_pool as materialized (
    select p.*, row_number() over (order by p.original_ord) as ord from top_pool p
  ), combos(ids, last_ord, n, cost, value, names, g_count, f_count, c_count, gf_count, gc_count, fc_count, eligible_count) as (
    select '{}'::text[], 0::bigint, 0, 0, 0::float8, '{}'::text[], 0, 0, 0, 0, 0, 0, 0
    union all
    select c.ids || p.id, p.ord, c.n + 1, c.cost + p.price, c.value + p.value, c.names || lower(p.name),
      c.g_count + p.can_g::int, c.f_count + p.can_f::int, c.c_count + p.can_c::int,
      c.gf_count + (p.can_g or p.can_f)::int, c.gc_count + (p.can_g or p.can_c)::int,
      c.fc_count + (p.can_f or p.can_c)::int, c.eligible_count + (p.can_g or p.can_f or p.can_c)::int
    from combos c join ordered_pool p on p.ord > c.last_ord and c.n < 5
      and c.cost + p.price <= s.budget and not (lower(p.name) = any(c.names))
  ), finalists as materialized (
    select c.ids, c.cost, c.value from combos c
    -- Hall's conditions exactly guarantee a 2G/2F/1C assignment.
    where c.n = 5 and c.g_count >= 2 and c.f_count >= 2 and c.c_count >= 1
      and c.gf_count >= 4 and c.gc_count >= 3 and c.fc_count >= 3 and c.eligible_count >= 5
    order by c.value desc, c.cost desc limit 1000
  )
  select f.ids, r.raw_overall into ids, rating
  from finalists f cross join lateral public.nba_lineup_rating(f.ids) r
  order by r.raw_overall desc, r.net_rating desc, f.cost desc limit 1;
  if ids is null then raise exception 'This pool has no feasible championship lineup.'; end if;
  insert into public.pool_rating_benchmarks(session_id, player_ids, raw_overall) values (p_session, ids, rating)
  on conflict (session_id) do update set player_ids = excluded.player_ids, raw_overall = excluded.raw_overall;
  player_ids := ids; raw_overall := rating; return next;
end;
$$;

create or replace function public.get_rating_benchmark_secure(p_session_id uuid)
returns table(player_ids text[], raw_overall integer)
language plpgsql security definer set search_path = public as $$
declare s public.game_sessions%rowtype;
begin
  if auth.uid() is null then raise exception 'Authentication required.'; end if;
  select * into s from public.game_sessions where id = p_session_id and user_id = auth.uid();
  if not found or s.expires_at <= now() then raise exception 'Game session is unavailable or expired.'; end if;
  return query select * from public.nba_best_pool_benchmark(p_session_id);
end;
$$;

create or replace function public.submit_game_score_secure_v2(p_session_id uuid, p_player_ids text[])
returns table(score integer, projected_wins integer, net_rating numeric, spent integer, challenge_date date)
language plpgsql security definer set search_path = public as $$
declare old_result record; s public.game_sessions%rowtype; b record; r record;
  email_value text := auth.jwt() ->> 'email'; user_value uuid := auth.uid(); spend_value int; score_value int; lineup_value jsonb;
begin
  if user_value is null or email_value is null then raise exception 'Authentication required.'; end if;
  -- Preserve all existing server checks for session ownership, pool membership, budget, and roster.
  select * into old_result from public.submit_game_score_secure(p_session_id, p_player_ids);
  select * into s from public.game_sessions where id = p_session_id and user_id = user_value;
  if not found then raise exception 'Game session is unavailable.'; end if;
  select * into b from public.nba_best_pool_benchmark(p_session_id);
  select * into r from public.nba_lineup_rating(p_player_ids);
  score_value := case when p_player_ids @> b.player_ids and p_player_ids <@ b.player_ids then 100
    else greatest(0, least(99, 100 - greatest(0, b.raw_overall - r.raw_overall) * 4)) end;
  select sum(ps.price)::int into spend_value from public.player_seasons ps where ps.id = any(p_player_ids);
  select jsonb_agg(jsonb_build_object('id', ps.id, 'name', ps.name, 'season', ps.season,
    'positions', array_to_string(ps.eligible_positions, '/'), 'price', ps.price) order by u.ord)
  into lineup_value from unnest(p_player_ids) with ordinality u(id, ord)
  join public.player_seasons ps on ps.id = u.id;

  update public.high_scores hs set score = score_value, projected_wins = r.projected_wins,
    net_rating = r.net_rating, spent = spend_value, lineup = lineup_value, achieved_at = now(), rating_version = 2
  where hs.email = email_value and hs.mode = s.mode and (hs.rating_version < 2 or score_value > hs.score
    or (score_value = hs.score and r.projected_wins > hs.projected_wins)
    or (score_value = hs.score and r.projected_wins = hs.projected_wins and r.net_rating > hs.net_rating)
    or (score_value = hs.score and r.projected_wins = hs.projected_wins and r.net_rating = hs.net_rating and spend_value < hs.spent));
  if s.mode = 'daily' then
    update public.daily_scores ds set score = score_value, projected_wins = r.projected_wins,
      net_rating = r.net_rating, spent = spend_value, lineup = lineup_value, achieved_at = now(), rating_version = 2
    where ds.challenge_date = s.challenge_date and ds.email = email_value and (ds.rating_version < 2 or score_value > ds.score
      or (score_value = ds.score and r.projected_wins > ds.projected_wins)
      or (score_value = ds.score and r.projected_wins = ds.projected_wins and r.net_rating > ds.net_rating)
      or (score_value = ds.score and r.projected_wins = ds.projected_wins and r.net_rating = ds.net_rating and spend_value < ds.spent));
  end if;
  score := score_value; projected_wins := r.projected_wins; net_rating := r.net_rating;
  spent := spend_value; challenge_date := old_result.challenge_date; return next;
end;
$$;

revoke all on function public.nba_rating_roster_valid(text[]) from public, anon, authenticated;
revoke all on function public.nba_lineup_rating(text[]) from public, anon, authenticated;
revoke all on function public.nba_best_pool_benchmark(uuid) from public, anon, authenticated;
revoke all on function public.get_rating_benchmark_secure(uuid) from public, anon;
revoke all on function public.submit_game_score_secure_v2(uuid,text[]) from public, anon;
revoke execute on function public.submit_game_score_secure(uuid,text[]) from public, anon, authenticated;
grant execute on function public.get_rating_benchmark_secure(uuid) to authenticated;
grant execute on function public.submit_game_score_secure_v2(uuid,text[]) to authenticated;

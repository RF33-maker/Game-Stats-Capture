-- A single game can be moved into any league you run, not only one linked to a
-- Swish competition. Before, a league that isn't on the site could never take a
-- game scored as a one-off, so it was stuck in "Single games".
--
-- Same function as 20261026 with three changes:
--   * a league with no site link is allowed: the game moves, nothing publishes,
--     and the function returns null. Picking a site fixture still needs a link.
--   * the game takes the league's name if it was still called "Single games".
--   * a linked league behaves exactly as before (moves and publishes at once).

create or replace function capture.assign_game_to_league(p_game uuid, p_league uuid, p_game_key text default null)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  g     capture.games%rowtype;
  dst   capture.leagues%rowtype;
  comp  public.competitions%rowtype;
  sched public.game_schedule%rowtype;
  v_home uuid; v_away uuid;
  v_key text;
begin
  select * into g from capture.games where uid = p_game;
  if not found then raise exception 'Game not found' using errcode = 'PT404'; end if;
  if not capture.has_league_role(g.league_uid, 'admin') then
    raise exception 'You can only move games out of a league you run' using errcode = '42501';
  end if;
  if not capture.has_league_role(p_league, 'admin') then
    raise exception 'You can only add games to a league you run' using errcode = '42501';
  end if;
  select * into dst from capture.leagues where uid = p_league;
  if dst.kind = 'personal' then raise exception 'Pick a league, not single games'; end if;
  if g.league_uid = p_league then raise exception 'That game is already in this league'; end if;
  if dst.site_league_id is null and p_game_key is not null then
    raise exception 'Link that league to a Swish competition first, then pick the game on the site';
  end if;
  if exists (select 1 from public.player_stats
              where source_type = 'swish_stats' and game_key in ('SWISH_' || g.game_code, coalesce(g.site_game_key, ''))) then
    raise exception 'This game is already published; unpublish it first';
  end if;

  if p_game_key is not null then
    select * into comp from public.competitions where league_id = dst.site_league_id;
    if not found then raise exception 'The linked Swish competition no longer exists'; end if;
    select * into sched from public.game_schedule where game_key = p_game_key;
    if not found then raise exception 'No such fixture on the site'; end if;
    if sched.league_id is distinct from comp.league_id then raise exception 'That fixture belongs to a different competition'; end if;
    if exists (select 1 from public.player_stats where game_key = p_game_key and source_type is distinct from 'swish_stats') then
      raise exception 'That fixture already has stats';
    end if;
    if exists (select 1 from capture.games where site_game_key = p_game_key and uid <> p_game) then
      raise exception 'That fixture is already being scored in another game';
    end if;
    select site_team_id into v_home from capture.game_teams where game_uid = p_game and is_home;
    select site_team_id into v_away from capture.game_teams where game_uid = p_game and not is_home;
    if v_home is distinct from sched.home_team_id or v_away is distinct from sched.away_team_id then
      raise exception 'The teams in this game are not the fixture''s home and away teams. Check each team is linked to its Swish team and that home and away are the right way round.';
    end if;
  end if;

  perform set_config('capture.linking', 'on', true);
  update capture.games
     set league_uid = p_league, home_league_team_uid = null, away_league_team_uid = null, venue_uid = null,
         -- Games made in a league carry its name; one from "Single games" takes the new league's.
         competition = case when coalesce(btrim(g.competition), '') in ('', 'Single games') then dst.name else g.competition end,
         site_game_key = p_game_key,
         adopted_livestats_url = case when p_game_key is null then null else sched."LiveStats URL" end,
         adopted_status = case when p_game_key is null then null else sched.status end
   where uid = p_game;
  perform set_config('capture.linking', 'off', true);

  -- A league that isn't on the site: the game is moved and stays private.
  if dst.site_league_id is null then return null; end if;

  if g.status <> 'setup' then
    v_key := capture.publish_game(p_game, true);
  else
    v_key := coalesce(p_game_key, 'SWISH_' || g.game_code);
  end if;
  return v_key;
end;
$$;

-- Putback dunk as a shot type. LiveStats calls it 'tipindunk', which the site
-- already labels. Without this the publisher would call it a jump shot.
-- Apply before the app that offers it goes live.
create or replace function capture._shot_sub_type(p_qualifiers text[])
returns text language sql immutable set search_path to '' as $$
  select coalesce((
    select case q
             when 'layup'         then 'layup'
             when 'driving_layup' then 'drivinglayup'
             when 'reverse_layup' then 'reverselayup'
             when 'dunk'          then 'dunk'
             when 'putback_dunk'  then 'tipindunk'
             when 'alley_oop'     then 'alleyoop'
             when 'floater'       then 'floatingjumpshot'
             when 'tip'           then 'tipinlayup'
             when 'hook'          then 'hookshot'
             when 'pullup'        then 'pullupjumpshot'
             when 'stepback'      then 'stepbackjumpshot'
             when 'turnaround'    then 'turnaroundjumpshot'
             when 'fadeaway'      then 'fadeaway'
             when 'eurostep'      then 'eurostep'
           end
      from unnest(p_qualifiers) with ordinality u(q, i)
     where q in ('layup', 'driving_layup', 'reverse_layup', 'dunk', 'putback_dunk', 'alley_oop', 'floater', 'tip',
                 'hook', 'pullup', 'stepback', 'turnaround', 'fadeaway', 'eurostep')
     order by i limit 1), 'jumpshot');
$$;
revoke all on function capture._shot_sub_type(text[]) from public, anon, authenticated;

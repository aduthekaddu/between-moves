select json_build_object(
  'move_sequence_gaps', (select count(*) from (
    select g.id from games g left join moves m on m.game_id = g.id
    group by g.id having count(m.id) <> g.current_ply
      or coalesce(max(m.ply), 0) <> g.current_ply
  ) bad),
  'standings_mismatches', (select count(*) from season_final_standings f
    where f.points <> coalesce((select sum(l.points) from season_score_ledger l
      where l.season_id=f.season_id and l.membership_id=f.membership_id
        and l.created_at <= f.finalized_at), 0)
      or f.rank <> (select 1 + count(*) from
        season_final_standings higher where higher.season_id=f.season_id
        and higher.points > f.points)),
  'missing_scored_standings', (select count(*) from (
    select distinct l.season_id, l.membership_id
      from season_score_ledger l join seasons s on s.id=l.season_id
      where s.state='closed' and l.created_at <= coalesce(
        (select min(f.finalized_at) from season_final_standings f where f.season_id=s.id),
        s.closed_at)
    except select f.season_id, f.membership_id from season_final_standings f
  ) missing),
  'cross_house_rows', (
    (select count(*) from games g join seasons s on s.id=g.season_id
      where g.house_id <> s.house_id) +
    (select count(*) from moves m join games g on g.id=m.game_id
      join memberships member on member.id=m.actor_membership_id
      where m.house_id <> g.house_id or m.house_id <> member.house_id) +
    (select count(*) from season_score_ledger l join seasons s on s.id=l.season_id
      join memberships member on member.id=l.membership_id
      where l.house_id <> s.house_id or l.house_id <> member.house_id) +
    (select count(*) from season_final_standings f join seasons s on s.id=f.season_id
      join memberships member on member.id=f.membership_id
      where f.house_id <> s.house_id or f.house_id <> member.house_id)
  )
)::text

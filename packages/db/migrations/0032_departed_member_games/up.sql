-- [BM-015] End the Games left in play by a Member who is no longer active.
--
-- From this release a departure ends them in its own transaction. The Games that are already
-- stuck end here once, as `aborted`/`abort`: no Season points, and no outbox events, because
-- nobody is waiting on a board or a Nudge for a Game that stopped moving long ago.
--
-- `completed_at` is the instant this migration runs. An aborted Game is outside the Closing Book
-- (`packages/db/src/pg-closing-book-repository.ts`) and earns no ledger row, so no Season that has
-- already closed changes its standings, its book, or its restore-drill checks.
with stuck as (
  select g.id,
         g.season_id,
         row_number() over (partition by g.season_id order by g.id) as position
    from games g
    join memberships white
      on white.id = g.white_membership_id and white.house_id = g.house_id
    join memberships black
      on black.id = g.black_membership_id and black.house_id = g.house_id
   where g.state = 'active'
     and (white.status <> 'active' or black.status <> 'active')
),
allocated as (
  update seasons s
     set game_completion_sequence = s.game_completion_sequence + totals.count,
         updated_at = now()
    from (select season_id, count(*) as count from stuck group by season_id) totals
   where s.id = totals.season_id
  returning s.id as season_id, s.game_completion_sequence - totals.count as base
)
update games g
   set state = 'completed',
       result = 'aborted',
       result_reason = 'abort',
       completed_at = now(),
       move_due_at = null,
       turn_started_at = null,
       draw_offer_membership_id = null,
       draw_offer_ply = null,
       version = g.version + 1,
       season_completion_sequence = allocated.base + stuck.position
  from stuck
  join allocated on allocated.season_id = stuck.season_id
 where g.id = stuck.id;

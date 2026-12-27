-- Put back only the Games the `up` ended: it writes no outbox event, so an aborted Game with no
-- `game.completed` event is one of its own. A Game the application aborted on a departure carries
-- that event and stays ended.
--
-- A live Game returns with both clocks as they stood, and the turn starts again now: without a turn
-- start, no Move, resignation or departure could end it.
--
-- Two things it cannot put back. A correspondence Game loses the `move_due_at` the `up` cleared,
-- so it returns to play with no deadline and queues no Nudge until its next Move. The Season
-- numbers the `up` took stay taken, which leaves a gap in `season_completion_sequence`; the gap is
-- harmless, because that column only orders completions.
update games g
   set state = 'active',
       result = null,
       result_reason = null,
       completed_at = null,
       season_completion_sequence = null,
       turn_started_at = case when g.mode = 'live' then now() end,
       version = g.version + 1
 where g.state = 'completed'
   and g.result = 'aborted'
   and g.result_reason = 'abort'
   and not exists (
     select 1
       from outbox_events e
      where e.aggregate_id = g.id and e.house_id = g.house_id and e.topic = 'game.completed'
   );

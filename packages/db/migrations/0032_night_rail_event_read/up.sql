-- [BM-038] An open Night rail stream reads its own events, so the window of recent rail events
-- for one House must not cost a scan of the whole outbox.
create index outbox_night_rail_idx on outbox_events (house_id, created_at, id)
  where topic in ('night.started', 'night.ended', 'night.chat-posted', 'night.chat-deleted',
                  'game.started', 'game.move-accepted', 'game.completed',
                  'game.draw-offer-changed');

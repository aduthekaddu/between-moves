create index outbox_pending_age_idx on outbox_events (created_at)
  where sent_at is null and failed_at is null;

create index outbox_closing_repair_idx on outbox_events (created_at, id)
  where topic = 'season.closing' and sent_at is not null;

create index games_correspondence_due_idx on games (move_due_at, id)
  where state = 'active' and mode = 'correspondence' and move_due_at is not null;

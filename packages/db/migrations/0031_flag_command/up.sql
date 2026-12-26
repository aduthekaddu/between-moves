-- [BM-041] A clock flag, claimed by a seated Member or found by a late Move, is an idempotent
-- lifecycle command like a resignation.
alter table game_lifecycle_commands drop constraint game_lifecycle_commands_action_check;
alter table game_lifecycle_commands
  add constraint game_lifecycle_commands_action_check
  check (action in ('resign', 'draw_offer', 'draw_accept', 'draw_decline', 'flag'));

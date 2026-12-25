-- Non-production reversal: flag command rows cannot satisfy the narrower check.
delete from game_lifecycle_commands where action = 'flag';
alter table game_lifecycle_commands drop constraint game_lifecycle_commands_action_check;
alter table game_lifecycle_commands
  add constraint game_lifecycle_commands_action_check
  check (action in ('resign', 'draw_offer', 'draw_accept', 'draw_decline'));

alter table accounts
  add constraint accounts_provider_account_unique unique (provider_id, account_id);

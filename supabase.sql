-- Run this once in Supabase: SQL Editor > New query > paste > Run.
-- It creates the one table the shop uses to save vendors, products, orders and riders.

create table if not exists public.kv (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- Lock the table. With no policies, only the server's secret key can read or write it.
-- The data includes vendor bank details, so never give the anon/public key to the server.
alter table public.kv enable row level security;

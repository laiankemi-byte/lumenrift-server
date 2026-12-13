-- Supabase / Postgres 建表
create table if not exists users (
  id bigserial primary key,
  username text unique not null,
  pass_hash text not null,
  salt text not null,
  created_at timestamptz default now(),
  last_login timestamptz
);

create table if not exists sessions (
  token_hash text primary key,
  user_id bigint references users(id) on delete cascade,
  created_at timestamptz default now(),
  expires_at timestamptz not null,
  ip text
);

create table if not exists battles (
  id bigserial primary key,
  run_id uuid,
  a bigint,
  b bigint,
  result jsonb not null,
  created_at timestamptz default now()
);

create index if not exists battles_created_idx on battles(created_at desc);

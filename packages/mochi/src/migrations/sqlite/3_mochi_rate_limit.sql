-- IF NOT EXISTS: a database used with a pre-release build may already hold these tables.
CREATE TABLE IF NOT EXISTS mochi_rate_limit_hits (
  key      text    PRIMARY KEY,
  count    integer NOT NULL,
  reset_at integer NOT NULL
);

CREATE TABLE IF NOT EXISTS mochi_rate_limit_bans (
  key        text    PRIMARY KEY,
  expires_at integer NOT NULL
);

CREATE TABLE IF NOT EXISTS mochi_rate_limit_violations (
  key      text    PRIMARY KEY,
  count    integer NOT NULL,
  reset_at integer NOT NULL
);

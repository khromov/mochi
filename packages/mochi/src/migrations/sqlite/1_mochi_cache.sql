-- IF NOT EXISTS: a database used with a pre-release build may already hold this table.
CREATE TABLE IF NOT EXISTS mochi_cache (
  namespace  text    NOT NULL,
  key_hash   text    NOT NULL,
  key_json   text    NOT NULL,
  value      text    NOT NULL,
  written_at integer NOT NULL,
  PRIMARY KEY (namespace, key_hash)
);

CREATE INDEX IF NOT EXISTS mochi_cache_written_at_idx
  ON mochi_cache (namespace, written_at);

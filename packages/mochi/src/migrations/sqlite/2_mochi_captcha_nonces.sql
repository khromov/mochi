CREATE TABLE mochi_captcha_nonces (
  nonce      text    PRIMARY KEY,
  expires_at integer NOT NULL
);

-- Every consume prunes on expires_at, which the primary key does not index.
CREATE INDEX mochi_captcha_nonces_expires_at_idx
  ON mochi_captcha_nonces (expires_at);

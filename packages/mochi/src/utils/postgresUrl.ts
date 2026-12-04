export interface PostgresConnectionOptions {
  url: string;
  database?: string;
}

export interface PostgresTarget {
  /** Spread into `new SQL({ adapter: 'postgres', … })`. */
  options: PostgresConnectionOptions;
  /** Canonical identity: URLs with the same key reach the same database with the same credentials and parameters. */
  key: string;
  /** The host the URL names, lower-cased; empty when it names none, as a socket URL does. */
  host: string;
}

// libpq's socket form (`postgres://user@/db?host=/dir`) has no host, which `URL` rejects once credentials are present.
const EMPTY_HOST_AFTER_CREDENTIALS = /^(postgres(?:ql)?:\/\/[^/?#]*@)(?=[/?#]|$)/i;

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function parse(url: string): { parsed: URL; hostname: string } | undefined {
  try {
    const parsed = new URL(url);
    return { parsed, hostname: parsed.hostname };
  } catch {
    try {
      return { parsed: new URL(url.replace(EMPTY_HOST_AFTER_CREDENTIALS, '$1placeholder')), hostname: '' };
    } catch {
      return undefined;
    }
  }
}

/**
 * Bun.SQL lets `$PGDATABASE` override the database named in a connection URL, so that one field is also passed as an
 * explicit option. Host, port and credentials are left to Bun, which already prefers the URL for them and alone knows
 * its socket forms (`?host=/dir`, a percent-encoded path as the host) — an explicit `hostname` would override those.
 */
export function parsePostgresUrl(rawUrl: string): PostgresTarget {
  const url = rawUrl.trim();
  const result = parse(url);
  if (!result) {
    return { options: { url }, key: `postgres:${url}`, host: '' };
  }
  const { parsed, hostname } = result;
  const options: PostgresConnectionOptions = { url };
  const database = decode(parsed.pathname.replace(/^\//, ''));
  if (database) {
    options.database = database;
  }
  const params = [...parsed.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const auth = `${encodeURIComponent(decode(parsed.username))}:${encodeURIComponent(decode(parsed.password))}`;
  // The port is kept as written: a URL without one takes `$PGPORT`, so it is not the same target as an explicit 5432.
  const key = `postgres://${auth}@${hostname.toLowerCase()}:${parsed.port}/${encodeURIComponent(database)}${query ? `?${query}` : ''}`;
  return { options, key, host: hostname.toLowerCase() };
}

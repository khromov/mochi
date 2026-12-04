import { describe, expect, test } from 'bun:test';
import { parsePostgresUrl } from './postgresUrl';

describe('parsePostgresUrl', () => {
  test('names the database explicitly, decoded, and leaves host, port and credentials to the URL', () => {
    expect(parsePostgresUrl('  postgres://app%40corp:p%3Aw@db.internal:6543/my%2Ddb?sslmode=require\n').options).toEqual({
      url: 'postgres://app%40corp:p%3Aw@db.internal:6543/my%2Ddb?sslmode=require',
      database: 'my-db',
    });
  });

  test('leaves out a database the URL does not name, so the environment still fills that gap', () => {
    expect(parsePostgresUrl('postgres://localhost').options).toEqual({ url: 'postgres://localhost' });
    expect(parsePostgresUrl('postgres://user@localhost/').options).toEqual({ url: 'postgres://user@localhost/' });
    expect(parsePostgresUrl('postgres://[bad').options).toEqual({ url: 'postgres://[bad' });
  });

  test('never passes a hostname, which would override the socket path of a libpq socket URL', () => {
    for (const url of [
      'postgres://user:pw@localhost/db?host=/cloudsql/proj:region:inst',
      'postgres://user:pw@%2Fvar%2Frun%2Fpostgresql/db',
      'postgres://user:pw@/db?host=/var/run/postgresql',
      'postgres:///db?host=/var/run/postgresql',
    ]) {
      expect(parsePostgresUrl(url).options).toEqual({ url, database: 'db' });
    }
  });

  test('gives equivalent URLs one key and different targets different keys', () => {
    const key = parsePostgresUrl('postgres://u:p@Host/db?b=2&a=1').key;
    expect(parsePostgresUrl('postgresql://u:p@host/db?a=1&b=2').key).toBe(key);
    expect(parsePostgresUrl(' postgres://u:p@host/db?a=1&b=2 ').key).toBe(key);
    expect(parsePostgresUrl('postgres://%75:p@host/db?a=1&b=2').key).toBe(key);
    for (const other of [
      'postgres://u:p@host/other?a=1&b=2',
      'postgres://u:p@host:6432/db?a=1&b=2',
      'postgres://u2:p@host/db?a=1&b=2',
      'postgres://u:p2@host/db?a=1&b=2',
      'postgres://u:p@host/db?a=1',
      'postgres://u:p@host/db?a=1&b=2&host=/var/run/postgresql',
      'postgres://u:p@/db?a=1&b=2',
    ]) {
      expect(parsePostgresUrl(other).key).not.toBe(key);
    }
  });

  test('keeps a URL without a port apart from one naming 5432, because PGPORT applies to the first only', () => {
    expect(parsePostgresUrl('postgres://u:p@host/db').key).not.toBe(parsePostgresUrl('postgres://u:p@host:5432/db').key);
  });
});

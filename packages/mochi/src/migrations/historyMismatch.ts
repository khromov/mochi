export interface AppliedHistoryRow {
  id: number;
  name: string;
  hash: string;
}

export interface KnownMigration {
  id: number;
  hash: string;
  filename: string;
}

export type HistoryMismatch = { kind: 'ahead'; latest: AppliedHistoryRow; known: number } | { kind: 'changed'; row: AppliedHistoryRow; file: { id: number; filename: string } };

export function historyMismatch(applied: AppliedHistoryRow[], files: KnownMigration[]): HistoryMismatch | null {
  for (let i = 0; i < Math.min(applied.length, files.length); i++) {
    const row = applied[i]!;
    const file = files[i]!;
    if (file.id !== row.id || file.hash !== row.hash) {
      return { kind: 'changed', row, file };
    }
  }
  return applied.length > files.length ? { kind: 'ahead', latest: applied[applied.length - 1]!, known: files[files.length - 1]!.id } : null;
}

let mochiVersion: Promise<string | null> | undefined;
function readMochiVersion(): Promise<string | null> {
  return (mochiVersion ??= Bun.file(new URL('../../package.json', import.meta.url))
    .json()
    .then((pkg) => (pkg as { version?: string }).version ?? null)
    .catch(() => null));
}

export async function describeMismatch(mismatch: HistoryMismatch, label: string): Promise<string> {
  const version = await readMochiVersion();
  const booting = version ? `mochi-framework ${version}` : 'this mochi-framework version';
  if (mismatch.kind === 'ahead') {
    return `Database ${label}migration is at version ${mismatch.latest.id} ("${mismatch.latest.name}") but you are booting an older version (${booting}, which knows ${label}migrations up to ${mismatch.known}).`;
  }
  return `Database ${label}migration ${mismatch.row.id} ("${mismatch.row.name}") does not match the "${mismatch.file.filename}" that ${booting} ships, so the database was probably migrated by a different version.`;
}

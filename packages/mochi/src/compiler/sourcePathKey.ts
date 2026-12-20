/**
 * Map key for a source path. Windows paths are case-insensitive, and a metafile key resolved against a cwd typed as
 * `c:\…` must still find the `C:\…` that Bun and `import.meta` report for the same file.
 */
export function sourcePathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? p.toLowerCase() : p;
}

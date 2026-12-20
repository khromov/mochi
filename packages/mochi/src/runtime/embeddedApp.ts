/**
 * The files a compiled binary embeds for `appPath()`: project-relative path → embedded path, an ETag per embedded path
 * (its content hash, taken at build time), and the `publicDir` and `htmlShell` file the build embedded, by project path. `mochi-framework build --compile` swaps this module's source for the generated table, which reaches
 * every entry point of the binary — a `Worker` included — as a plain import; outside a binary it stays `null`.
 */
export const EMBEDDED_APP: { files: Readonly<Record<string, string>>; etags: Readonly<Record<string, string>>; publicDir: string | null; shell: string | null } | null = null;

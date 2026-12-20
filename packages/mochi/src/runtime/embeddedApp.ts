/**
 * The app files a compiled binary embeds, by project-relative path, with their ETags, public URLs and `htmlShell`.
 * `build --compile` swaps in the generated table, so every entry point of the binary sees it; elsewhere it stays `null`.
 */
export const EMBEDDED_APP: {
  files: Readonly<Record<string, string>>;
  etags: Readonly<Record<string, string>>;
  publicDir: string | null;
  public: Readonly<Record<string, string>> | null;
  shell: string | null;
} | null = null;

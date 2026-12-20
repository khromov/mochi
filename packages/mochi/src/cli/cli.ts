#!/usr/bin/env bun
import { parseArgs } from 'node:util';
import path from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { build } from './build';
import { compile, expandAssets } from './compile';
import { assertExcludedFeaturesUnused, parseCompileFeatures, validateBuildFlags, type MochiCompileFeature } from './compileFeatures';
import { closeAllQueueResources } from '../queue';
import { extractServeOptions } from './extractServeOptions';
import { resolveJsMinifier } from '../compiler/jsMinifier';
import { updateSkill, SKILL_TARGETS, SKILL_DESTS, DEFAULT_SKILL_TARGET, type SkillTarget } from './updateSkill';
import { generateKey } from './generateKey';
import { runMigrateCommand } from './migrate';
import { relForDisplay } from '../utils';
import { markBuilding } from '../utils/buildFlag';
import { setDevelopment } from '../utils/env';

const TARGET_ALIASES: Record<string, SkillTarget> = { agy: 'antigravity' };

// Inverse of TARGET_ALIASES: maps a canonical target to the aliases pointing at it,
// so help/error text stays in sync with the alias map instead of hardcoding names.
const ALIASES_BY_TARGET: Partial<Record<SkillTarget, string[]>> = {};
for (const [alias, target] of Object.entries(TARGET_ALIASES)) {
  (ALIASES_BY_TARGET[target] ??= []).push(alias);
}

const ALL_ALIASES = Object.keys(TARGET_ALIASES);

const HELP = `Usage: mochi-framework <command> [options]

Commands:
  build                  Produce a production bundle in the output directory.
  update-skill [agent]   Fetch the latest SKILL.md and write it into the current
                         project for the given agent. Default: ${DEFAULT_SKILL_TARGET}.
                         Shows a diff and asks before overwriting. Use --force to
                         accept the displayed update non-interactively.
                         Agents:
${SKILL_TARGETS.map((t) => {
  const aliasNote = ALIASES_BY_TARGET[t]?.length ? ` (alias: ${ALIASES_BY_TARGET[t]!.join(', ')})` : '';
  return `                           ${t.padEnd(12)} -> ${SKILL_DESTS[t]}${aliasNote}`;
}).join('\n')}
  generate-key           Generate a MOCHI_KEY (base64url-encoded 32-byte secret)
                         and write it to .env in the current directory. Prompts
                         before overwriting an existing key.
                         Options:
                           -f, --force  Overwrite an existing MOCHI_KEY without prompting.
  migrate                Apply pending SQL migrations from migrations/<sqlite|postgres>/,
                         against the \`storage\` read from the entry's \`Mochi.serve()\` or
                         \`Mochi.worker()\` call.
                         Options:
                           --entry <path>  Entry calling Mochi.serve({ storage }) or
                                           Mochi.worker({ storage }). Default: ./src/index.ts
                           --validate      Only check file naming/ordering in both
                                           migration folders — no entry import, no database.

Options for "build":
  --entry <path>           Runtime entry whose \`Mochi.serve()\` call supplies
                           \`routes\`, \`markdown\`, and \`optimize\`.
                           Default: ./src/index.ts
  --out-dir <path>         Build output directory. Default: ./.mochi
  --public-dir <path>      Static assets directory. Default: ./public
  --asset-prefix <path>    URL prefix for framework client assets. Default: /_mochi
  --minifier <bun|oxc>     Which minifier prints the client JS. Wins over
                           MOCHI_MINIFIER, which wins over the entry's
                           \`minifier\`. \`oxc\` (experimental) needs the
                           optional \`oxc-minify\` package. Default: bun
  --dev                    Build with development: true.
  --compile                After the build, compile the app into one executable
                           that embeds the build, public/ and the entry's
                           \`build.compile.assets\`, and boots from an empty
                           directory. \`<binary> healthcheck [path|url]\` probes
                           a running server (default /health on $PORT).
  --outfile <path>         Executable path. Default: <out-dir>/server (server.exe for Windows targets)
  --target <target>        Cross-compile, e.g. bun-linux-arm64. Default: this machine.
  --aot                    Compile to machine code ahead of time (experimental).
  --no-bytecode            Embed JavaScript instead of bytecode (ignored with --aot).
  --no-trim                Keep the Bun APIs the app never calls.
  --no-sourcemap           Leave out the embedded source map.
  --asset <path>           Embed a project file or directory for appPath(); repeatable.
                           Adds to the entry's \`build.compile.assets\`.
  --exclude <features>     Leave features out of the binary, comma-separated:
                           queues (also covers cron), email. Adds to the
                           entry's \`build.compile.exclude\`.

The build reads its config straight from the entry's \`Mochi.serve()\` call, so
the prebuilt manifest stays single-sourced with the runtime.

Global:
  -h, --help           Show this help.
  -v, --version        Show version.
`;

function resolveTarget(name: string): SkillTarget | null {
  if ((SKILL_TARGETS as string[]).includes(name)) {
    return name as SkillTarget;
  }
  return TARGET_ALIASES[name] ?? null;
}

async function runUpdateSkill(args: string[], force: boolean) {
  const requested = args[0] ?? DEFAULT_SKILL_TARGET;
  const target = resolveTarget(requested);
  if (!target) {
    const aliasNote = ALL_ALIASES.length ? ` (aliases: ${ALL_ALIASES.join(', ')})` : '';
    process.stderr.write(`[mochi] Unknown agent: ${requested}\n\nValid agents: ${SKILL_TARGETS.join(', ')}${aliasNote}\n`);
    process.exit(1);
  }

  try {
    const result = await updateSkill({
      target,
      confirmUpdate: ({ diff, url }) => {
        process.stdout.write(`\n[mochi] Skill update fetched from ${url}:\n\n${diff}\n`);
        if (force) {
          return true;
        }
        // confirm() reads false at EOF, so without a terminal an unattended run would silently look like a decline.
        if (!process.stdin.isTTY) {
          throw new Error('Refusing to apply a SKILL.md update without a terminal to confirm at. Re-run with --force to accept the update shown above.');
        }
        return confirm('[mochi] Apply this update?');
      },
    });
    const { path: dest, created, action } = result;
    const rel = relForDisplay(dest) || dest;
    if (action === 'aborted') {
      process.stdout.write(`[mochi] Aborted. ${rel} left unchanged.\n`);
      return;
    }
    if (action === 'unchanged') {
      process.stdout.write(`[mochi] ${rel} is already up to date.\n`);
      return;
    }
    process.stdout.write(`[mochi] ${created ? 'Created' : 'Updated'} ${rel}\n`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[mochi] ${msg}\n`);
    process.exit(1);
  }
}

async function runGenerateKey(force: boolean) {
  try {
    const { path: dest, action } = await generateKey({
      force,
      confirmOverwrite: () => confirm('[mochi] MOCHI_KEY already exists in .env. Overwrite?'),
    });
    const rel = relForDisplay(dest) || dest;
    if (action === 'aborted') {
      process.stdout.write(`[mochi] Aborted. Existing MOCHI_KEY in ${rel} left unchanged.\n`);
      return;
    }
    const verb = action === 'created' ? 'Created' : action === 'appended' ? 'Added MOCHI_KEY to' : 'Replaced MOCHI_KEY in';
    process.stdout.write(`[mochi] ${verb} ${rel}\n`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[mochi] ${msg}\n`);
    process.exit(1);
  }
}

// Windows keeps the cwd as typed (a lowercase `c:\`, a `subst` drive) while Bun resolves modules to the real path, which
// splits one file into two module identities: a missed metafile lookup, or a second bundled copy of Svelte.
function canonicalizeCwd(): void {
  if (process.platform !== 'win32') {
    return;
  }
  try {
    const canonical = realpathSync.native(process.cwd());
    if (canonical !== process.cwd()) {
      process.chdir(canonical);
    }
  } catch {
    // An unresolvable cwd leaves the build running from the path as typed.
  }
}

async function main() {
  canonicalizeCwd();
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      entry: { type: 'string' },
      'out-dir': { type: 'string' },
      'public-dir': { type: 'string' },
      'asset-prefix': { type: 'string' },
      minifier: { type: 'string' },
      dev: { type: 'boolean' },
      force: { type: 'boolean', short: 'f' },
      validate: { type: 'boolean' },
      compile: { type: 'boolean' },
      outfile: { type: 'string' },
      target: { type: 'string' },
      aot: { type: 'boolean' },
      bytecode: { type: 'boolean' },
      trim: { type: 'boolean' },
      sourcemap: { type: 'boolean' },
      asset: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
    },
    allowNegative: true,
  });

  if (values.help) {
    process.stdout.write(HELP);
    return;
  }

  if (values.version) {
    const pkgPath = path.join(import.meta.dir, '..', '..', 'package.json');
    const pkg = (await Bun.file(pkgPath).json()) as { version: string };
    process.stdout.write(`${pkg.version}\n`);
    return;
  }

  const cmd = positionals[0];
  if (!cmd) {
    process.stderr.write(HELP);
    process.exit(1);
  }

  if (cmd === 'update-skill') {
    await runUpdateSkill(positionals.slice(1), Boolean(values.force));
    return;
  }

  if (cmd === 'generate-key') {
    await runGenerateKey(Boolean(values.force));
    return;
  }

  if (cmd === 'migrate') {
    if (positionals.length > 1) {
      process.stderr.write(`[mochi] Unexpected argument "${positionals[1]}". Pass the entry via --entry <path>.\n`);
      process.exit(1);
    }
    try {
      await runMigrateCommand({ entry: values.entry, validate: Boolean(values.validate) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[mochi] ${msg}\n`);
      process.exit(1);
    }
    // Reading the entry imports it for real; a queue runtime it started would keep the event loop alive. Drain and exit.
    await closeAllQueueResources();
    process.exit(0);
  }

  if (cmd !== 'build') {
    process.stderr.write(`[mochi] Unknown command: ${cmd}\n\n${HELP}`);
    process.exit(1);
  }

  // Flipped before anything imports the app entry: this whole process is a build, so server-setup code must skip
  // real-boot side effects for its entire lifetime, not just while the entry is being read.
  markBuilding();
  // extractServeOptions hands the entry graph a by-value snapshot, so a later setDevelopment() would be invisible.
  setDevelopment(values.dev === true);

  const resolveMinifierOrExit = (configured?: unknown) => {
    try {
      return resolveJsMinifier({ flag: values.minifier, configured });
    } catch (err) {
      process.stderr.write(`[mochi] ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  };
  const exitWithError = async (err: unknown): Promise<never> => {
    process.stderr.write(`[mochi] ${err instanceof Error ? err.message : String(err)}\n`);
    await closeAllQueueResources();
    process.exit(1);
  };
  // Run once before the entry is read so a typo in the flag or env var fails fast.
  resolveMinifierOrExit();
  let flagExclude: MochiCompileFeature[] = [];
  try {
    flagExclude = validateBuildFlags(values);
  } catch (err) {
    await exitWithError(err);
  }

  const entryPath = path.resolve(process.cwd(), values.entry ?? './src/index.ts');
  let serveOptions: Awaited<ReturnType<typeof extractServeOptions>> = null;
  if (existsSync(entryPath)) {
    try {
      serveOptions = await extractServeOptions(entryPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[mochi] Could not read ${entryPath}: ${msg}\n`);
    }
  }

  const routes = serveOptions?.routes;
  if (!routes || typeof routes !== 'object') {
    process.stderr.write(`[mochi] No \`routes\` found. Ensure ${entryPath} calls Mochi.serve({ routes }).\n`);
    process.exit(1);
  }

  const compileConfig = serveOptions?.build?.compile;
  const assets = [...(compileConfig?.assets ?? []), ...(values.asset ?? [])];
  let exclude: MochiCompileFeature[] = [];
  if (values.compile) {
    try {
      exclude = parseCompileFeatures([...(compileConfig?.exclude ?? []), ...flagExclude], 'build.compile.exclude');
      assertExcludedFeaturesUnused(exclude, serveOptions);
      await expandAssets(compileConfig?.assets ?? [], process.cwd());
      await expandAssets(values.asset ?? [], process.cwd(), '--asset');
    } catch (err) {
      await exitWithError(err);
    }
  }

  await build({
    routes,
    markdown: serveOptions?.markdown,
    svelteCompiler: serveOptions?.svelteCompiler,
    svelteConfigPath: serveOptions?.svelteConfigPath,
    optimize: serveOptions && 'optimize' in serveOptions ? serveOptions.optimize : undefined,
    minifier: resolveMinifierOrExit(serveOptions?.minifier),
    barrelWarnings: serveOptions?.barrelWarnings,
    fonts: serveOptions?.fonts,
    errorPage: serveOptions?.errorPage,
    resources: serveOptions?.build?.resources,
    protection: serveOptions?.protection,
    development: values.dev,
    outDir: values['out-dir'],
    // Fall back to the entry's own `publicDir` so the build validates the same
    // directory the server will scan — an explicit flag still overrides it.
    publicDir: values['public-dir'] ?? serveOptions?.publicDir,
    assetPrefix: values['asset-prefix'],
  });

  if (values.compile) {
    try {
      await compile({
        entry: entryPath,
        outDir: values['out-dir'] ?? './.mochi',
        outfile: values.outfile,
        target: values.target,
        aot: values.aot,
        bytecode: values.bytecode,
        trim: values.trim,
        sourcemap: values.sourcemap,
        publicDir: compileConfig?.embedPublic === false ? null : (values['public-dir'] ?? serveOptions?.publicDir ?? './public'),
        htmlShell: serveOptions?.htmlShell,
        assets,
        entrypoints: compileConfig?.entrypoints,
        exclude,
        port: typeof serveOptions?.port === 'number' ? serveOptions.port : undefined,
      });
    } catch (err) {
      await exitWithError(err);
    }
  }

  // Extracting serve options imports the user's entry for real; if anything started the queue runtime, its
  // maintenance timers keep the event loop alive and hang this one-shot build. Drain and exit.
  await closeAllQueueResources();
  process.exit(0);
}

main().catch((err: unknown) => {
  if (err instanceof AggregateError) {
    // Bun.build()'s default-thrown AggregateError has stack=undefined and
    // message="Bundle failed", which the framework normally reroutes via
    // throw:false. This branch catches anything that still escapes (e.g. a
    // dependency that calls Bun.build directly) and prints the inner errors.
    process.stderr.write(`[mochi] ${err.message}\n`);
    for (const inner of err.errors) {
      const innerMsg = inner instanceof Error ? (inner.stack ?? inner.message) : String(inner);
      process.stderr.write(`  - ${innerMsg}\n`);
    }
  } else {
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`${msg}\n`);
  }
  process.exit(1);
});

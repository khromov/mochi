# mochi-fuzz

Property-based browser tests for the Mochi sites, run with [Bombadil](https://antithesishq.github.io/bombadil/). Bombadil drives headless Chromium through random actions and checks the properties in `specs/` after every step.

```sh
bun run fuzz                      # every target, 30 s each
bun run fuzz todo captcha         # only these
bun run fuzz site --time 5m --parallelism 4
bun run fuzz --list
```

The runner builds and boots each app itself, so stop any dev server on ports 3333 and 3334 first. It needs Chrome or Chromium on the `PATH` (or `CHROME` pointing at one), and runs on Linux and Apple-silicon macOS only.

Results land in `out/`: `REPORT.md`, one trace per run, and the server logs. Exit code `2` means a property was violated, `1` that Bombadil or an app failed.

## Targets

| Target       | App                | Checks                                                                            |
| ------------ | ------------------ | --------------------------------------------------------------------------------- |
| `todo`       | demos              | Counts, filters and `localStorage` agree; tasks survive a reload.                 |
| `site`       | site               | Whole-site crawl: no unexpected errors, islands settle, theme and shared state.   |
| `islands`    | site               | The `mochi:hydrate*` / `mochi:defer*` demos: every island hydrates or loads.      |
| `captcha`    | site               | The slider stays on its track through drags, key presses and resizes; it settles. |
| `protection` | site               | The interstitial always leaves its working phases: cleared, or stopped.           |
| `enhance`    | site               | A pending `enhance` form always clears and says what happened.                    |
| `debug-bar`  | site (development) | No panel faults; panel and collapse state stay consistent.                        |

## When a run fails

1. Read `out/REPORT.md`. Each finding names the property, the page, a sample of the extracted state, and the trace.
2. Replay the trace: `bunx bombadil browser inspect out/<target>/run-N.bin`.
3. Reproduce it by hand or with a small script. `--reproduce` often diverges, and there is no seed.
4. Fix the bug and add a deterministic test next to the code. The fuzzer finds bugs; it does not pin them.

If the page fails on purpose, add it to `specs/lib/site.ts` with the reason.

## Writing a spec

- Build properties from `specs/lib/`: `siteDefaults()` for the default checks, `exploreWithin()` to keep clicks on the pages under test, `lib/islands.ts` for island state.
- Extractors run in the page and may use the DOM. Properties and action generators run in Bombadil's own runtime, which has no `URL`, `fetch` or Node APIs.
- Break every new property once and confirm the run reports it. A property whose precondition never occurs passes forever.
- Add the spec to `src/targets.ts`.

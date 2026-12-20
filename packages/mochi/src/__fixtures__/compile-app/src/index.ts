import { Database } from 'bun:sqlite';
import { readdirSync } from 'node:fs';
import { Mochi, appPath } from 'mochi-framework';

const server = await Mochi.serve({
  port: Number(process.env.PORT ?? 0),
  htmlShell: './src/shell.html',
  trailingSlash: 'always',
  logger: { enabled: false },
  storage: { type: 'sqlite', path: '.db/app.sqlite' },
  build: { compile: { assets: ['src/content'], entrypoints: ['src/worker.ts'] } },
  routes: {
    '/': Mochi.page('./src/Home.svelte', {
      serverProps: async () => ({
        note: (await Bun.file(appPath('src/content/note.txt')).text()).trim(),
        posts: readdirSync(appPath('src/content/posts')).sort(),
      }),
    }),
    '/health': Mochi.api(() => Response.json({ ok: true })),
    '/migrated': Mochi.api(() => Response.json(new Database('.db/app.sqlite', { readonly: true }).query('SELECT name FROM notes').all())),
    '/worker-note': Mochi.api(
      () =>
        new Promise<Response>((resolve) => {
          const worker = new Worker('./src/worker.ts');
          worker.onmessage = (event: MessageEvent<string>) => {
            worker.terminate();
            resolve(Response.json({ note: event.data }));
          };
        }),
    ),
  },
});

console.log(`listening on ${server.port}`);

import { Database } from 'bun:sqlite';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { Mochi, appPath } from 'mochi-framework';

let lastHtml = '';
const server = await Mochi.serve({
  port: Number(process.env.PORT ?? 0),
  // Anchored on import.meta.dir, which points somewhere else inside a binary.
  htmlShell: path.join(import.meta.dir, 'shell.html'),
  publicDir: path.join(import.meta.dir, '..', 'public'),
  trailingSlash: 'always',
  logger: { enabled: false },
  email: {
    from: 'a@example.com',
    transport: {
      type: 'custom',
      send: async (m) => {
        lastHtml = String(m.html);
        return {};
      },
    },
  },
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
    '/mail': Mochi.api(async () => {
      await Mochi.email({ to: 'b@example.com', subject: 's', component: './src/emails/Hello.svelte' });
      return Response.json({ html: lastHtml });
    }),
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

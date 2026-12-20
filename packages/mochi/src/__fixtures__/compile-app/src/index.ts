import { Database } from 'bun:sqlite';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { Mochi, MochiCache, MochiHttpError, SqlStorage, appPath, fail, redirect, success } from 'mochi-framework';
import noteText from './content/note.txt' with { type: 'text' };

let lastHtml = '';
const homeProps = async () => ({
  note: (await Bun.file(appPath('src/content/note.txt')).text()).trim(),
  posts: readdirSync(appPath('src/content/posts')).sort(),
});
const frameworkTables = (file: string) => {
  const db = new Database(file, { readonly: true });
  try {
    return {
      internal: db.query('SELECT name FROM mochi_migrations_internal ORDER BY id').all(),
      tables: db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mochi%' ORDER BY name").all(),
    };
  } finally {
    db.close();
  }
};
const appCache = new MochiCache({ storage: new SqlStorage({ namespace: 'fixture' }) });
// Another database gets the framework's tables on first use rather than at boot.
const otherCache = new MochiCache({ storage: new SqlStorage({ storage: { type: 'sqlite', path: '.db/other.sqlite' }, namespace: 'fixture' }) });
const workerNote = (worker: Worker) =>
  new Promise<Response>((resolve) => {
    worker.onmessage = (event: MessageEvent<string>) => {
      worker.terminate();
      resolve(Response.json({ note: event.data }));
    };
  });
const server = await Mochi.serve({
  port: Number(process.env.PORT ?? 0),
  // Loopback only, so Windows Firewall doesn't prompt for every freshly compiled binary.
  hostname: '127.0.0.1',
  // Anchored on import.meta.dir, which points somewhere else inside a binary.
  htmlShell: path.join(import.meta.dir, 'shell.html'),
  publicDir: path.join(import.meta.dir, '..', 'public'),
  trailingSlash: 'always',
  // Form actions trust the Host header, so a test can post from whatever port the server got.
  proxy: { hostHeader: 'host' },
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
  build: { compile: { assets: ['src/content', 'src/worker.ts', 'public/.env'], entrypoints: ['src/worker.ts'] } },
  routes: {
    '/': Mochi.page('./src/Home.svelte', { serverProps: homeProps }),
    '/meta/': Mochi.page(path.join(import.meta.dir, 'Home.svelte'), { serverProps: homeProps }),
    '/meta-mail': Mochi.api(async () => {
      await Mochi.email({ to: 'b@example.com', subject: 's', component: path.join(import.meta.dir, 'emails', 'Hello.svelte') });
      return Response.json({ html: lastHtml });
    }),
    '/meta-worker': Mochi.api(() => workerNote(new Worker(new URL('./worker.ts', import.meta.url).href))),
    '/note-text': Mochi.api(() => Response.json({ noteText })),
    '/note-file': Mochi.file(appPath('src/content/note.txt')),
    '/note-file-joined': Mochi.file(path.join(appPath('src/content'), 'note.txt')),
    '/app-path-joins': Mochi.api(() => Response.json({ same: path.join(appPath('src/content'), 'note.txt') === appPath('src/content/note.txt') })),
    '/env': Mochi.api(() => Response.json({ fromDotenv: process.env.FIXTURE_DOTENV ?? null })),
    '/health': Mochi.api(() => Response.json({ ok: true })),
    '/mail': Mochi.api(async () => {
      await Mochi.email({ to: 'b@example.com', subject: 's', component: './src/emails/Hello.svelte' });
      return Response.json({ html: lastHtml });
    }),
    '/migrated': Mochi.api(() => Response.json(new Database('.db/app.sqlite', { readonly: true }).query('SELECT name FROM notes').all())),
    '/framework-tables': Mochi.api(async () =>
      Response.json({
        cached: [await appCache.fetch('k', () => 'app'), await otherCache.fetch('k', () => 'other')],
        app: frameworkTables('.db/app.sqlite'),
        other: frameworkTables('.db/other.sqlite'),
      }),
    ),
    '/worker-note': Mochi.api(() => workerNote(new Worker('./src/worker.ts'))),
    '/form/': Mochi.page('./src/Form.svelte', {
      actions: {
        default: ({ formData }) => {
          const name = String(formData.get('name') ?? '');
          return name ? success({ greeting: `Hello ${name}` }) : fail(400, { error: 'name required' });
        },
        go: () => redirect(303, '/meta/'),
      },
    }),
    '/teapot': Mochi.api(() => {
      throw new MochiHttpError(418, 'short and stout');
    }),
    '/moved': Mochi.api(() => Response.redirect('/form/', 307)),
    '/ws': Mochi.ws({
      open(ws) {
        ws.send('hello');
      },
      message(ws, message) {
        ws.send(`echo:${String(message)}`);
      },
    }),
    '/sse': Mochi.sse((stream) => {
      stream.send('one');
      stream.send('two');
      stream.close();
    }),
  },
});

console.log(`listening on ${server.port}`);

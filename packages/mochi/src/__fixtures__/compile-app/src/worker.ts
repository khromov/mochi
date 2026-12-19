import { appPath } from 'mochi-framework';

const note = await Bun.file(appPath('src/content/note.txt')).text();
postMessage(note.trim());

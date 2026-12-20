import { readdirSync } from 'node:fs';
import { appPath } from 'mochi-framework';

export const postCount = (): number => readdirSync(appPath('src/content/posts')).length;

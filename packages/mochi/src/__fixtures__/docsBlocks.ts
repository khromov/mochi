import path from 'node:path';

const DOCS_DIR = path.join(import.meta.dir, '..', '..', '..', 'docs');

/** The code that readers copy, so an edit to a documented check is tested. */
export async function docsBlocks(page: string, marker: string): Promise<string[]> {
  const markdown = await Bun.file(path.join(DOCS_DIR, page)).text();
  const blocks = [...markdown.matchAll(/^ *```ts\r?\n([\s\S]*?)^ *```/gm)].map((match) => match[1]!).filter((block) => block.includes(marker));
  if (blocks.length === 0) {
    throw new Error(`${page} has no code block with "${marker}". Update this test together with the documented check.`);
  }
  return blocks;
}

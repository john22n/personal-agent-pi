import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';

export async function stageAssets(t: TestContext) {
  const dir = await mkdtemp('test-assets-');
  const cwd = process.cwd();
  t.after(async () => {
    process.chdir(cwd);
    await rm(dir, { recursive: true });
  });
  process.chdir(dir);
  await mkdir('public/assets', { recursive: true });
  await writeFile('public/index.html', '<script src="/assets/app.js"></script>');
  await writeFile('public/assets/app.js', '/* synthetic bundle */');
  await writeFile('public/assets/app.js.map', '{}');
}

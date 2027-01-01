import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadSkills } from '../src/runtime-skills.ts';

const names = ['managing-work', 'managing-memory', 'reviewing-status', 'managing-schedules'];
const body = '# Synthetic fixture\n\nThis is inert test content.\n';
function source(name: string) {
  return `---\nname: ${name}\ndescription: "Describes a synthetic workflow when testing."\nmetadata:\n  version: "1.0.0"\n---\n${body}`;
}

function fixture(t: TestContext) {
  const scratch = resolve('.amp/in/orb-backup');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'runtime-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of names) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'SKILL.md'), source(name));
  }
  return root;
}

test('loads a deterministic metadata-only catalog and resolves available instruction snapshots', (t) => {
  const root = fixture(t);
  const skills = loadSkills(root);
  assert.deepEqual(skills.list().map((skill) => skill.name), names.slice(0, 3));
  const metadata = {
    name: names[0],
    description: 'Describes a synthetic workflow when testing.',
    version: '1.0.0',
    digest: 'eda5bf9d142c88931bb054e908f81a38d23e81d229338e715082539c317d05fd',
  };
  assert.deepEqual(skills.list()[0], metadata);
  assert.deepEqual(skills.resolve(names[0]), { ...metadata, instructions: body });
  assert.throws(() => skills.resolve('managing-schedules'));
  for (const name of ['../managing-work', '/managing-work', 'MANAGING-WORK', 'unknown', 'toString']) {
    assert.throws(() => skills.resolve(name));
  }
  skills.list()[0].description = 'changed';
  skills.resolve(names[0]).instructions = 'changed';
  writeFileSync(join(root, names[0], 'SKILL.md'), 'changed');
  assert.deepEqual(skills.resolve(names[0]), { ...metadata, instructions: body });
});

test('rejects missing, unknown, duplicate, and non-instruction package contents', (t) => {
  const changes: Array<(root: string) => void> = [
    (root) => rmSync(join(root, names[0]), { recursive: true }),
    (root) => rmSync(join(root, names[0], 'SKILL.md')),
    (root) => mkdirSync(join(root, 'unknown')),
    (root) => writeFileSync(join(root, 'README.md'), 'extra'),
    (root) => writeFileSync(join(root, names[0], 'script.sh'), 'extra'),
    (root) => mkdirSync(join(root, names[0], 'resources')),
    (root) => writeFileSync(join(root, names[1], 'SKILL.md'), source(names[0])),
    (root) => writeFileSync(join(root, names[3], 'SKILL.md'), 'invalid disabled package'),
    (root) => {
      rmSync(join(root, names[0], 'SKILL.md'));
      mkdirSync(join(root, names[0], 'SKILL.md'));
    },
  ];
  for (const change of changes) {
    const root = fixture(t);
    change(root);
    assert.throws(() => loadSkills(root));
  }
});

test('rejects symlinks at the root, ancestors, package, and instruction file', (t) => {
  const root = fixture(t);
  assert.throws(() => loadSkills(`${root}/../${root.split('/').at(-1)}`));
  assert.throws(() => loadSkills(''));
  assert.throws(() => loadSkills(`${root}\0`));
  for (const target of [root, join(root, names[0]), join(root, names[0], 'SKILL.md')]) {
    const link = `${root}-link`;
    t.after(() => rmSync(link, { force: true }));
    symlinkSync(target, link);
    assert.throws(() => loadSkills(link));
    rmSync(link);
  }
  const alias = `${root}-alias`;
  t.after(() => rmSync(alias, { force: true }));
  symlinkSync(resolve(root, '..'), alias);
  assert.throws(() => loadSkills(join(alias, root.split('/').at(-1)!)));
  rmSync(alias);
  const outside = fixture(t);
  const file = join(root, names[0], 'SKILL.md');
  rmSync(file);
  symlinkSync(join(outside, names[0], 'SKILL.md'), file);
  assert.throws(() => loadSkills(root));
  rmSync(join(root, names[0]), { recursive: true });
  symlinkSync(join(outside, names[0]), join(root, names[0]));
  assert.throws(() => loadSkills(root));
});

test('accepts only the fixed frontmatter subset, valid UTF-8, and nonempty instructions', (t) => {
  const valid = source(names[0]);
  const invalid: Array<string | Buffer> = [
    valid.replace('---\n', '--- \n'),
    valid.replace('metadata:', 'allowed-tools: shell\nmetadata:'),
    valid.replace('metadata:', 'metadata: {}'),
    valid.replace('  version:', ' version:'),
    valid.replace('---\n#', '...\n#'),
    valid.replace('description: ', 'description: >\n  '),
    valid.replace('"Describes a synthetic workflow when testing."', 'unquoted'),
    valid.replace('"Describes a synthetic workflow when testing."', '""'),
    valid.replace('"Describes a synthetic workflow when testing."', '"   "'),
    valid.replace('"Describes a synthetic workflow when testing."', '"line\\nbreak"'),
    valid.replace('"Describes a synthetic workflow when testing."', '"<script>text</script>"'),
    valid.replace('"Describes a synthetic workflow when testing."', '"\\ud800"'),
    valid.replace('"Describes a synthetic workflow when testing."', JSON.stringify('x'.repeat(1025))),
    ...['1.0', '01.0.0', '1.0.0-beta', 'v1.0.0', '1.0.0+build', '', '1.0.-1'].map((version) => valid.replace('"1.0.0"', JSON.stringify(version))),
    valid.replace('"1.0.0"', '1.0'),
    valid.replace('metadata:', 'name: managing-work\nmetadata:'),
    valid.replace(body, ''),
    valid.replace(body, ' \n\t'),
    valid.replaceAll('\n', '\r\n'),
    '\ufeff' + valid,
    valid + '\0',
    Buffer.concat([Buffer.from(valid), Buffer.from([0xc3, 0x28])]),
  ];
  const root = fixture(t);
  for (const [index, content] of invalid.entries()) {
    writeFileSync(join(root, names[0], 'SKILL.md'), content);
    assert.throws(() => loadSkills(root), `invalid fixture ${index}`);
  }
});

test('bounds exact file bytes at 64 KiB and hashes every original byte', (t) => {
  const root = fixture(t);
  const file = join(root, names[0], 'SKILL.md');
  const prefix = source(names[0]);
  const boundary = prefix + 'x'.repeat(65536 - Buffer.byteLength(prefix));
  writeFileSync(file, boundary);
  assert.equal(loadSkills(root).resolve(names[0]).digest, createHash('sha256').update(boundary).digest('hex'));
  writeFileSync(file, boundary + 'x');
  assert.throws(() => loadSkills(root));
  writeFileSync(file, prefix + 'é'.repeat(32768));
  assert.throws(() => loadSkills(root));
  writeFileSync(file, prefix.replace('"1.0.0"', '"0.10.123"') + 'Unicode: café.\n');
  assert.equal(loadSkills(root).resolve(names[0]).version, '0.10.123');
  assert.equal(loadSkills(root).resolve(names[0]).instructions, body + 'Unicode: café.\n');
});

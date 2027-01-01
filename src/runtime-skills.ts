import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, parse, resolve, sep } from 'node:path';

const names = ['managing-work', 'managing-memory', 'reviewing-status', 'managing-schedules'];
const maxPackageBytes = 64 * 1024;

export type SkillPin = { name: string; version: string; digest: string };
type SkillMetadata = SkillPin & { description: string };
type Skill = SkillMetadata & { instructions: string };

const versionPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

/** Validate stored metadata independently of which packages are installed today. */
export function isSkillPin(value: unknown): value is SkillPin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { name, version, digest } = value as Partial<SkillPin>;
  return typeof name === 'string' && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) &&
    typeof version === 'string' && versionPattern.test(version) &&
    typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest);
}

/** Loads a trusted application-configured package root; never a request-supplied path. */
export function loadSkills(root: string) {
  if (!root || root.includes('\0') || root.split(/[\\/]/).includes('..')) {
    throw new Error('Invalid runtime skill root');
  }
  root = resolve(root);
  let ancestor = parse(root).root;
  for (const part of root.slice(ancestor.length).split(sep)) {
    ancestor = join(ancestor, part);
    if (!lstatSync(ancestor).isDirectory()) throw new Error('Runtime skill root must contain no symlinks');
  }
  const entries = readdirSync(root);
  if (entries.length !== names.length || entries.some((name) => !names.includes(name))) {
    throw new Error('Expected exactly the four required runtime skill packages');
  }
  const skills = new Map<string, Skill>();
  for (const name of names) {
    const directory = join(root, name);
    if (!lstatSync(directory).isDirectory()) throw new Error('Runtime skill package must be a directory');
    const files = readdirSync(directory);
    if (files.length !== 1 || files[0] !== 'SKILL.md') throw new Error('Runtime skill package must contain only SKILL.md');
    const file = join(directory, 'SKILL.md');
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new Error('Runtime skill instructions must be a regular file');
    if (stat.size > maxPackageBytes) throw new Error('Runtime skill exceeds 64 KiB');
    const bytes = readFileSync(file);
    if (bytes.length > maxPackageBytes) throw new Error('Runtime skill exceeds 64 KiB');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(text)) throw new Error('Invalid runtime skill text');
    const lines = text.split('\n');
    const version = /^  version: "([0-9.]+)"$/.exec(lines[4] ?? '')?.[1];
    if (lines[0] !== '---' || lines[1] !== `name: ${name}` ||
        !lines[2]?.startsWith('description: "') || lines[3] !== 'metadata:' ||
        !version || !versionPattern.test(version) || lines[5] !== '---') {
      throw new Error('Invalid runtime skill metadata');
    }
    const description: unknown = JSON.parse(lines[2].slice('description: '.length));
    if (typeof description !== 'string' || !description.trim() || description.length > 1024 ||
        !description.isWellFormed() || /[<>\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(description)) {
      throw new Error('Runtime skill description must be plain single-line text of 1–1024 characters');
    }
    const instructions = lines.slice(6).join('\n');
    if (!instructions.trim()) throw new Error('Runtime skill instructions must not be empty');
    const skill = {
      name,
      description,
      version,
      digest: createHash('sha256').update(bytes).digest('hex'),
      instructions,
    };
    if (name !== 'managing-schedules') skills.set(name, skill);
  }
  return {
    list(): SkillMetadata[] {
      return [...skills.values()].map(({ instructions, ...metadata }) => metadata);
    },
    resolve(name: string): Skill {
      const skill = skills.get(name);
      if (!skill) throw new Error('Unknown or unavailable runtime skill');
      return { ...skill };
    },
  };
}

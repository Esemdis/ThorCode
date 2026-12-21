import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The production image (THO-1117). None of this builds an image: CI builds it
// only on main after the merge, where a broken Dockerfile leaves production on
// the old image. These read the files so the commonest slips fail in a PR.
const rootTho1117 = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readTho1117 = (f) => readFileSync(join(rootTho1117, f), 'utf8');
const dockerfileTho1117 = readTho1117('Dockerfile');
// Comments hold prose such as "npm ci"; only instructions count.
const instructionsTho1117 = dockerfileTho1117.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');

describe('the production image (THO-1117)', () => {
  it('installs production dependencies only', () => {
    expect(instructionsTho1117).toMatch(/RUN npm ci --omit=dev/);
    expect(instructionsTho1117).not.toMatch(/RUN npm ci\s*$/m);
  });

  it('keeps the prisma CLI in dependencies, because the container runs migrate deploy at boot', () => {
    const pkg = JSON.parse(readTho1117('package.json'));
    expect(pkg.dependencies.prisma).toBeTruthy();
    expect(pkg.dependencies['@prisma/client']).toBeTruthy();
    expect(pkg.devDependencies?.prisma).toBeUndefined();
  });

  it('boots with migrate deploy before node', () => {
    expect(instructionsTho1117).toContain('npx prisma migrate deploy && exec node index.js');
  });

  it('points HEALTHCHECK at the liveness route', () => {
    const line = instructionsTho1117.match(/^HEALTHCHECK .*$/m)?.[0] ?? '';
    expect(line).toContain('/livez');
    expect(line).toContain('curl');
  });

  it('runs as 99:100 with a writable HOME and doppler folder (THO-1017)', () => {
    // Without HOME, uid 99 gets `/` and `doppler run` stops the boot.
    expect(instructionsTho1117).toMatch(/^USER 99:100$/m);
    expect(instructionsTho1117).toMatch(/^ENV HOME=\/home\/app$/m);
    expect(instructionsTho1117).toMatch(/mkdir -p \/doppler \/home\/app && chown 99:100 \/doppler \/home\/app/);
    // The other way round, the mkdir runs as 99 and fails the build.
    expect(instructionsTho1117.indexOf('USER 99:100')).toBeGreaterThan(instructionsTho1117.indexOf('mkdir -p /doppler'));
  });

  it('leaves tests, docs and workflows out of the image', () => {
    const lines = readTho1117('.dockerignore').split('\n').map((l) => l.trim());
    for (const p of ['**/*.test.js', 'test', 'docs', '.github']) expect(lines).toContain(p);
    // The boot and the operator scripts need these inside the image.
    for (const p of ['prisma', 'scripts', 'services']) expect(lines).not.toContain(p);
  });

  it('requires no devDependency from index.js or scripts/', () => {
    const pkg = JSON.parse(readTho1117('package.json'));
    const dev = Object.keys(pkg.devDependencies ?? {});
    const seen = new Set();
    const walkTho1117 = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, 'utf8');
      for (const [, spec] of src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (spec.startsWith('.')) {
          const target = resolve(dirname(file), spec);
          const real = [target, `${target}.js`, join(target, 'index.js')].find((p) => existsSync(p) && p.endsWith('.js'));
          if (real) walkTho1117(real);
        } else {
          const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
          expect(dev, `${file} requires devDependency ${name}`).not.toContain(name);
        }
      }
    };
    walkTho1117(join(rootTho1117, 'index.js'));
    for (const f of readdirSync(join(rootTho1117, 'scripts'))) {
      if (f.endsWith('.js') && !f.endsWith('.test.js')) walkTho1117(join(rootTho1117, 'scripts', f));
    }
    expect(seen.size).toBeGreaterThan(10);
  });
});


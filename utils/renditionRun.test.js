import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChild } from './renditionRun.js';

const repoRootTho1101 = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Node itself as the child, so the tests need no ffmpeg and reach no network.
const nodeTho1101 = (code) => [process.execPath, ['-e', code]];

afterEach(() => vi.useRealTimers());

describe('runChild (THO-1101)', () => {
  it('kills a child that runs past its time limit and rejects saying it timed out', async () => {
    // Before this the service waited on a hung ffmpeg for ever, and since it
    // runs one child at a time, every rendition and shared moment waited too.
    const [bin, argv] = nodeTho1101('setInterval(() => {}, 1e3)');
    let started = null;
    const run = runChild(bin, argv, { timeoutMs: 200, onChild: (c) => { if (c) started = c; } });

    await expect(run).rejects.toThrow(/timed out after 0 s$/);
    // The child is really gone, not merely abandoned.
    expect(started.signalCode ?? started.exitCode).not.toBeNull();
  });

  it('names the limit in minutes once it is a minute or more, as an encode limit is', async () => {
    const [bin, argv] = nodeTho1101('setInterval(() => {}, 1e3)');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = runChild(bin, argv, { timeoutMs: 30 * 60_000 });
    vi.advanceTimersByTime(30 * 60_000);
    vi.useRealTimers();

    await expect(run).rejects.toThrow(/timed out after 30 min$/);
  });

  it('resolves with stdout for a child that finishes in time', async () => {
    const [bin, argv] = nodeTho1101('process.stdout.write("{\\"ok\\":1}")');
    await expect(runChild(bin, argv, { wantStdout: true, timeoutMs: 10_000 })).resolves.toBe('{"ok":1}');
  });

  it('clears its timer when the child exits, so nothing fires later', async () => {
    // A timer left running would SIGTERM whatever pid the system hands out
    // next, and keep the process alive for no reason.
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const onChild = vi.fn();
    const [bin, argv] = nodeTho1101('');

    await runChild(bin, argv, { timeoutMs: 10_000, onChild });

    expect(clear).toHaveBeenCalled();
    // Told the child, then told it is gone, so the SIGINT handler kills
    // nothing stale.
    expect(onChild.mock.calls.at(-1)).toEqual([null]);
  });

  it('rejects with the tail of stderr on a non-zero exit', async () => {
    const [bin, argv] = nodeTho1101('console.error("one\\ntwo\\nthree\\nfour"); process.exit(3)');
    await expect(runChild(bin, argv)).rejects.toThrow(/exited 3: two \/ three \/ four$/);
  });

  it('keeps the line that says why when the one after it repeats', async () => {
    const [bin, argv] = nodeTho1101('console.error("why\\n" + "again\\n".repeat(15)); process.exit(1)');
    await expect(runChild(bin, argv)).rejects.toThrow(/exited 1: why \/ again$/);
  });

  it('keeps the line that ended it last, though it was logged earlier too', async () => {
    const [bin, argv] = nodeTho1101('console.error("the error\\nw1\\nw2\\nw3\\nthe error"); process.exit(1)');
    await expect(runChild(bin, argv)).rejects.toThrow(/exited 1: w2 \/ w3 \/ the error$/);
  });

  it('does not count ffmpeg\'s notes about repeated lines as lines', async () => {
    const [bin, argv] = nodeTho1101(
      'console.error("why"); for (let n = 1; n < 5; n++) console.error(`again\\n    Last message repeated ${n} times`); process.exit(1)',
    );
    await expect(runChild(bin, argv)).rejects.toThrow(/exited 1: why \/ again$/);
  });

  it('keeps the reason in front of a flood, and joins no two halves into a line', async () => {
    const [bin, argv] = nodeTho1101(
      'console.error("the reason\\n" + "first of a pair\\nsecond of a pair\\n".repeat(5000)); process.exitCode = 1',
    );
    await expect(runChild(bin, argv)).rejects
      .toThrow(/exited 1: the reason \/ first of a pair \/ second of a pair$/);
  });

  it('keeps the end of a last line too long to keep whole', async () => {
    const [bin, argv] = nodeTho1101('console.error("start\\n" + "x".repeat(20000) + " the end"); process.exitCode = 1');
    await expect(runChild(bin, argv)).rejects.toThrow(/x the end$/);
  });

  it('keeps the error that ended it behind a flood of warnings', async () => {
    const [bin, argv] = nodeTho1101(
      'for (let i = 0; i < 5000; i++) console.error("warning " + i); console.error("the error"); process.exitCode = 1',
    );
    await expect(runChild(bin, argv)).rejects.toThrow(/ \/ the error$/);
  });
});

describe('the rendition image (THO-1101)', () => {
  // Every relative require, followed from index.js. Only `./` and `../`
  // paths: the image has no node_modules, and node: built-ins come with Node.
  const requireClosureTho1101 = (entry) => {
    const seen = new Set();
    const walk = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, 'utf8');
      for (const [, spec] of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
        const target = resolve(dirname(file), spec);
        walk(existsSync(target) ? target : `${target}.js`);
      }
    };
    walk(entry);
    return [...seen].map((f) => relative(repoRootTho1101, f)).sort();
  };

  it('copies every util the service requires', () => {
    // A util missing from the COPY list passes every test here and fails only
    // when the container starts, as "Cannot find module", with renditions
    // stopped until someone reads the log. renditionRun.js is new in THO-1101.
    const dockerfile = readFileSync(join(repoRootTho1101, 'services/rendition/Dockerfile'), 'utf8');
    const copied = new Set();
    for (const [, body] of dockerfile.replace(/\\\n/g, ' ').matchAll(/^COPY\s+(.+)$/gm)) {
      const parts = body.trim().split(/\s+/);
      parts.pop(); // the destination, not a source
      for (const src of parts) copied.add(src);
    }

    const needed = requireClosureTho1101(join(repoRootTho1101, 'services/rendition/index.js'));

    expect(needed).toContain('utils/renditionRun.js');
    expect(needed.filter((f) => !copied.has(f))).toEqual([]);
  });
});

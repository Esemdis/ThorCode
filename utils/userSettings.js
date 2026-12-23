const { Prisma } = require('@prisma/client');
const { userSettingsLimitProblem } = require('./userSettingsLimits');

// User.settings is one JSON object that is written back whole, so two requests
// that each read it, merged and wrote lost one of the changes and both answered
// 200 (THO-1276): concert-map sends every setting as its own request. A
// transaction alone does not stop that under READ COMMITTED. The row lock makes
// the second one wait and then read what the first one wrote.
//
// `change` gets the stored settings and returns the keys to merge in, or null
// to write nothing. It runs under the lock, so a decision that depends on what
// is stored belongs in it. It must not query: a call on the global client in
// here runs on another connection, and one that writes this user waits on this
// very lock.
//
// Resolves to { settings } as they now stand, or to { problem } with nothing
// written when the merged result is over a limit.
function changeUserSettings(prisma, userId, change) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`);
    const existing = await tx.user.findUnique({ where: { id: userId }, select: { settings: true } });
    // THO-1129: the Json column can hold a string or an array, and spreading one
    // gives numbered keys that get written back (and trip the key bound).
    const stored = existing?.settings;
    const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};

    const changes = change(base);
    if (!changes) return { settings: base };

    const merged = { ...base, ...changes };
    const problem = userSettingsLimitProblem(merged);
    if (problem) return { problem };
    const user = await tx.user.update({
      where: { id: userId },
      data: { settings: merged },
      select: { settings: true },
    });
    return { settings: user.settings };
  });
}

module.exports = { changeUserSettings };

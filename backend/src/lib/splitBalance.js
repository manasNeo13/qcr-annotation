/**
 * Split team maths (no DB): share one day's captures so that SDK edited AND normal captures are both equal (±1).
 *
 * members: [id]
 * items:   [{ key, sdk: boolean, owner: id | null, done: boolean, t: number }]   (owner = a member, or null = nobody)
 * Finished items (done) with an owner never change hands. Others move only when needed.
 * → { to: Map<key, id> (only new owners), before, after: Map<id, { sdk, normal }> }
 */
export function balanceDay(members, items) {
  const zero = () => new Map(members.map((m) => [m, { sdk: 0, normal: 0 }]));
  const before = zero();
  const after = zero();
  const to = new Map();
  for (const it of items) if (it.owner != null) before.get(it.owner)[it.sdk ? 'sdk' : 'normal'] += 1;

  for (const kind of ['sdk', 'normal']) {
    const list = items.filter((i) => i.sdk === (kind === 'sdk')).sort((a, b) => a.t - b.t);
    const held = new Map(members.map((m) => [m, []])); // can move
    const goal = new Map(members.map((m) => [m, 0])); // starts at finished work, then filled up evenly
    const pool = [];
    for (const it of list) {
      if (it.owner == null) pool.push(it);
      else if (it.done) goal.set(it.owner, goal.get(it.owner) + 1);
      else held.get(it.owner).push(it);
    }
    const fixed = new Map(goal);
    const left = pool.length + [...held.values()].reduce((n, l) => n + l.length, 0);
    for (let i = 0; i < left; i++) {
      // Fewest of this kind → fewest in total (extras don't pile on one person) → who already holds more (fewer moves).
      const rank = (m) => [goal.get(m), goal.get(m) + after.get(m).sdk, -before.get(m)[kind]];
      const best = members.reduce((a, b) => (less(rank(b), rank(a)) ? b : a));
      goal.set(best, goal.get(best) + 1);
    }
    // Too many → give away the newest ones; too few → take from the pool.
    for (const m of members) {
      const keep = goal.get(m) - fixed.get(m);
      pool.push(...held.get(m).splice(keep));
    }
    pool.sort((a, b) => a.t - b.t);
    const need = new Map(members.map((m) => [m, goal.get(m) - fixed.get(m) - held.get(m).length]));
    for (const it of pool) {
      const best = members.reduce((a, b) => (need.get(b) > need.get(a) ? b : a));
      need.set(best, need.get(best) - 1);
      if (best !== it.owner) to.set(it.key, best);
    }
    for (const m of members) after.get(m)[kind] = goal.get(m);
  }
  return { to, before, after };
}

const less = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

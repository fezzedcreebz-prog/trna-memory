/**
 * tRNA Memory — M4 Deterministic Hot-Layer Matcher (C), pure function.
 *
 * Zero external dependencies, zero disk IO.
 * Rules:
 *   - strict single-scope isolation
 *   - NFKC case-insensitive matching with ASCII alnum boundary protection
 *   - exclude list checked first (hard veto)
 *   - aliases merged into their primary key (one primary key counts at most once)
 *   - min_hits threshold (default 1)
 *   - deterministic ordering: hit_count DESC, capsule_id ASC
 */

function normalizeTerm(value) {
  return String(value).replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').normalize('NFKC').trim().toLowerCase();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Check whether one term occurs in already lowercased haystack.
 * If the term starts/ends with an ASCII letter or digit, it must not be
 * immediately adjacent to another ASCII letter or digit.
 */
function termMatches(haystackLower, rawTerm) {
  if (typeof rawTerm !== 'string' || rawTerm.length === 0) return false;
  const termLower = normalizeTerm(rawTerm);
  if (termLower.length === 0) return false;

  const first = termLower[0];
  const last = termLower[termLower.length - 1];
  const needsLeftBoundary = /[a-z0-9]/.test(first);
  const needsRightBoundary = /[a-z0-9]/.test(last);

  const pattern =
    (needsLeftBoundary ? '(?<![a-z0-9])' : '') +
    escapeRegExp(termLower) +
    (needsRightBoundary ? '(?![a-z0-9])' : '');
  return new RegExp(pattern).test(haystackLower);
}

/**
 * Match hot entries against the current user text.
 *
 * @param {Array<object>} entries hot_entry capsules
 * @param {{ text: string, scope: string }} options
 * @returns {{ candidates: Array<object>, rejected: Array<object> }}
 */
export function matchHotEntries(entries, { text, scope } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const haystackLower = normalizeTerm(typeof text === 'string' ? text : '');
  const candidates = [];
  const rejected = [];
  let cross_scope_filtered_count = 0;

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof scope !== 'string' || !scope.trim() || entry.scope !== scope) {
      cross_scope_filtered_count += 1;
      continue;
    }
    const capsuleId = entry.capsule_id ?? null;

    const excludes = Array.isArray(entry.exclude) ? entry.exclude : [];
    let matchedExclude = null;
    for (const ex of excludes) {
      if (termMatches(haystackLower, ex)) {
        matchedExclude = ex;
        break;
      }
    }
    if (matchedExclude !== null) {
      rejected.push({
        capsule_id: capsuleId,
        reason: 'exclude_matched',
        matched_exclude: matchedExclude,
      });
      continue;
    }

    // 3. Primary keys + aliases: each primary key contributes at most 1 hit.
    const keys = Array.isArray(entry.keys) ? entry.keys : [];
    const aliases = entry.aliases && typeof entry.aliases === 'object' ? entry.aliases : {};
    // Maximum matching between normalized keys and distinct observed terms.
    // Reassigning an ambiguous alias avoids depending on key order.
    const choices = new Map();
    const terms = new Map();
    for (const key of keys) {
      if (typeof key !== 'string' || !key.trim()) continue;
      const id = normalizeTerm(key);
      if (!choices.has(id)) choices.set(id, { key, hits: new Set() });
      for (const word of [key, ...(Array.isArray(aliases[key]) ? aliases[key] : [])]) {
        if (!termMatches(haystackLower, word)) continue;
        const term = normalizeTerm(word);
        choices.get(id).hits.add(term);
        if (!terms.has(term)) terms.set(term, word);
      }
    }
    const owners = new Map();
    function assign(choice, visited) {
      for (const term of choice.hits) {
        if (visited.has(term)) continue;
        visited.add(term);
        if (!owners.has(term) || assign(owners.get(term), visited)) {
          owners.set(term, choice);
          return true;
        }
      }
      return false;
    }
    const matchedPrimaryKeys = [...choices.values()].filter(c => assign(c, new Set())).map(c => c.key);
    const matchedTerms = [...terms.values()];
    const hitCount = matchedPrimaryKeys.length;
    const minHits = entry.min_hits ?? 1;

    // 4. min_hits threshold.
    if (hitCount < minHits) {
      rejected.push({
        capsule_id: capsuleId,
        reason: 'below_min_hits',
        matched_primary_keys: matchedPrimaryKeys,
        matched_terms: matchedTerms,
        hit_count: hitCount,
        min_hits: minHits,
      });
      continue;
    }

    candidates.push({
      entry,
      capsule_id: capsuleId,
      matched_primary_keys: matchedPrimaryKeys,
      matched_terms: matchedTerms,
      hit_count: hitCount,
    });
  }

  // 5. Deterministic ordering: hit_count DESC, capsule_id lexicographic ASC.
  candidates.sort((a, b) => {
    if (b.hit_count !== a.hit_count) return b.hit_count - a.hit_count;
    const ca = String(a.capsule_id ?? '');
    const cb = String(b.capsule_id ?? '');
    if (ca < cb) return -1;
    if (ca > cb) return 1;
    return 0;
  });

  return { candidates, rejected, cross_scope_filtered_count };
}

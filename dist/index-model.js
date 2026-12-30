export const KIND_RANK = {
    WRITES: 0, DEFINES: 1, FILTERS: 2, PROJECTS: 3, STAR: 4,
};
/**
 * The index: one file, no service, no credentials.
 *
 * Kept as plain JSON rather than a graph database for v1, because the thing that makes this
 * useful is the data model, not the storage. A file can be committed, diffed, copied to a
 * laptop, and read by a tool with no server running — and swapping the storage later changes
 * nothing about what is stored.
 *
 * Two properties are load-bearing and easy to lose:
 *
 *   - Every fact names the REF it is true on. An answer that cannot say which branch it
 *     describes is the failure this whole tool exists to prevent.
 *   - Every fact carries its evidence (`repo:file:line`) so a person can check it and an agent
 *     can cite it. A graph nobody can verify is a graph nobody should trust.
 */
export const INDEX_VERSION = 1;
export function emptyIndex(organisation, generator) {
    return {
        version: INDEX_VERSION,
        organisation,
        builtAt: new Date().toISOString(),
        ...(generator ? { generator } : {}),
        refs: [],
        usages: [],
        gaps: [],
        missing: [],
        empty: [],
    };
}
/**
 * Was this (repo, ref) indexed at all?
 *
 * The question exists because "no usages" and "never looked" must be different answers. An
 * index that cannot tell them apart reports an unindexed branch as an empty one, which is
 * precisely how a search returning nothing gets read as "there are no callers".
 */
export function wasIndexed(ix, repo, ref) {
    return ix.refs.some((r) => r.repo === repo && r.ref === ref);
}
/** Refs indexed for a repo, in the order they were configured. */
export function refsOf(ix, repo) {
    return ix.refs.filter((r) => r.repo === repo).map((r) => r.ref);
}
/** How stale an answer about this (repo, ref) is — to be attached to every result. */
export function staleness(ix, repo, ref) {
    const st = ix.refs.find((r) => r.repo === repo && r.ref === ref);
    if (!st)
        return `${repo}@${ref} is NOT indexed`;
    const at = st.sha.slice(0, 9);
    if (st.behind > 0)
        return `${repo}@${ref} indexed at ${at}, ${st.behind} commit(s) behind the remote`;
    if (!st.remoteSha) {
        return st.remoteChecked
            ? `${repo}@${ref} indexed at ${at} — the remote could not be reached, so currency is unverified`
            : `${repo}@${ref} indexed at ${at} — the remote was not checked (offline build); run \`strata build --fetch\``;
    }
    // The remote moved to a commit this clone has never fetched. "Unknown distance" would read
    // as "we could not check"; the truth is the opposite — we checked, and it IS behind. The
    // number is unavailable only because the commits are not local. Saying so tells the reader
    // to fetch, which is the action that fixes it.
    if (st.remoteSha !== st.sha) {
        return `${repo}@${ref} indexed at ${at}, but the remote is at ${st.remoteSha.slice(0, 9)} ` +
            `which this clone has not fetched — run \`strata build --fetch\``;
    }
    return `${repo}@${ref} is current at ${at}`;
}
//# sourceMappingURL=index-model.js.map
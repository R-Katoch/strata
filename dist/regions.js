/**
 * Two things that give a graph somewhere to START.
 *
 * An explorer that opens on an empty canvas and a search box asks the reader to already know
 * the name of the thing they are looking for. The useful graphs do not: they open on a small
 * number of NAMED REGIONS and NAMED FLOWS, and searching is what you do second.
 *
 * Both are derived from edges that already exist. A region is a part of the call graph that
 * talks to itself more than it talks to anything else; a flow is a route followed through the
 * calls beneath it until it reaches data. Neither invents a relationship — they are summaries
 * of the same facts, and every member and step can be opened and checked.
 */
/** Keep a region worth looking at; below this it is a pair of functions, not a part. */
const MIN_REGION = 6;
const MAX_REGIONS = 240;
const MAX_FLOWS = 400;
const ROUNDS = 6;
/**
 * Label propagation over the call graph.
 *
 * Each node repeatedly takes the commonest label among its neighbours. It is the cheap
 * clustering algorithm, which matters at this size, and it is deterministic here because ties
 * break on the lowest node index rather than at random — the same index must always produce
 * the same regions or two people comparing screens are comparing different pictures.
 */
export function findRegions(n, callNeighbours, repoOf, fileOf, labelOf, 
/** How many things this calls. An orchestrator, not a utility everything calls. */
callsOut) {
    const label = new Int32Array(n);
    for (let i = 0; i < n; i++)
        label[i] = i;
    for (let round = 0; round < ROUNDS; round++) {
        let moved = 0;
        for (let i = 0; i < n; i++) {
            const nb = callNeighbours[i];
            if (!nb || nb.length === 0)
                continue;
            const count = new Map();
            for (const j of nb)
                count.set(label[j], (count.get(label[j]) ?? 0) + 1);
            let best = label[i], bestN = -1;
            for (const [l, c] of count) {
                if (c > bestN || (c === bestN && l < best)) {
                    best = l;
                    bestN = c;
                }
            }
            if (best !== label[i]) {
                label[i] = best;
                moved++;
            }
        }
        if (!moved)
            break;
    }
    const groups = new Map();
    for (let i = 0; i < n; i++) {
        if (!callNeighbours[i]?.length)
            continue;
        const g = groups.get(label[i]) ?? [];
        g.push(i);
        groups.set(label[i], g);
    }
    const regions = [];
    for (const members of groups.values()) {
        if (members.length < MIN_REGION)
            continue;
        const inside = new Set(members);
        let within = 0, total = 0;
        for (const i of members) {
            for (const j of callNeighbours[i] ?? []) {
                total++;
                if (inside.has(j))
                    within++;
            }
        }
        const repos = new Map();
        for (const i of members)
            repos.set(repoOf(i), (repos.get(repoOf(i)) ?? 0) + 1);
        const repo = [...repos.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
        regions.push({
            label: nameRegion(members, fileOf, labelOf, callsOut),
            repo,
            members: members.sort((a, b) => a - b),
            cohesion: total ? within / total : 0,
        });
    }
    // Big and tight first: those are the parts of the system someone would name out loud.
    regions.sort((a, b) => (b.members.length * b.cohesion) - (a.members.length * a.cohesion));
    // The same part of one repository, indexed on two branches, is ONE part. Without this the
    // list reads as duplicates and the reader doubts everything else on it.
    // Deduped on the NAME and the members, not the name alone.
    //
    // The same part indexed on two branches has nearly the same members, so it collapses. Two
    // unrelated clusters that merely fell back to the same generic directory name do not —
    // dropping one of those discarded a real part of the system because of a naming accident.
    const kept = [];
    for (const r of regions) {
        const same = kept.find((k) => {
            if (k.repo !== r.repo || k.label !== r.label)
                return false;
            // Compared by FILE AND NAME, not by node index and not by bare name. Node indices
            // differ per branch so the same part never matched itself; a bare name like `get` or
            // `handle` is shared by hundreds of unrelated symbols, so two different regions could
            // be mistaken for one and the second silently dropped.
            const where = (i) => `${fileOf(i)}:${labelOf(i)}`;
            const mine = new Set(r.members.map(where));
            let shared = 0;
            for (const m of k.members)
                if (mine.has(where(m)))
                    shared++;
            return shared >= Math.min(k.members.length, r.members.length) * 0.5;
        });
        if (same)
            continue;
        kept.push(r);
        if (kept.length >= MAX_REGIONS)
            break;
    }
    return kept;
}
/**
 * What to call a region.
 *
 * The directory a group of functions shares is almost always the name its authors gave that
 * part of the system — `src/bop/…` is "bop". Falling back to a shared name prefix covers the
 * flat repositories where the directory says nothing.
 */
function nameRegion(members, fileOf, labelOf, degree) {
    // The DEEPEST directory most of the members share. The shallowest one is almost always a
    // convention rather than a name - every repo has a `src`, and half have a `helper` - so
    // taking the first useful segment labelled three different parts of one service "Helper".
    const dirs = members.map((i) => fileOf(i).split("/").filter(Boolean).slice(0, -1));
    const generic = /^(src|lib|app|apps|dist|index|packages|modules|common|shared|core|utils?|helpers?|services?|controllers?|models?|views?|components?)$/i;
    // Every segment of every member's directory, counted once per member, with the structural
    // ones removed. The winner is the SPECIFIC name the members share - `broadcast`, `bop`,
    // `payouts` - rather than the `src` they all sit under.
    const seg = new Map();
    for (const d of dirs) {
        for (const part of new Set(d)) {
            if (generic.test(part))
                continue;
            seg.set(part, (seg.get(part) ?? 0) + 1);
        }
    }
    const ranked = [...seg.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const top = ranked[0];
    // A floor on the winner, not only on the qualifier. Without one, a fifty-member region
    // whose members all sit under boilerplate directories except a single outlier in a
    // uniquely-named folder was named after that one outlier.
    if (top && top[1] >= Math.max(2, members.length * 0.25)) {
        // A second shared name makes a vague one precise: "Broadcast · adapters".
        const second = ranked[1];
        const pair = top[1] >= members.length * 0.3 && second
            && second[1] >= members.length * 0.3 && second[0] !== top[0]
            ? ` · ${second[0]}` : "";
        return pretty(top[0]) + pair;
    }
    // Every directory the members share is a structural one. "Components" is a weak name but
    // it is a TRUE one; a symbol name picked alphabetically ("EXPIRE") is neither.
    const structural = new Map();
    for (const d of dirs)
        for (const part of new Set(d)) {
            structural.set(part, (structural.get(part) ?? 0) + 1);
        }
    const fallbackDir = [...structural.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    /**
     * No directory describes this group, so name it after what it is organised AROUND.
     *
     * Falling back to the shared structural directory produced seventeen regions all called
     * "Src" in one repository — true of every one and useful for none. The member chosen is
     * the one that CALLS the most, not the one most called: the most-called member of any
     * group is a utility (`isEmpty`, `warn`), which says nothing about what the group does.
     */
    // A SPECIFIC shared directory, even a weak one, beats an arbitrary member name: it is a
    // fact about where the group lives. Only the structural words everyone has — `src`, `lib`,
    // `components` — are worse than nothing, and those are what the hub name replaces.
    if (fallbackDir && !generic.test(fallbackDir))
        return pretty(fallbackDir);
    let hub = members[0] ?? -1;
    for (const m of members)
        if (degree(m) > degree(hub))
            hub = m;
    const name = hub >= 0 ? labelOf(hub) : "";
    if (name)
        return "Around " + name.split(".").pop();
    if (fallbackDir)
        return pretty(fallbackDir);
    if (top)
        return pretty(top[0]);
    return "unnamed";
}
function pretty(s) {
    const words = s.replace(/[-_.]+/g, " ").trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}
/**
 * Follow each route into the code beneath it until it reaches data.
 *
 * Breadth-first from the handler over calls, stopping at the first column or topic — the
 * shortest honest answer to "what does this endpoint actually touch". A route whose handler
 * was never resolved contributes nothing rather than a flow that starts nowhere.
 */
export function findFlows(endpoints, callsOut, dataOut, labelOf, kindOf) {
    const flows = [];
    for (const e of endpoints) {
        if (e.handler === undefined)
            continue;
        const prev = new Map();
        const seen = new Set([e.handler]);
        let frontier = [e.handler];
        let found = null;
        for (let hop = 0; hop < 5 && frontier.length && !found; hop++) {
            const next = [];
            for (const cur of frontier) {
                for (const d of dataOut[cur] ?? []) {
                    found = { at: cur, data: d };
                    break;
                }
                if (found)
                    break;
                for (const j of callsOut[cur] ?? []) {
                    if (seen.has(j))
                        continue;
                    seen.add(j);
                    prev.set(j, cur);
                    next.push(j);
                }
            }
            frontier = next;
        }
        const steps = [e.node];
        if (found) {
            const chain = [];
            let cur = found.at;
            while (cur !== undefined) {
                chain.unshift(cur);
                cur = prev.get(cur);
            }
            steps.push(...chain, found.data);
        }
        else {
            steps.push(e.handler);
        }
        if (steps.length < 3)
            continue;
        const last = steps[steps.length - 1];
        flows.push({
            label: `${e.label} → ${labelOf(last)}`,
            steps,
            ends: kindOf(last) === "topic" ? "stream" : kindOf(last) === "column" || kindOf(last) === "table" ? "data" : "code",
        });
    }
    // The longest chains are the ones worth reading: they cross the most of the system.
    flows.sort((a, b) => b.steps.length - a.steps.length || a.label.localeCompare(b.label));
    // One route on two branches is one route.
    const seen = new Set();
    const unique = [];
    for (const f of flows) {
        if (seen.has(f.label))
            continue;
        seen.add(f.label);
        unique.push(f);
    }
    return unique.slice(0, MAX_FLOWS);
}
//# sourceMappingURL=regions.js.map
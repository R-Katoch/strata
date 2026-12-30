/**
 * A terminal checkbox list — arrows move, space toggles, enter confirms.
 *
 * Repo selection was "type 1-12,15" against a fifty-line listing, which means counting lines
 * by eye and retyping on every slip. A checkbox is the control everyone already knows. Raw
 * ANSI over stdin/stdout, zero dependencies, and only on a real TTY — pipes and scripts get
 * the text form, so nothing automated changes.
 */
export async function checkboxSelect(title, choices, io = { in: process.stdin, out: process.stdout }) {
    if (!io.in.isTTY || !io.out.isTTY)
        return null;
    const state = choices.map((c) => c.selected);
    let cursor = 0;
    let offset = 0;
    const pageSize = Math.max(5, Math.min(choices.length, (io.out.rows || 24) - 6));
    const w = (s) => { io.out.write(s); };
    const render = (first = false) => {
        if (!first)
            w(`\x1b[${pageSize + 3}A`);
        if (cursor < offset)
            offset = cursor;
        if (cursor >= offset + pageSize)
            offset = cursor - pageSize + 1;
        const on = state.filter(Boolean).length;
        w(`\x1b[2K${title} — ${on} selected\n`);
        w(`\x1b[2K  ↑/↓ move · space toggle · a all · n none · enter confirm\n`);
        for (let row = 0; row < pageSize; row++) {
            const i = offset + row;
            w("\x1b[2K");
            if (i >= choices.length) {
                w("\n");
                continue;
            }
            const c = choices[i];
            const box = state[i] ? "\x1b[32m◉\x1b[0m" : "○";
            const line = `${i === cursor ? "\x1b[7m" : ""} ${box} ${c.label.padEnd(30)} ${c.hint ?? ""}${i === cursor ? "\x1b[0m" : ""}`;
            w(`${line}\n`);
        }
        w(`\x1b[2K${offset > 0 || offset + pageSize < choices.length
            ? `  … ${offset + 1}-${Math.min(offset + pageSize, choices.length)} of ${choices.length}` : ""}\n`);
    };
    return await new Promise((resolvePick) => {
        const wasRaw = io.in.isRaw;
        io.in.setRawMode?.(true);
        io.in.resume();
        w("\x1b[?25l");
        render(true);
        const done = (result) => {
            io.in.setRawMode?.(wasRaw ?? false);
            io.in.off("data", onKey);
            io.in.pause();
            w("\x1b[?25h");
            resolvePick(result);
        };
        const onKey = (buf) => {
            const k = buf.toString();
            if (k === "\x03" || k === "q") {
                done(null);
                return;
            } // ^C / q: caller falls back
            if (k === "\r" || k === "\n") {
                done(state.flatMap((s, i) => (s ? [i] : [])));
                return;
            }
            if (k === "\x1b[A" || k === "k")
                cursor = Math.max(0, cursor - 1);
            else if (k === "\x1b[B" || k === "j")
                cursor = Math.min(choices.length - 1, cursor + 1);
            else if (k === "\x1b[5~")
                cursor = Math.max(0, cursor - pageSize); // PgUp
            else if (k === "\x1b[6~")
                cursor = Math.min(choices.length - 1, cursor + pageSize);
            else if (k === " ")
                state[cursor] = !state[cursor];
            else if (k === "a")
                state.fill(true);
            else if (k === "n")
                state.fill(false);
            render();
        };
        io.in.on("data", onKey);
    });
}
//# sourceMappingURL=select-ui.js.map
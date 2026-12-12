import type { Track } from "../lowering/track.js";
import { MERGE_KEY_ANCHOR, type TemporalNodeBase } from "../functions/temporal.js";
import { prepareLayoutHost } from "./host.js";
import { completeSpringConfig, layoutElement, layoutHorizontal } from "./model.js";
import type { HorizontalLayoutHookEntry, HorizontalLineView, LayoutHost, LayoutPrepareContext } from "./types.js";

/**
 * 为已完成尺寸准备的成员建立横向视图并注册约束；调用 layout 时才创建输入和执行 hook
 * compact 只清零本轮自然间隙，保留时值和弹簧配置；局部列顺序由调用方提供
 */
export function prepareHorizontalLine(
    columns: readonly (readonly LayoutHost[])[],
    index: number,
    context: LayoutPrepareContext,
    compact = false,
) {
    const hooks: HorizontalLayoutHookEntry[] = [];
    const columnIndex = new Map<TemporalNodeBase, number>();
    const trackRuns = new Map<Track, LayoutHost[]>();
    let trackIndex: Map<TemporalNodeBase, number> | undefined;

    for (let column = 0; column < columns.length; column++) {
        for (const host of columns[column]) {
            columnIndex.set(host.node, column);
            completeSpringConfig(host.springConfig);
            const run = trackRuns.get(host.track);
            if (run) run.push(host);
            else trackRuns.set(host.track, [host]);
        }
    }

    const view: HorizontalLineView = {
        index,
        lineOf: context.lineOf,
        columns,
        trackRuns,
        columnOf: node => columnIndex.get(node) ?? -1,
        trackIndexOf(node) {
            if (!trackIndex) {
                trackIndex = new Map();
                for (const run of trackRuns.values()) {
                    for (let i = 0; i < run.length; i++) trackIndex.set(run[i].node, i);
                }
            }
            return trackIndex.get(node) ?? -1;
        },
        registerHorizontalLayoutHook(from, to, hook) {
            const start = columnIndex.get(from);
            const end = columnIndex.get(to);
            if (start === void 0 || end === void 0) return;
            hooks.push({ start: Math.min(start, end), end: Math.max(start, end), hook });
        },
    };
    for (const column of columns) {
        for (const host of column) host.painter.prepareHorizontal?.(host, view, context);
    }
    return {
        view,
        layout(limit: number, fillMinRatio?: number) {
            const elements = columns.map(column => column.map(host => {
                const element = layoutElement(host.springConfig, host.box, host);
                if (compact) element.margin_L = element.margin_R = 0;
                return element;
            }));
            const solved = layoutHorizontal(elements, limit, context.solver, hooks, fillMinRatio);
            return Object.assign(elements, { extra: solved.extra, groupOf: solved.groupOf });
        },
    };
}

/** 利用无挤压撑满行的剩余宽度，向同小节数或成倍数邻行的公共台阶做水位填充，使行间小节线对齐 */
export function alignHorizontalBars(
    views: readonly HorizontalLineView[],
    regions: readonly { extra: number; groupOf?: Uint32Array }[],
    contentWidth: number,
) {
    // 1. 提取每行的内部小节线，并扣除单行撑满时平摊的 extra，还原各小节的自然宽度底线 minW
    const states = views.map(({ columns }, i) => {
        const { extra, groupOf } = regions[i];
        if (extra < 0 || !columns.length) return;
        const bars: number[] = [];
        let hasMusic = false;
        for (let c = 0; c < columns.length; c++) {
            if (columns[c].some(host => host.node.mergeKey === MERGE_KEY_ANCHOR)) {
                if (hasMusic) { bars.push(c); hasMusic = false; }
            } else if (columns[c].some(n => !n.T.isZero())) hasMusic = true;
        }
        // 丢弃右侧没有正时值事件的行尾小节线；行首记号与 |: 因左侧尚无音符已在上面自动跳过
        if (!hasMusic) bars.pop();
        if (!bars.length) return;

        // groupAt 将原始列映射到合并后的自由虚拟列；两列之差即其间的自由间隙数
        const groupAt = (c: number) => groupOf ? groupOf[c] : c;
        const totalGaps = groupAt(columns.length - 1);
        const ends = [...bars.map(groupAt), totalGaps];
        let prevX = 0, prevG = 0;
        const gaps = ends.map(g => (g -= prevG, prevG += g, g));
        const minW = ends.map((_, m) => {
            const x = m < bars.length ? columns[bars[m]][0].box.x + columns[bars[m]][0].box.anchor : contentWidth;
            const w = x - prevX;
            prevX = x;
            return totalGaps > 0 ? w - extra * (gaps[m] / totalGaps) : w;
        });
        return { columns, extra, groupAt, totalGaps, ends, gaps, minW };
    });

    type State = NonNullable<typeof states[number]>;
    const divides = (a: number, b: number) => a % b === 0 || b % a === 0;
    const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
    // 在各行小节数最小公倍数 L 的细网格上求公共台阶（整段时 L 即最大小节数，回退子窗口时也保证整除），并通过水位填充（涨水填谷）补足剩余空白
    const buildGrid = (lo: number, hi: number) => {
        const group = states.slice(lo, hi + 1) as State[];
        const L = group.reduce((acc, n) => acc / gcd(acc, n.minW.length) * n.minW.length, 1);
        const grid = new Array<number>(L).fill(0);
        // 先填细网格行，再把粗网格行（如 2 小节行）超出对应细格之和的差额平摊进去
        for (const n of [...group].sort((a, b) => b.minW.length - a.minW.length)) {
            const step = L / n.minW.length;
            for (let m = 0; m < n.minW.length; m++) {
                const w = n.minW[m];
                let sum = 0;
                for (let j = 0; j < step; j++) sum += grid[m * step + j];
                if (w > sum) for (let j = 0; j < step; j++) grid[m * step + j] += (w - sum) / step;
            }
        }
        // 公共台阶总和不超过行宽时，把水位拉到 avg，只填平低于水位的窄格，不拉大已高于水位的宽格
        // open 记录段内所有行在该细格均有自由间隙，供第 3 步复用
        const open = grid.map((_, g) => Number(group.every(n => n.gaps[Math.floor(g * n.minW.length / L)] > 0)));
        const free = open.slice();
        let rem = contentWidth;
        for (let g = 0; g < L; g++) if (!free[g]) rem -= grid[g];
        for (let step = 0; step < L; step++) {
            const freeSum = free.reduce((a, b) => a + b, 0);
            if (!freeSum || rem <= 0) break;
            const avg = rem / freeSum;
            if (!grid.some((w, g) => free[g] && w > avg && (rem -= w, free[g] = 0, true))) {
                for (let g = 0; g < L; g++) if (free[g]) grid[g] = avg;
                break;
            }
        }
        return { L, grid, open };
    };
    // 公共台阶只取决于窗口，按窗口缓存，避免段内每行重建网格导致 O(行数²)；每行只把每 r 个细格合回自己的 1 个小节目标宽度
    const grids = new Map<number, ReturnType<typeof buildGrid>>();
    const targetOf = (s: State, lo: number, hi: number) => {
        const key = lo * states.length + hi;
        let cell = grids.get(key);
        if (!cell) grids.set(key, cell = buildGrid(lo, hi));
        const { L, grid, open } = cell, r = L / s.minW.length;
        // 本行被 @rest 等完全锁死的小节保持原宽
        const target = s.minW.map((w, m) => {
            if (!s.gaps[m]) return w;
            let sum = 0;
            for (let j = 0; j < r; j++) sum += grid[m * r + j];
            return sum;
        });
        return { r, open, target };
    };

    // 同小节数且被上一行段覆盖的行，两侧扩展与相同行窗口的扫描都与上一行一致，从上一行结果续扫以免每行重扫整段
    let prev: { l: number; s: State; start: number; end: number; win?: number[] } | undefined;
    for (let l = 0; l < states.length; l++) {
        const s = states[l];
        if (!s || s.extra <= 0 || !s.totalGaps) continue;
        const M = s.minW.length;
        // 2. 向两侧扩展收集连续行段：新行小节数须与本行及段内最大小节数都成整数倍，从而段内各行都整除最大小节数
        //    （如 2、6 小节行成段后不再并入 4 小节行）；遇到 extra = 0 的挤压行或强制换页即作为刚性边界停下
        const last = prev?.l === l - 1 && prev.s.minW.length === M && prev.end >= l ? prev : undefined;
        let start = last?.start ?? l, end = last?.end ?? l, maxM = M;
        if (!last) {
            const joins = (n?: State) => !!n && divides(n.minW.length, M) && divides(n.minW.length, maxM);
            while (states[start]!.extra > 0 && joins(states[start - 1])) maxM = Math.max(maxM, states[--start]!.minW.length);
            while (states[end]!.extra > 0 && joins(states[end + 1])) maxM = Math.max(maxM, states[++end]!.minW.length);
        }
        prev = { l, s, start, end };
        if (start === end) continue;

        let { r, open, target } = targetOf(s, start, end);
        // 若整段公共台阶总和超出行宽，退回只与上下紧邻行对齐；与本行台阶相同的相邻行视为一体共用窗口，避免相同行逐行错开
        if (target.reduce((a, b) => a + b, 0) > contentWidth + 1e-6) {
            const same = (n?: State) => n?.minW.length === M
                && n.minW.every((w, m) => Math.abs(w - s.minW[m]) <= 1e-6 && !n.gaps[m] === !s.gaps[m]);
            // 与上一行逐值相同时 same 判定不变，上一行窗口的两端必然停在扫描终点，从那里续扫即可
            let [lo, hi] = last?.win && last.win[1] >= l
                && last.s.minW.every((w, m) => w === s.minW[m] && last.s.gaps[m] === s.gaps[m]) ? last.win : [l, l];
            while (lo > start && same(states[lo - 1])) lo--;
            while (hi < end && same(states[hi + 1])) hi++;
            prev.win = [lo, hi];
            ({ r, open, target } = targetOf(s, Math.max(start, lo - 1), Math.min(end, hi + 1)));
        }

        // 3. 退水触底：若目标总宽仍超出行宽（空白不够追平邻行），同步回缩并在碰到本行底线 minW 时锁死
        //    本行第 m 小节对应细格 m·r，段内各行在该细格的自由标记即 open[m·r]
        const free = s.gaps.map((g, m) => g > 0 ? open[m * r] : 0);
        if (!free.some(Boolean)) for (let m = 0; m < M; m++) free[m] = Number(s.gaps[m] > 0);
        for (let step = 0; step < M; step++) {
            let rem = contentWidth, remTarget = 0, freeSum = 0;
            for (let m = 0; m < M; m++) {
                if (free[m]) { remTarget += target[m]; freeSum++; }
                else rem -= target[m];
            }
            if (!freeSum || Math.abs(rem - remTarget) <= 1e-6) break;
            const shift = (rem - remTarget) / freeSum;
            if (!target.some((w, m) => free[m] && w + shift < s.minW[m] && (target[m] = s.minW[m], free[m] = 0, true))) {
                for (let m = 0; m < M; m++) if (free[m]) target[m] += shift;
                break;
            }
        }

        // 4. 将每小节新分到的空白与原平摊空白之差均摊到小节内各自由间隙，累加写回 box.x
        const shift = new Float64Array(s.totalGaps + 1);
        for (let m = 0, k = 0; m < M; m++) {
            const delta = s.gaps[m] > 0 ? (target[m] - s.minW[m]) / s.gaps[m] - s.extra / s.totalGaps : 0;
            for (; k < s.ends[m]; k++) shift[k + 1] = shift[k] + delta;
        }
        for (let c = 0; c < s.columns.length; c++) {
            const dx = shift[s.groupAt(c)];
            if (dx) for (const host of s.columns[c]) host.box.x += dx;
        }
    }
}

/** 局部序列按给定顺序完成尺寸、约束与零间隙自然横排，归零占位左沿并返回完整宽度 */
export function layoutLocalSequence(hosts: readonly LayoutHost[], context: LayoutPrepareContext): number {
    return hosts.length === 0 ? 0 : placeLocalLine(prepareLocalLine(hosts.map(host => [host]), context));
}

export function prepareLocalLine(
    columns: readonly (readonly LayoutHost[])[],
    context: LayoutPrepareContext,
) {
    for (const column of columns) {
        for (const host of column) prepareLayoutHost(host, context);
    }
    return prepareHorizontalLine(columns, context.lineOf(columns[0][0].node), context, true);
}

export function placeLocalLine(line: LocalLine): number {
    let left = Infinity;
    let right = -Infinity;
    for (const column of line.layout(Infinity)) {
        for (const element of column) {
            const anchor = element.box.x + element.box.anchor;
            left = Math.min(left, anchor - element.WL);
            right = Math.max(right, anchor + element.WR);
        }
    }
    for (const column of line.view.columns) {
        for (const host of column) host.box.x -= left;
    }
    return right - left;
}

export type LocalLine = ReturnType<typeof prepareLocalLine>;

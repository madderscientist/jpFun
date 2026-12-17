import type { Track } from "../lowering/track.js";
import { MERGE_KEY_ANCHOR, type TemporalNodeBase } from "../functions/temporal.js";
import { localBounds } from "./host.js";
import { breathOf, layoutElement, layoutHorizontal, reserveSide, type HorizontalLayoutOptions } from "./model.js";
import type { AttachmentPainter } from "./notation.js";
import type { HorizontalLayoutHook, HorizontalLayoutHookContext, HorizontalSolver, LayoutContext, LayoutElement, LayoutHost, LineView } from "./types.js";

/**
 * 本域横向准备的登记窗口，准备期间本域各行共用一个，只有这时接受横向约束：source 是正在准备的附件（主体准备时为 null），
 * 它画在这一行时，登记的 hook 记下的墨迹归它；painterOn 见同名导出
 */
const OPEN = Symbol("layout.open");
interface Window {
    source: object | null;
    readonly painterOn: (attachment: object, line: number) => AttachmentPainter | undefined;
}
type GatedView = LineView & { [OPEN]?: Window };

/** 横向准备期间：附件本轮画在这一行时的画法；不画的、已知在这一行没有段的为 undefined，还不知道在哪些行有段时照样给出 */
export function painterOn(view: LineView, attachment: object) {
    const window = (view as GatedView)[OPEN];
    if (!window) throw new Error("Attachment painters are only known during horizontal preparation");
    return window.painterOn(attachment, view.index);
}

/**
 * 为一行的列建立横向视图：拓扑只取决于列与轨，主体准备之前就已确定；
 * 主体与附件只在本域的横向准备（prepareHorizontal）中注册约束，调用 layout 时才创建输入、执行 hook 并用 solver（缺省弹簧）求解
 * rowOf 把轨归入它所在的行，同一行的轨互相避让；compact 只清零本轮自然间隙，保留时值和弹簧配置；局部列顺序由调用方提供
 */
export function prepareHorizontalLine(
    columns: readonly (readonly LayoutHost[])[],
    index: number,
    rowOf: (track: Track) => Track,
    compact = false,
) {
    const hooks: NonNullable<HorizontalLayoutOptions["hooks"]>[number][] = [];
    const columnIndex = new Map<TemporalNodeBase, number>();
    const trackRuns = new Map<Track, LayoutHost[]>();
    let trackIndex: Map<TemporalNodeBase, number> | undefined;

    for (let column = 0; column < columns.length; column++) {
        for (const host of columns[column]) {
            columnIndex.set(host.node, column);
            const run = trackRuns.get(host.node.track);
            if (run) run.push(host);
            else trackRuns.set(host.node.track, [host]);
        }
    }

    const view: GatedView = {
        [OPEN]: undefined,
        index,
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
        registerHorizontalLayoutHook(range, hook, locks) {
            const window = view[OPEN];
            if (!window) throw new Error("Horizontal layout constraints must be registered during horizontal preparation");
            const start = columnIndex.get(range[0]);
            const end = columnIndex.get(range[1]);
            if (start === void 0 || end === void 0) return;
            const { source } = window;
            const ink = source && window.painterOn(source, index) ? (element: LayoutElement, side: "L" | "R", extent: number) => markInk(element, side, extent, source) : undefined;
            hooks.push({ start: Math.min(start, end), end: Math.max(start, end), hook, ink, locks });
        },

    };
    return {
        view,
        layout(limit: number, solver?: HorizontalSolver, fillMinRatio?: number) {
            // 纯留白只推开本轨的邻居：元素先取内容占用，补齐缺轨占位之后由最先执行的 hook 换成完整范围，占位的自然间距因此只看内容
            const spaced: [LayoutElement, number, number][] = [];
            const elements = columns.map(column => column.map(host => {
                const element = layoutElement(host.springConfig, host.box, host.node);
                // compact 的元素没有弹性余量（见 breathOf），时值与其余弹簧参数照旧
                if (compact) {
                    element.config = { ...element.config, alpha_L: 0, alpha_R: 0 };
                    element.margin_L = element.margin_R = 0;
                }
                const { anchor } = host.box;
                const content = localBounds(host, true);
                const full = localBounds(host);
                element.WL = anchor - content.x;
                element.WR = content.x + content.w - anchor;
                if (full.x !== content.x || full.w !== content.w) spaced.push([element, anchor - full.x, full.x + full.w - anchor]);
                return element;
            }));
            const space: HorizontalLayoutHook = () => {
                for (const [element, left, right] of spaced) {
                    padSide(element, "L", left);
                    padSide(element, "R", right);
                }
            };
            const gaps = new Float64Array(columns.length + 1);
            const result = layoutHorizontal(elements, limit, {
                solver,
                hooks: spaced.length ? [{ start: 0, end: 0, hook: space }, ...hooks] : hooks,
                gaps,
                fillMinRatio,
                rowOf,
            });
            // 与左右墙的间隔属于这一行，自然排版的块也要算进去
            return Object.assign(elements, { extra: result.extra, groupOf: result.groupOf, finish: result.finish, walls: { left: gaps[0], right: gaps[columns.length] } });
        },
    };
}

/**
 * 一个域的横向准备：先主体，再按登记顺序的附件（attachment 是 lowering 里的身份，painter 是本轮画法；views 是按行号索引的本域行）。
 * 横向约束只能在这期间登记：先于它的读集只读结构与已备主体的测量；登记的 hook 在求解时按区间先后执行、写入约束，之后的收尾与几何不再改变求解的输入。
 * 附件登记的 hook 记下的墨迹归 attachment，只记在它画到的行上（见 painterOn）
 */
export function prepareHorizontal(
    lines: readonly LineView[],
    views: readonly LineView[],
    context: LayoutContext,
    attachments: Iterable<{ readonly attachment: object; readonly painter: AttachmentPainter }>,
    painterOn: Window["painterOn"],
) {
    const window: Window = { source: null, painterOn };
    for (const view of lines as readonly GatedView[]) view[OPEN] = window;
    try {
        for (const view of lines) for (const column of view.columns) for (const host of column) host.painter.prepareHorizontal?.(host, view, context);
        for (const { attachment, painter } of attachments) {
            window.source = attachment;
            painter.prepareHorizontal!(views, context);
        }
    } finally {
        for (const view of lines as readonly GatedView[]) view[OPEN] = undefined;
    }
}

/** 一侧的墨迹伸到 extent，并在它之外留出元素自己的弹性余量（如纯留白、框线、歌词） */
export function padSide(el: LayoutElement, side: "L" | "R", extent: number) {
    reserveSide(el, side, extent, extent + breathOf(el, side));
}

/**
 * hook 记在元素一侧的墨迹（见 HorizontalLayoutHookContext.ink）：只记在画它的真实锚点上，读者按锚点间的距离投影，
 * 不随刚性区间转记；source 是 lowering 的附件身份
 */
const INK = Symbol("layout.ink");
interface Ink {
    readonly source: object;
    readonly side: "L" | "R";
    readonly extent: number;
}
type Inked = LayoutElement & { [INK]?: Ink[] };

function markInk(el: LayoutElement, side: "L" | "R", extent: number, source: object) {
    ((el as Inked)[INK] ??= []).push({ source, side, extent });
}

/** 作用域 scope 里的附件记在元素一侧的墨迹最远到哪里，没有时为 -Infinity */
export function inkOf(el: LayoutElement, side: "L" | "R", scope: ReadonlySet<object>) {
    let extent = -Infinity;
    for (const ink of (el as Inked)[INK] ?? []) if (ink.side === side && scope.has(ink.source)) extent = Math.max(extent, ink.extent);
    return extent;
}

/** 跨轨的图形在一列一侧是一道连续的墙：root 子树里的各轨（含占位）都为它让出 extent，只是让位，不加弹性余量 */
export function reserveTree(column: readonly LayoutElement[], root: Track, side: "L" | "R", extent: number) {
    for (const element of column) {
        for (let track: Track | null = element.time.track; track; track = track.parent) {
            if (track !== root) continue;
            reserveSide(element, side, extent);
            break;
        }
    }
}

/**
 * 锚点 from 到 to 至少相距 need 时由哪些段承担：有自由段时只由自由段承担，紧排的段贴着占用、与撑满时一样不被拉开；
 * 全是紧排时才由紧排的段承担（只兑现实宽）。不承担的段扣去此刻的距离，need 是承担的段合计至少要多远；
 * weights 是承担的段此刻的自然距离（见 HorizontalLayoutHookContext.distance），供按比例分配，first 是首个承担的段（没有时为 -1）
 */
export function spanBudget({ fixed, distance }: HorizontalLayoutHookContext, need: number, from: number, to: number) {
    const weights = new Float64Array(to - from);
    let free = false;
    for (let c = from; c < to && !free; c++) free = !fixed[c];
    let total = 0, first = -1;
    for (let c = from; c < to; c++) {
        const d = distance(c, true);
        if (fixed[c] === 1 || free && fixed[c]) need -= d;
        else {
            if (first < 0) first = c;
            total += weights[c - from] = d;
        }
    }
    return { need, weights, total, first };
}

/**
 * 让锚点 from 到 to 至少相距 hard、自然距离至少为 natural（缺省等于 hard）：按 spanBudget 的权重分给承担的段（HorizontalLayoutHookContext.widen），
 * 实宽按同样的占比；都没有自然距离时整段交给首个承担的段。分得的不超过已有距离的段不受影响
 */
export function widenSpan(context: HorizontalLayoutHookContext, from: number, to: number, hard: number, natural = hard) {
    const { widen } = context;
    const { need, weights, total, first } = spanBudget(context, natural, from, to);
    if (need <= 0 || first < 0) return;
    const ratio = Math.max(0, need - natural + hard) / need;
    if (total <= 0) return widen(first, need * ratio, need);
    for (let c = from; c < to; c++) {
        const share = need * weights[c - from] / total;
        if (share > 0) widen(c, share * ratio, share);
    }
}

/**
 * 附件在这一行从 from 的锚点左侧 left 处画到 to 的锚点右侧 right 处、至少宽 width（如括线的端钩与标号、滑音线的最短长度），
 * from、to 是按谱面顺序的真实锚点。让这段墨迹落在端点的排版占用之内：两端外侧是端点上的墨迹，由 from、to 自己的元素让出（padSide）
 * 并记为登记它的附件的墨迹（见 HorizontalLayoutHookContext.ink）；跨度是两端之间的距离（widenSpan），端点同列时由 to 的右侧容下
 */
export function reserveSpan(line: LineView, from: TemporalNodeBase, to: TemporalNodeBase, { left = 0, right = 0, width = 0 }) {
    if (left <= 0 && right <= 0 && width <= 0) return;
    line.registerHorizontalLayoutHook([from, to], context => {
        const { columns, start, end, ink } = context;
        const row = columns[start].findIndex(element => element.time.track === from.track);
        if (row < 0) return;
        const own = (column: number, node: TemporalNodeBase) => columns[column].find(element => element.time === node) ?? columns[column][row];
        const reach = start === end ? Math.max(right, width - left) : right;
        if (left > 0) {
            const head = own(start, from);
            padSide(head, "L", left);
            ink(head, "L", left);
        }
        if (reach > 0) {
            const tail = own(end, to);
            padSide(tail, "R", reach);
            ink(tail, "R", reach);
        }
        if (start < end) widenSpan(context, start, end, width - left - right);
    });
}

/** 利用无挤压撑满行的剩余宽度，向同小节数或成倍数邻行的公共台阶做水位填充，使行间小节线对齐 */
export function alignHorizontalBars(
    views: readonly LineView[],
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
            } else if (columns[c].some(n => !n.node.T.isZero())) hasMusic = true;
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
            // 高于水位的格一次全部留在原宽：剔除它们只会让其余格的水位更低
            const avg = rem / freeSum;
            let above = false;
            for (let g = 0; g < L; g++) if (free[g] && grid[g] > avg) {
                rem -= grid[g];
                free[g] = 0;
                above = true;
            }
            if (!above) {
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

        // 3. 退水触底：若目标总宽仍超出行宽（空白不够追平邻行），同步回缩并在碰到本行底线 minW 时锁死，目标总宽恰为行宽
        //    本行第 m 小节对应细格 [m·r, (m+1)·r)，其中有段内各行都自由的细格（open）时它可与各行一起调整
        const settle = (free: number[]) => {
            for (;;) {
                let rem = contentWidth, remTarget = 0, freeSum = 0;
                for (let m = 0; m < M; m++) {
                    if (free[m]) { remTarget += target[m]; freeSum++; }
                    else rem -= target[m];
                }
                if (Math.abs(rem - remTarget) <= 1e-6) return true;
                if (!freeSum) return false;
                // 统一平移会越过底线的小节一次全部锁在底线：锁住它们只会让其余小节还要回缩更多
                const shift = (rem - remTarget) / freeSum;
                let floored = false;
                for (let m = 0; m < M; m++) if (free[m] && target[m] + shift < s.minW[m]) {
                    target[m] = s.minW[m];
                    free[m] = 0;
                    floored = true;
                }
                if (!floored) {
                    for (let m = 0; m < M; m++) if (free[m]) target[m] += shift;
                    return true;
                }
            }
        };
        // 先只动段内各行都能调整的小节；它们都退到底线仍容不下时，再放开本行其余能调整的小节：
        // 本行撑满时没有压缩，各小节底线之和小于行宽，因此总能守住行宽
        if (!settle(s.gaps.map((g, m) => Number(g > 0 && open.slice(m * r, (m + 1) * r).some(Boolean))))) settle(s.gaps.map(g => Number(g > 0)));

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

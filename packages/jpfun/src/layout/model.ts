/**
 * 横向排版的实现：元素归一化、hook 与刚性合并、撑满，以及默认的弹簧求解算法；接口定义在 types.ts
 * 原理参考 apps/docs/src/content/docs/docs/developer/layout-algorithm.mdx
 * 基本使用: 借助 layoutElement() 构建 LayoutElement[][]，调用 layoutHorizontal() 进行排版
 */
import type {
    HorizontalLayoutHook,
    HorizontalLayoutHookContext,
    HorizontalSolver,
    HorizontalSpringConfig,
    LayoutElement,
    TimeLineEvent,
} from "./types.js";
import { Fraction } from "../fraction.js";
import { Track } from "../lowering/track.js";
import type { TemporalNodeBase } from "../functions/temporal.js";

const DEFAULT_ALPHA = 8;    // 控制无约束时元素的margin; F=alpha*beta:=1
const DEFAULT_MU = 16;
const DEFAULT_CROSS_PUNISH = 32;
const MIN_ALPHA = 1e-6;

/** fixed 的紧排取值（见 HorizontalLayoutHookContext.snug）：求解时锁定为此刻的物理距离（两侧占用之和，见 separation）加上列间隔 */
const SNUG = 2;

/** 元素一侧的弹性余量：时值与 alpha 决定的缺省自然间隙，写入占用不改变它（compact 的行以 alpha 为 0 的配置建元素） */
export function breathOf(el: LayoutElement, side: "L" | "R") {
    return side === "L" ? el.duration_L * el.config.alpha_L : el.duration_R * el.config.alpha_R;
}

/**
 * 元素一侧的占用至少伸到 hard、自然伸展（占用加 margin）至少伸到 natural，margin 随之调整。写入都是取最大，与先后无关：
 * natural 缺省等于 hard，即只加刚性下界，自然间距不变、超出时以它为准（如为别人让出的空间）；墨迹自己要留白时见 padSide
 */
export function reserveSide(el: LayoutElement, side: "L" | "R", hard: number, natural = hard) {
    if (side === "L") {
        const extent = Math.max(el.WL + el.margin_L, natural);
        el.WL = Math.max(el.WL, hard);
        el.margin_L = Math.max(0, extent - el.WL);
    } else {
        const extent = Math.max(el.WR + el.margin_R, natural);
        el.WR = Math.max(el.WR, hard);
        el.margin_R = Math.max(0, extent - el.WR);
    }
}

/**
 * 同一行几条轨在一列一侧的包络：占用取最大；自然伸展是各轨扣去自身弹性余量的伸展取最大、再加上最小的弹性余量，至少是占用。
 * 没有写入时即“占用取最大、余量取最小”；写入只抬高各轨的占用与自然伸展，包络因此只增不减
 */
function envelope(column: readonly LayoutElement[], lane: readonly number[], side: "L" | "R"): [hard: number, natural: number] {
    let hard = -Infinity, base = -Infinity, breath = Infinity;
    for (const r of lane) {
        const el = column[r], b = breathOf(el, side);
        const w = side === "L" ? el.WL : el.WR;
        hard = Math.max(hard, w);
        base = Math.max(base, w + (side === "L" ? el.margin_L : el.margin_R) - b);
        breath = Math.min(breath, b);
    }
    return [hard, Math.max(hard, base + breath)];
}

/**
 * 相邻两列 a、b 的锚点之间至少相距多远：各槽两侧占用之和取最大；natural 时取两侧的自然伸展（占用加 margin），即自然距离。不含 gaps
 * lanes 是同一行里互相避让的几组槽，按包络计（与求解时追加的包络轨相同）
 */
function separation(a: readonly LayoutElement[], b: readonly LayoutElement[], rows: number, natural: boolean, lanes: readonly (readonly number[])[] = []) {
    let d = 0;
    for (let r = 0; r < rows; r++) d = Math.max(d, a[r].WR + b[r].WL + (natural ? a[r].margin_R + b[r].margin_L : 0));
    const k = natural ? 1 : 0;
    for (const lane of lanes) d = Math.max(d, envelope(a, lane, "R")[k] + envelope(b, lane, "L")[k]);
    return d;
}

const MIN_DURATION = 0.01;
const REGULARIZATION_LAMBDA = 1e-8;
const ARMIJO_C1 = 1e-4;
const MAX_LINE_SEARCH_STEPS = 12;

/** 串联刚度，两端均为 0 时取 0 */
const series = (a: number, b: number) => a * b / (a + b) || 0;

/**
 * 原地补齐全部弹簧属性
 *
 * 关系修饰在完整配置上只修改自己声明的属性：
 * beam 缩短 alpha 时不会隐式重算 beta，anchor 增大 mu 时也不会影响其他参数。
 */
export function completeSpringConfig(
    config: HorizontalSpringConfig,
): asserts config is Required<HorizontalSpringConfig> {
    const defaultAlpha = config.alpha_L ?? config.alpha_R ?? DEFAULT_ALPHA;
    config.alpha_L ??= defaultAlpha;
    config.alpha_R ??= defaultAlpha;

    const defaultMu = config.mu_L ?? config.mu_R ?? DEFAULT_MU;
    config.mu_L ??= defaultMu;
    config.mu_R ??= defaultMu;

    // margin 压到 0 时的力 alpha * beta 统一为 1，即力的单位；mu 相对它取值
    config.beta_L ??= 1 / Math.max(config.alpha_L, MIN_ALPHA);
    config.beta_R ??= 1 / Math.max(config.alpha_R, MIN_ALPHA);
}

// 有副作用：确保直接调用时也能消费尚未补齐的配置
export function layoutElement(
    config: HorizontalSpringConfig,
    box: LayoutElement["box"],
    time: TimeLineEvent,
): LayoutElement {
    completeSpringConfig(config);

    // 最小时长限制，与非线性变换（美观）
    const duration = Math.pow(Math.max(time.T.toNumber(), MIN_DURATION), 0.5);

    return {
        config, box, time,
        duration_L: duration,
        duration_R: duration,
        WL: box.anchor,
        WR: box.w - box.anchor,
        margin_L: duration * config.alpha_L,
        margin_R: duration * config.alpha_R,
    };
}

/** 只交给求解算法的追加槽：两侧占用 WL、WR，自然伸展 NL、NR；时长取 1，自然间隙就是 alpha。time 沿用所在列的，求解不读它 */
function slack(time: TimeLineEvent, WL: number, WR: number, NL: number, NR: number): LayoutElement {
    const alpha_L = NL - WL, alpha_R = NR - WR;
    return {
        config: { alpha_L, alpha_R, mu_L: DEFAULT_MU, mu_R: DEFAULT_MU, beta_L: 1 / Math.max(alpha_L, MIN_ALPHA), beta_R: 1 / Math.max(alpha_R, MIN_ALPHA) },
        box: { x: 0, w: WL + WR, anchor: WL },
        time,
        duration_L: 1, duration_R: 1,
        WL, WR,
        margin_L: alpha_L, margin_R: alpha_R,
    };
}

/**
 * 补齐列中缺损声部元素的占位工具函数
 * @param columns: 第一维度为列
 */
function fillPlaceholders(columns: LayoutElement[][]): {
    mat: LayoutElement[][]; // 二维矩阵，第一维为列，第二维为行，包含占位元素
    rows: number;           // 行数 不一定等于 colums[0].length，因为可能一个声部有多个
    slots: ReadonlyMap<Track, number>; // 各轨所在的行
} {
    const idOrderMap = new Map<TimeLineEvent["track"], number>();
    let rows = 0;
    for (const col of columns) {
        for (const el of col) {
            // undefined 和 null 都算有效的 id
            if (idOrderMap.has(el.time.track)) continue;
            idOrderMap.set(el.time.track, rows++);
        }
    }

    const mat: LayoutElement[][] = [];

    for (const col of columns) {
        if (col.length === 0) continue;

        const sortedCol = new Array<LayoutElement>(Math.max(rows, col.length));
        mat.push(sortedCol);

        let maxLeft = 0;
        let maxRight = 0;
        let same = rows;
        for (const el of col) {
            if (el.WL > maxLeft) maxLeft = el.WL;
            if (el.WR > maxRight) maxRight = el.WR;
            const rIdx = idOrderMap.get(el.time.track)!;
            if (sortedCol[rIdx]) {
                // 出现了同一行同一时刻的多个元素，则优先时长更大的
                // 重复的元素放到最后，不参与后续的元素比较
                const elExist = sortedCol[rIdx];
                if (el.time.T.compare(elExist.time.T) > 0) {
                    sortedCol[rIdx] = el;
                    sortedCol[same++] = elExist;
                } else {
                    sortedCol[same++] = el;
                }
            } else sortedCol[rIdx] = el;
        }

        // 填充不足的部分（溢出槽数为 same - rows，故 same === col.length 表示主槽已满）
        if (same === col.length) continue;
        const colTime = col[0].time.t;
        for (const rowId of idOrderMap) {
            const rIdx = rowId[1];
            if (!sortedCol[rIdx]) {
                // 保证 margin_L = mexLeft, margin_R = maxRight, 实际宽度为0
                sortedCol[rIdx] = layoutElement({
                    alpha_L: maxLeft,
                    alpha_R: maxRight,
                }, {
                    x: 0, w: 0, anchor: 0
                }, {
                    // 后面不会修改，所以直接引用
                    t: colTime, T: Fraction.ONE, track: rowId[0]
                });
            }
        }
    }
    return { mat, rows, slots: idOrderMap };
}

//==== 物理模拟 ====
/** 弹簧求解参数 */
export interface SpringSolverOptions {
    damping?: number;      // 初始步长系数（默认 1.0，势能未下降时自动回溯）
    maxIter?: number;      // 最大迭代步数（默认 100）
    eps?: number;          // 收敛阈值（默认 1e-2）
    crossPunish?: number;  // 穿墙惩罚
}

/** 默认的横向求解算法 {@link HorizontalSolver}，自定义算法可回退或复用它；options 只在直接调用时传入 */
export function solveSpring(
    mat: LayoutElement[][],
    rows: number,
    X: Float64Array,
    limit: number,
    options: SpringSolverOptions = {},
): boolean {
    const { damping = 1, maxIter = 100, eps = 1e-2, crossPunish = DEFAULT_CROSS_PUNISH } = options;
    const numCols = mat.length;
    // 预排列（仅用前 rows 个元素建立无约束时的位置）
    const row_x = new Float64Array(rows);
    for (let c = 0; c < numCols; c++) {
        let x = 0;
        const col = mat[c];
        for (let r = 0; r < rows; r++) {
            const required_x = row_x[r] + col[r].WL + col[r].margin_L;
            if (required_x > x) x = required_x;
        }
        for (let r = 0; r < rows; r++) {
            row_x[r] = x + col[r].WR + col[r].margin_R;
        }
        X[c] = x;
    }
    let x0 = 0; // 预排列后的总宽度
    for (let r = 0; r < rows; r++) if (row_x[r] > x0) x0 = row_x[r];
    if (x0 <= limit) return true;   // 空间充足，无需迭代
    // 如果预排列就已经超出限制了，则直接等比压缩到限制范围内
    const scale = limit / x0;
    for (let c = 0; c < numCols; c++) X[c] *= scale;

    // 弹簧表按列优先展平，每根弹簧占 4 个连续槽位：[w, m0, kn, kx]
    //   +0 w  : 两端物理宽度之和
    //   +1 m0 : 无约束长度（非负）
    //   +2 kn : 压缩区刚度（m0 === 0 时压缩区为空，置 0 以避免越界时大数相消）
    //   +3 kx : 重叠区（dis < 0）并联叠加的刚度（ks - kn）
    // 列组 c ∈ [0, numCols] 对应第 c-1、c 列之间（c = 0、numCols 分别为左、右墙），每组 rows 根
    const rowStride = rows * 4;
    const springs = new Float64Array((numCols + 1) * rowStride);
    const setSpring = (offset: number, w: number, m0: number, kn: number, ks: number) => {
        const knEff = m0 > 0 ? kn : 0;
        springs[offset] = w;
        springs[offset + 1] = m0;
        springs[offset + 2] = knEff;
        springs[offset + 3] = ks - knEff;
    };
    const rightWallBase = numCols * rowStride;
    for (let r = 0, o = 0; r < rows; r++, o += 4) {
        const first = mat[0][r];
        const last = mat[numCols - 1][r];
        setSpring(o, first.WL, first.margin_L, first.config.beta_L / first.duration_L, first.config.mu_L * crossPunish);
        setSpring(rightWallBase + o, last.WR, last.margin_R, last.config.beta_R / last.duration_R, last.config.mu_R * crossPunish);
    }
    for (let c = 1, o = rowStride; c < numCols; c++) {
        const colL = mat[c - 1];
        const colR = mat[c];
        for (let r = 0; r < rows; r++, o += 4) {
            const el = colL[r];
            const er = colR[r];
            setSpring(o, el.WR + er.WL, el.margin_R + er.margin_L,
                series(el.config.beta_R / el.duration_R, er.config.beta_L / er.duration_L),
                series(el.config.mu_R, er.config.mu_L));
        }
    }

    // 汇总各列合力 F 与各组弹簧总刚度 K，返回总弹性势能
    // 单根弹簧分段线性：压缩量 dl = m0 - dis > 0 时刚度 kn；重叠（dis < 0）后并联一根刚度 kx 的弹簧
    function evaluate(x: Float64Array, F: Float64Array, K: Float64Array): number {
        let energy = 0;
        for (let c = 0, o = 0; c <= numCols; c++) {
            const gap = (c < numCols ? x[c] : limit) - (c > 0 ? x[c - 1] : 0);
            let f = 0;
            let k = 0;
            for (const end = o + rowStride; o < end; o += 4) {
                const dis = gap - springs[o];
                const dl = springs[o + 1] - dis;
                if (dl <= 0) continue;
                const kn = springs[o + 2];
                f += kn * dl;
                k += kn;
                energy += 0.5 * kn * dl * dl;
                if (dis < 0) {
                    const kx = springs[o + 3];
                    f -= kx * dis;
                    k += kx;
                    energy += 0.5 * kx * dis * dis;
                }
            }
            if (c > 0) F[c - 1] -= f;
            if (c < numCols) F[c] = f;
            K[c] = k;
        } return energy;
    }

    // 按局部刚度缩放的最大残余合力，< 1 即收敛：软列（刚度 < 1）相当于按位移 eps 判定
    function residual(F: Float64Array, K: Float64Array): number {
        let res = 0;
        for (let i = 0; i < numCols; i++) {
            const k = K[i] + K[i + 1];
            const r = Math.abs(F[i]) / (k > 0 && k < 1 ? Math.max(eps * k, 1e-12) : eps);
            if (r > res) res = r;
        } return res;
    }

    const F = new Float64Array(numCols);
    const K = new Float64Array(numCols + 1);
    const trialX = new Float64Array(numCols);
    const diagonal = new Float64Array(numCols);
    const dx = new Float64Array(numCols);
    let energy = evaluate(X, F, K);
    let res = residual(F, K);

    // 主物理迭代：三对角牛顿步 + 基于总势能的 Armijo 回溯线搜索
    for (let turn = 0; turn < maxIter && res >= 1; turn++) {
        // H[i,i] = K[i] + K[i+1] + lambda，H[i-1,i] = -K[i]。
        for (let i = 0; i < numCols; i++) {
            const factor = i === 0 ? 0 : K[i] / diagonal[i - 1];
            const pivot = K[i] + K[i + 1] + REGULARIZATION_LAMBDA - factor * K[i];
            if (!(pivot > 0) || !Number.isFinite(pivot)) {
                throw new Error("Horizontal spring stiffness must produce a finite positive definite system");
            }
            diagonal[i] = pivot;
            dx[i] = F[i] + (i === 0 ? 0 : factor * dx[i - 1]);
        }
        dx[numCols - 1] /= diagonal[numCols - 1];
        let dirDeriv = F[numCols - 1] * dx[numCols - 1];   // 牛顿方向上势能的下降率 F·dx
        for (let i = numCols - 2; i >= 0; i--) {
            dx[i] = (dx[i] + K[i + 1] * dx[i + 1]) / diagonal[i];
            dirDeriv += F[i] * dx[i];
        }

        // 牛顿步求出后 F、K 不再需要，直接作为试探点缓冲区；循环结束时其中即为采纳点的值
        let step = damping;
        let accepted = false;
        let nextEnergy = energy;
        for (let ls = 0; ls < MAX_LINE_SEARCH_STEPS; ls++) {
            for (let i = 0; i < numCols; i++) trialX[i] = X[i] + step * dx[i];
            nextEnergy = evaluate(trialX, F, K);
            if (
                nextEnergy <= energy - ARMIJO_C1 * step * dirDeriv ||
                // 接近精确平衡点时势能差可能落入浮点抵消区，此时若势能不升且残差下降则接受
                (nextEnergy <= energy + 1e-12 * Math.max(1, energy) && residual(F, K) < res)
            ) {
                accepted = true;
                break;
            }
            // 用 1D 二次插值估算跨折点后的最优回溯步长，避免高刚度墙边反复折半
            const denom = 2 * (nextEnergy - energy + step * dirDeriv);
            if (denom > 0) {
                const quadStep = (dirDeriv * step * step) / denom;
                step = Math.max(step * 0.02, Math.min(step * 0.5, quadStep));
            } else step *= 0.5;
        }
        if (!accepted && nextEnergy > energy) break;

        X.set(trialX);
        energy = nextEnergy;
        res = residual(F, K);
    }
    return false;
}

/**
 * 区间的墙只碰首末列的真实宽度，墙外没有弹性余量：首列总从墙起排（撑满时末列也贴墙），放得下的区间不会被墙外的余量挤压。
 * 需要改动时才复制首末列，不改调用方的矩阵
 */
function walled(columns: LayoutElement[][], rows: number): LayoutElement[][] {
    const last = columns.length - 1;
    const head = columns[0].slice(0, rows);
    const strip = head.some(el => el.margin_L > 0);
    const tail = columns[last].slice(0, rows).some(el => el.margin_R > 0);
    if (!strip && !tail) return columns;
    const result = columns.slice();
    if (strip) result[0] = head.map(el => el.margin_L > 0 ? { ...el, margin_L: 0 } : el);
    if (tail) result[last] = result[last].slice(0, rows).map(el => el.margin_R > 0 ? { ...el, margin_R: 0 } : el);
    return result;
}

/**
 * 在一段已经归一化的列上排版
 *
 * 三条对调用方成立的契约（锁定的 hook 靠第一条把区间变成刚体）：
 * - 返回时本区间的 fixed 全部置 1；连续固定列在外层合并为一根刚性列，它的物理宽度
 *   **只取首末列**（左取首列 WL，右取末列 WR，首末锚点间的跨度与硬间隔一样不可压缩），
 *   中间列的宽度不参与外层求解，相对位置则原样保留。中间列越出首末列的占用由 layoutHorizontal 在每个 hook 之后投影到首末列。
 * - limit 传 Infinity 表示不压缩，得到的是本区间的自然布局。
 * - X 是区间局部坐标，从 0 开始重排，调用方自行平移。
 *
 * @param columns 当前区间的归一化列矩阵，列数必须等于 X.length；与交给求解算法的一样，可能已追加包络轨与段距轨。墙只碰首末列的实宽（见 walled）
 * @param rows 参与求解的槽数（含追加的轨）；每列超出 rows 的元素不参与求解
 * @param X 当前区间的 anchor 坐标；通常是全行 X 的 subarray。是求解结果
 * @param fixed 当前区间的 gap 是否已经固定，长度必须为 X.length - 1；通常是全行 fixed 的 subarray。fixed[i]==1 表示第 i、i+1 列只能整体移动，
 * 紧排（框架内部的取值）表示按此刻的物理距离（两侧占用之和）锁定，不交给求解算法。既是输入也是输出
 * @param limit 当前区间左右墙之间的可用宽度
 * @param solver 求解算法，只决定自由列
 * @param fillMinRatio 自然宽度至少占可用宽度的比例时才 fill；省略表示不 fill，0 表示无条件 fill。fill 表示是否精确将左右拉到可用宽度，包括宽度不足和弹簧导致的溢出
 * @param gaps 长度为列数 + 1，第 i 项是第 i 列与前一列之间的硬间隔（见 HorizontalLayoutHookContext.separate）；只用区间内部的，首末两项属于区间外
 * @returns
 * - `extra`：撑满状态与剩余可调宽度：`> 0` 表示无挤压撑满时平摊到自由间隙的剩余宽度（`limit - naturalWidth`），`= 0` 表示已撑满但经过压缩或恰好贴合（无剩余宽度可调），`-1` 表示未撑满
 * - `groupOf`：存在固定间隙时，记录每个原始列所属的合并虚拟列下标（两列的虚拟列下标之差即其间的自由间隙数）；无固定间隙时为 `undefined`
 */
export function layoutHorizontalRegion(
    columns: LayoutElement[][],
    rows: number,
    X: Float64Array,
    fixed: Uint8Array,
    limit: number,
    solver: HorizontalSolver,
    fillMinRatio?: number,
    gaps?: Float64Array,
): { extra: number; groupOf?: Uint32Array } {
    if (X.length !== columns.length || fixed.length !== Math.max(0, X.length - 1)) {
        throw new Error("Horizontal region state does not match its columns");
    }
    if (X.length === 0 || rows === 0) return { extra: -1 };
    columns = walled(columns, rows);

    const hasFixed = fixed.some(value => value !== 0);
    let groupOf, offsets;
    const solvedColumns: LayoutElement[][] = hasFixed ? [] : columns;
    let solvedX = X;
    // 每个求解列之前的硬间隔与它自身的刚性跨度；固定区间内部的间隔已由内层求解计入偏移
    const before: number[] = [];
    const spans: number[] = [];

    if (hasFixed) { // 先把连续的固定列合并为虚拟列，求解后再拆开
        groupOf = new Uint32Array(X.length);    // 记录每个列属于哪一组
        offsets = new Float64Array(X.length);   // 记录每个列相对于组首的偏移量
        for (let start = 0; start < X.length;) {
            // 找连续的固定列区间
            let end = start;
            while (end < fixed.length && fixed[end]) end++;
            const groupIndex = solvedColumns.length;
            groupOf[start] = groupIndex;
            offsets[start] = 0;
            // 已锁定的段保持已解的距离（已含其中的间隔）；紧排的段这时才知道最终占用，取物理距离再加上间隔
            for (let i = start + 1; i <= end; i++) {
                groupOf[i] = groupIndex;
                offsets[i] = offsets[i - 1] + (fixed[i - 1] === SNUG
                    ? separation(columns[i - 1], columns[i], rows, false) + (gaps?.[i] ?? 0)
                    : X[i] - X[i - 1]);
            }

            before.push(gaps?.[start] ?? 0);
            spans.push(offsets[end]);
            if (start === end) solvedColumns.push(columns[start]);
            else {
                // 合并为虚拟的一列：左侧（含 box、time 与段距标记）取组首，右侧取组末，跨度与间隔一样不可压缩；虚拟元素不写回
                solvedColumns.push(Array.from({ length: rows }, (_, row): LayoutElement => {
                    const left = columns[start][row];
                    const { config, duration_R, WR, margin_R } = columns[end][row];
                    return {
                        ...left,
                        config: { ...left.config, alpha_R: config.alpha_R, mu_R: config.mu_R, beta_R: config.beta_R },
                        duration_R, WR, margin_R,
                    };
                }));
            }
            start = end + 1;
        }
        solvedX = new Float64Array(solvedColumns.length);
    }

    // 刚性组的跨度与硬间隔都不可压缩：求解器只解弹性坐标 Y = X - G（G 为此前各组跨度与间隔的前缀和），解完原样加回
    const n = solvedColumns.length;
    const G = new Float64Array(n);
    for (let v = 1; v < n; v++) G[v] = G[v - 1] + (hasFixed ? spans[v - 1] + before[v] : gaps?.[v] ?? 0);
    const hard = G[n - 1] + (hasFixed ? spans[n - 1] : 0);
    const hasRoom = solver(solvedColumns, rows, solvedX, Math.max(0, limit - hard));
    fixed.fill(1);
    // 列序是时间序：过度挤压时求解器给出的逆序截平为重合，弹性距离因而非负
    for (let v = 1; v < n; v++) if (solvedX[v] < solvedX[v - 1]) solvedX[v] = solvedX[v - 1];

    let extra = -1;
    if (fillMinRatio !== void 0) {
        let leftWidth = 0;
        let rightWidth = 0;
        for (let row = 0; row < rows; row++) {
            leftWidth = Math.max(leftWidth, solvedColumns[0][row].WL);
            rightWidth = Math.max(rightWidth, solvedColumns[n - 1][row].WR);
        }
        const origin = solvedX[0];
        const span = solvedX[n - 1] - origin;
        const naturalWidth = leftWidth + span + hard + rightWidth;
        if (!hasRoom || naturalWidth >= limit * fillMinRatio) {
            // 首尾贴墙：余量平均分到自由间隙；不足时自由间隙按比例收缩，列序不反转
            const spare = limit - naturalWidth;
            const scale = spare < 0 && span > 0 ? Math.max(0, 1 + spare / span) : 1;
            const step = spare > 0 && n > 1 ? spare / (n - 1) : 0;
            for (let i = 0; i < n; i++) solvedX[i] = leftWidth + (solvedX[i] - origin) * scale + step * i;
            if (n > 1 || Math.abs(spare) <= 1e-6) extra = hasRoom && n > 1 && spare > 0 ? spare : 0;
        }
    }
    if (hard) for (let v = 1; v < n; v++) solvedX[v] += G[v];

    if (hasFixed) { // 把虚拟列的求解结果写回原始列
        for (let i = 0; i < X.length; i++) X[i] = solvedX[groupOf![i]] + offsets![i];
    }
    return { extra, groupOf };
}

/** 一个横向布局 hook 的登记：列闭区间，source 是记下墨迹的附件（缺省不记），locks 见 LineView.registerHorizontalLayoutHook */
export interface HorizontalHookEntry {
    readonly start: number;
    readonly end: number;
    readonly hook: HorizontalLayoutHook;
    readonly source?: object | null;
    readonly locks?: boolean;
}

export interface HorizontalLayoutOptions {
    solver?: HorizontalSolver; // 求解算法，默认弹簧
    /** 列闭区间上的横向布局，求解前执行，顺序见 LineView.registerHorizontalLayoutHook */
    hooks?: readonly HorizontalHookEntry[];
    fillMinRatio?: number; // 见 layoutHorizontalRegion
    rowOf?: (track: Track) => Track; // 轨道所在的行，缺省各轨各成一行；同一行的轨互相避让
}

/** hook 记在元素一侧的墨迹：只记在画它的真实锚点上，读者按锚点间的距离投影，不随刚性区间转记 */
interface Ink {
    readonly source: object;
    readonly side: "L" | "R";
    readonly extent: number;
}

/**
 * 纯扁平化物理排版解算入口
 *
 * @param columns 二维数组，第一维为列，第二维为行，元素包含物理属性和状态属性
 * @param limit 宽度约束
 * @returns 解算并补齐占位后的二维矩阵（所有盒子的 `box.x` 已就地更新），同时在返回数组上附带 {@link layoutHorizontalRegion} 返回的 `extra` 与 `groupOf`，
 * hook 返回的收尾函数 `finish`（由调用方在横向全部完成后执行），以及与左右墙的间隔 `walls`
 */
export function layoutHorizontal(
    columns: LayoutElement[][],
    limit: number,
    { solver = solveSpring, hooks = [], fillMinRatio, rowOf }: HorizontalLayoutOptions = {},
): LayoutElement[][] & { extra: number; groupOf?: Uint32Array; finish: (() => void)[]; walls: { left: number; right: number } } {
    const { mat, rows, slots } = fillPlaceholders(columns);
    const X = new Float64Array(mat.length);
    /** 各段：0 自由，1 已锁定，SNUG 紧排 */
    const fixed = new Uint8Array(Math.max(0, mat.length - 1));
    /** 各列之前的硬间隔，首末两项是与左右墙的间隔 */
    const gaps = new Float64Array(mat.length + 1);
    // 同一行的几条轨互相避让：每次求解时为它们追加一条包络轨，各列取这几条轨左右占用的最大值与自然间隙的最小值，
    // 不同轨的元素之间因而也留出间隙。各轨元素自身的占用与弹簧不变，hook 读写的仍是它们，占位元素也不重复计宽
    const lanes: number[][] = [];
    if (rowOf && rows > 1) {
        const byRow = new Map<Track, number[]>();
        for (const [track, slot] of slots) {
            const row = rowOf(track), lane = byRow.get(row);
            if (!lane) byRow.set(row, [slot]);
            else if (lane.push(slot) === 2) lanes.push(lane);
        }
    }
    /** 各段锚点距离的下界（含间隔）：实宽与自然距离；首次加宽时才建 */
    let spans: { hard: Float64Array; natural: Float64Array } | undefined;
    /** 由首末边界代表、不再投影的锁定块内部各列（见 HorizontalLayoutHookContext.lock）；首次代表时才建 */
    let represented: Uint8Array | undefined;
    let inks: Map<LayoutElement, Ink[]> | undefined;
    let locked = false;
    let entry!: HorizontalHookEntry;

    /** 列中目标的元素：轨取它的槽，节点先查所在轨的主槽，同列同轨多元素时再扫溢出槽 */
    const element = (column: number, target: TemporalNodeBase | Track) => {
        const col = mat[column], isTrack = target instanceof Track;
        const slot = slots.get(isTrack ? target : target.track);
        if (slot === void 0) return void 0;
        if (isTrack || col[slot].time === target) return col[slot];
        for (let i = rows; i < col.length; i++) if (col[i].time === target) return col[i];
    };
    /** 段距在本次求解里还要兑现的部分：扣去求解时另加的列间隔；已锁定的不再读取，紧排的只兑现实宽 */
    const owed = (c: number): [hard: number, natural: number] => {
        if (!spans || fixed[c] === 1) return [0, 0];
        const gap = gaps[c + 1], hard = Math.max(0, spans.hard[c] - gap);
        return [hard, fixed[c] === SNUG ? hard : Math.max(hard, spans.natural[c] - gap)];
    };
    const distance = (c: number, natural = false) => {
        if (fixed[c] === 1) return X[c + 1] - X[c];
        const elastic = natural && fixed[c] !== SNUG;
        const span = spans ? (elastic ? spans.natural : spans.hard)[c] : 0;
        return Math.max(span, gaps[c + 1] + separation(mat[c], mat[c + 1], rows, elastic, lanes));
    };
    /**
     * 在列闭区间上求解，求解算法只决定自由列。追加的槽只参与求解，hook 读写的仍是各轨的元素：
     * 同一行的几条轨各追加一条包络轨；有段距要兑现时再追加一条段距轨，每段的实宽是后一列的左侧占用、其余到自然距离为弹性余量
     */
    const region = (start: number, end: number, width: number, ratio?: number) => {
        const columns = start === 0 && end === mat.length - 1 ? mat : mat.slice(start, end + 1);
        let spanned = false;
        for (let c = start; spans && c < end && !spanned; c++) spanned = owed(c)[1] > 0;
        const augmented = !lanes.length && !spanned ? columns : columns.map((col, i) => {
            const slots = col.slice(0, rows);
            const { time } = col[0];
            for (const lane of lanes) {
                const [WL, NL] = envelope(col, lane, "L");
                const [WR, NR] = envelope(col, lane, "R");
                slots.push(slack(time, WL, WR, NL, NR));
            }
            if (spanned) {
                const [hard, natural] = i ? owed(start + i - 1) : [0, 0];
                slots.push(slack(time, hard, 0, natural, 0));
            }
            return slots;
        });
        return layoutHorizontalRegion(
            augmented, rows + lanes.length + (spanned ? 1 : 0),
            X.subarray(start, end + 1), fixed.subarray(start, end), width, solver, ratio, gaps.subarray(start, end + 2),
        );
    };
    /**
     * 锁定区间是刚体，外层只读首末列（见 layoutHorizontalRegion）：每个 hook 之后，把它碰到的锁定区间里越出首（末）列的占用连同各自的弹性余量
     * 按已解的距离投影到首（末）列，锁后写进内侧的占用（推迟的跨入者、之后的 hook）因此照样推开区间外的邻居。没越出的列的余量只对内侧的邻居；
     * 一侧没有占用的列与由边界代表的列不投影
     */
    const project = (start: number, end: number) => {
        while (start > 0 && fixed[start - 1] === 1) start--;
        while (end < fixed.length && fixed[end] === 1) end++;
        for (let a = start, b; a < end; a = b) {
            for (b = a; b < end && fixed[b] === 1; b++);
            if (b === a) {
                b++;
                continue;
            }
            for (let r = 0; r < rows; r++) for (let c = a; c <= b; c++) {
                if (represented?.[c]) continue;
                const el = mat[c][r], dl = X[c] - X[a], dr = X[b] - X[c];
                if (el.WL > Math.max(0, dl)) reserveSide(mat[a][r], "L", el.WL - dl, el.WL + el.margin_L - dl);
                if (el.WR > Math.max(0, dr)) reserveSide(mat[b][r], "R", el.WR - dr, el.WR + el.margin_R - dr);
            }
        }
    };

    /** 各 hook 共用一份上下文，start、end 随正在执行的 hook 更新 */
    const context = {
        start: 0,
        end: 0,
        edge(column, side, target, measure) {
            const extent = (el: LayoutElement) => measure === "breath" ? breathOf(el, side)
                : side === "L" ? el.WL + (measure ? el.margin_L : 0) : el.WR + (measure ? el.margin_R : 0);
            if (target) {
                const el = element(column, target);
                return el ? extent(el) : 0;
            }
            let reach = -Infinity;
            for (let r = 0; r < rows; r++) reach = Math.max(reach, extent(mat[column][r]));
            return reach;
        },
        distance,
        gap: column => gaps[column],
        mode: c => fixed[c] === 1 ? "locked" : fixed[c] === SNUG ? "snug" : "free",
        reserve(column, target, side, hard, natural) {
            const el = element(column, target);
            if (el) reserveSide(el, side, hard, natural);
        },
        widen(c, hard, natural = hard) {
            if (fixed[c] === 1 || Math.max(hard, natural) <= 0) return;
            spans ??= { hard: new Float64Array(fixed.length), natural: new Float64Array(fixed.length) };
            spans.hard[c] = Math.max(spans.hard[c], hard);
            spans.natural[c] = Math.max(spans.natural[c], natural, hard);
        },
        separate(column, gap) {
            gaps[column] = Math.max(gaps[column], gap);
        },
        snug(c) {
            if (!fixed[c]) fixed[c] = SNUG;
        },
        lock(width, fillMinRatio, represent) {
            const { start, end, locks } = entry;
            if (!locks) throw new Error("Only locking horizontal layout hooks may lock their range");
            // 已解的区间只能整体移动：与它部分交叉的求解会改写它锁定的距离
            if (fixed[start - 1] === 1 || fixed[end] === 1) throw new Error("Horizontal layout regions must nest or be disjoint");
            region(start, end, width, fillMinRatio);
            locked = true;
            const offsets = new Float64Array(end - start + 1);
            for (let c = start; c <= end; c++) offsets[c - start] = X[c] - X[start];
            if (represent) {
                const [first, last] = represent(offsets);
                const base = X[start];
                X[start] = base + first;
                X[end] = base + last;
                offsets[end - start] = last - first;
                for (let c = start + 1; c < end; c++) offsets[c - start] -= first;
                (represented ??= new Uint8Array(mat.length)).fill(1, start + 1, end);
            }
            return offsets;
        },
        ink(column, node, side, extent) {
            const { source } = entry;
            const el = source && element(column, node);
            if (!el) return;
            const list = (inks ??= new Map()).get(el);
            if (list) list.push({ source, side, extent });
            else inks.set(el, [{ source, side, extent }]);
        },
        inkOf(column, node, side, scope) {
            const el = inks && element(column, node);
            let extent = -Infinity;
            for (const ink of el && inks?.get(el) || []) if (ink.side === side && scope.has(ink.source)) extent = Math.max(extent, ink.extent);
            return extent;
        },
    } satisfies HorizontalLayoutHookContext;

    // 见 LineView.registerHorizontalLayoutHook：跨入锁定区间的 hook 推迟到它的末列；末列相同时首列靠右的先、原区间短的先，原区间相同按登记顺序
    let ordered = hooks;
    if (hooks.length > 1) {
        let deferred: Map<HorizontalHookEntry, number> | undefined;
        for (const l of hooks) if (l.locks && l.start < l.end) for (const h of hooks) {
            if (!h.locks && h.start < l.start && l.start <= h.end && h.end < l.end) (deferred ??= new Map()).set(h, Math.max(deferred.get(h) ?? 0, l.end));
        }
        const due = (h: HorizontalHookEntry) => deferred?.get(h) ?? h.end;
        ordered = [...hooks].sort((a, b) => due(a) - due(b) || b.start - a.start || a.end - b.end);
    }
    const finish: (() => void)[] = [];
    for (entry of ordered) {
        if (entry.start < 0 || entry.end < entry.start || entry.end >= mat.length) {
            throw new Error("Horizontal layout registration references invalid columns");
        }
        context.start = entry.start;
        context.end = entry.end;
        const then = entry.hook(context);
        if (locked) project(entry.start, entry.end);
        if (typeof then === "function") finish.push(then);
    }
    // 与左右墙的间隔等于把墙向内移；放不下时压缩到零宽，列序不反转
    const left = gaps[0], right = gaps[mat.length];
    const result = region(0, mat.length - 1, Math.max(0, limit - left - right), fillMinRatio);
    if (left) for (let c = 0; c < X.length; c++) X[c] += left;

    // 坐标写回
    for (let c = 0; c < mat.length; c++) {
        for (const el of mat[c]) el.box.x = X[c] - el.box.anchor;
    }
    return Object.assign(mat, result, { finish, walls: { left, right } });
}
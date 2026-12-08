/**
 * 基于弹簧的有时长物体排版模型 原理参考 apps/docs/src/content/docs/docs/developer/layout-algorithm.mdx
 * 基本使用: 借助 layoutElement() 构建 LayoutElement[][]，调用 layout() 函数进行排版
 */
import type { HorizontalSpringConfig, LayoutBox, TimeLineEvent } from "./types.js";
import { Fraction } from "../fraction.js";

const DEFAULT_F = 1.0;  // 多大力让一行的 margin 全变为 0
const DEFAULT_ALPHA = 8;    // 控制无约束时元素的margin
const DEFAULT_MU = 16;
const DEFAULT_CROSS_PUNISH = 32;
const MIN_ALPHA = 1e-6;

type _LayoutBox = Pick<LayoutBox, 'w' | 'x' | 'anchor'>;
export interface LayoutElement {
    config: Required<HorizontalSpringConfig>;
    box: _LayoutBox;
    time: TimeLineEvent;
    duration_L: number; // 左右边界分别保留时长，刚性合并时可继承首尾元素
    duration_R: number; // 之所以有左右是因为合并列的时候最左边和最右边来自不同的元素
    // 求解器内部使用的状态属性
    WL: number;     // 左物理宽度
    WR: number;     // 右物理宽度
    margin_L: number;   // 无约束弹簧长度 要求非负
    margin_R: number;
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
    F: number = DEFAULT_F,
): asserts config is Required<HorizontalSpringConfig> {
    const defaultAlpha = config.alpha_L ?? config.alpha_R ?? DEFAULT_ALPHA;
    config.alpha_L ??= defaultAlpha;
    config.alpha_R ??= defaultAlpha;

    const defaultMu = config.mu_L ?? config.mu_R ?? DEFAULT_MU;
    config.mu_L ??= defaultMu;
    config.mu_R ??= defaultMu;

    config.beta_L ??= F / Math.max(config.alpha_L, MIN_ALPHA);
    config.beta_R ??= F / Math.max(config.alpha_R, MIN_ALPHA);
}

// 有副作用：确保直接调用时也能消费尚未补齐的配置
export function layoutElement(
    config: HorizontalSpringConfig,
    box: _LayoutBox,
    time: TimeLineEvent,
    F: number = DEFAULT_F,
): LayoutElement {
    completeSpringConfig(config, F);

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

/**
 * 补齐列中缺损声部元素的占位工具函数
 * @param columns: 第一维度为列
 */
function fillPlaceholders(columns: LayoutElement[][], F: number = DEFAULT_F): {
    mat: LayoutElement[][]; // 二维矩阵，第一维为列，第二维为行，包含占位元素
    rows: number;           // 行数 不一定等于 colums[0].length，因为可能一个声部有多个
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

        // 填充不足的部分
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
                }, F);
            }
        }
    } return { mat, rows };
}

//==== 物理模拟 ====
/**
 * 求解器运行参数
 */
export interface SolverOptions {
    damping?: number;      // 初始步长系数（默认 1.0，势能未下降时自动回溯）
    maxIter?: number;      // 最大迭代步数（默认 100）
    eps?: number;          // 收敛阈值（默认 1e-2）
    crossPunish?: number;  // 穿墙惩罚
    globalC?: number;      // 全局临界力常数 C（默认 1.0）
}

function normalizeSolverOptions(options: SolverOptions): Required<SolverOptions> {
    return {
        damping: options.damping ?? 1,
        maxIter: options.maxIter ?? 100,
        eps: options.eps ?? 1e-2,
        crossPunish: options.crossPunish ?? DEFAULT_CROSS_PUNISH,
        globalC: options.globalC ?? DEFAULT_F,
    };
}

export interface HorizontalLayoutHookContext {
    readonly columns: LayoutElement[][]; // 完整归一化矩阵，用于查看区间外邻居
    readonly rows: number;               // fillPlaceholders 得到的 Track 行数
    readonly start: number;
    readonly end: number;
    readonly X: Float64Array;             // 全行列坐标
    readonly fixed: Uint8Array;
    readonly options: Required<SolverOptions>;
}

export type HorizontalLayoutHook = (context: HorizontalLayoutHookContext) => void;

export interface HorizontalLayoutHookEntry {
    readonly start: number;
    readonly end: number;
    readonly hook: HorizontalLayoutHook;
}

/** 不处理 fixed 和写回，只求一组普通列的 anchor 坐标；返回自然布局是否有余量 */
function solveHorizontal(
    mat: LayoutElement[][],
    rows: number,
    X: Float64Array,
    limit: number,
    options: Required<SolverOptions>,
): boolean {
    const { damping, maxIter, eps, crossPunish } = options;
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
 * 在一段已经归一化的列上排版
 *
 * 三条对调用方成立的契约（`@head` 正是靠第一条声明“本段在外层链上等效于多宽”）：
 * - 返回时本区间的 fixed 全部置 1；连续固定列在外层合并为一根刚性列，它的物理宽度
 *   **只取首末列**（`WL = 首列.WL`，`WR = X[末] - X[首] + 末列.WR`），中间列的宽度不参与
 *   外层求解，相对位置则原样保留。
 * - limit 传 Infinity 表示不压缩，得到的是本区间的自然布局。
 * - X 是区间局部坐标，从 0 开始重排，调用方自行平移。
 *
 * @param columns 当前区间的归一化列矩阵，列数必须等于 X.length
 * @param rows fillPlaceholders 得到的 Track 数；每列超出 rows 的元素不参与求解
 * @param X 当前区间的 anchor 坐标；通常是全行 X 的 subarray。是求解结果
 * @param fixed 当前区间的 gap 是否已经固定，长度必须为 X.length - 1；通常是全行 fixed 的 subarray。fixed[i]==1 表示第 i、i+1 列只能整体移动。既是输入也是输出
 * @param limit 当前区间左右墙之间的可用宽度
 * @param options 已补齐默认值的求解参数
 * @param fillMinRatio 自然宽度至少占可用宽度的比例时才 fill；省略表示不 fill，0 表示无条件 fill。fill 表示是否精确将左右拉到可用宽度，包括宽度不足和弹簧导致的溢出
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
    options: Required<SolverOptions>,
    fillMinRatio?: number,
): { extra: number; groupOf?: Uint32Array } {
    if (X.length !== columns.length || fixed.length !== Math.max(0, X.length - 1)) {
        throw new Error("Horizontal region state does not match its columns");
    }
    if (X.length === 0 || rows === 0) return { extra: -1 };

    const hasFixed = fixed.some(value => value !== 0);
    let groupOf, offsets;
    let solvedColumns = columns;
    let solvedX = X;

    if (hasFixed) { // 先把连续的固定列合并为虚拟列，求解后再拆开
        groupOf = new Uint32Array(X.length);    // 记录每个列属于哪一组
        offsets = new Float64Array(X.length);   // 记录每个列相对于组首的偏移量
        solvedColumns = [];
        for (let start = 0; start < X.length;) {
            // 找连续的固定列区间
            let end = start;
            while (end < fixed.length && fixed[end]) end++;
            const groupIndex = solvedColumns.length;
            for (let i = start; i <= end; i++) {
                groupOf[i] = groupIndex;
                offsets[i] = X[i] - X[start];
            }

            if (start === end) solvedColumns.push(columns[start]);
            else {
                const span = X[end] - X[start];
                // 合并为虚拟的一列
                solvedColumns.push(Array.from({ length: rows }, (_, row): LayoutElement => {
                    const left = columns[start][row];
                    const right = columns[end][row];
                    return {
                        config: {
                            alpha_L: left.config.alpha_L,
                            alpha_R: right.config.alpha_R,
                            mu_L: left.config.mu_L,
                            mu_R: right.config.mu_R,
                            beta_L: left.config.beta_L,
                            beta_R: right.config.beta_R,
                        },
                        box: left.box,  // 虚拟元素不写回，仅用于满足 LayoutElement，算法不会读取
                        time: left.time,
                        duration_L: left.duration_L,
                        duration_R: right.duration_R,
                        WL: left.WL,
                        WR: span + right.WR,
                        margin_L: left.margin_L,
                        margin_R: right.margin_R,
                    };
                }));
            }
            start = end + 1;
        }
        solvedX = new Float64Array(solvedColumns.length);
    }

    const hasRoom = solveHorizontal(solvedColumns, rows, solvedX, limit, options);
    fixed.fill(1);

    let extra = -1;
    if (fillMinRatio !== void 0) {
        let leftWidth = 0;
        let rightWidth = 0;
        for (let row = 0; row < rows; row++) {
            leftWidth = Math.max(leftWidth, solvedColumns[0][row].WL);
            rightWidth = Math.max(rightWidth, solvedColumns[solvedColumns.length - 1][row].WR);
        }
        const naturalWidth = solvedX[solvedX.length - 1] + rightWidth - solvedX[0] + leftWidth;
        if (!hasRoom || naturalWidth >= limit * fillMinRatio) {
            // 让首尾贴墙，并把余量平均分到自由间隙
            const shift = leftWidth - solvedX[0];
            const spare = limit - naturalWidth;
            for (let i = 0; i < solvedX.length; i++) {
                solvedX[i] += shift + (solvedX.length > 1
                    ? spare * i / (solvedX.length - 1)
                    : 0);
            }
            if (solvedX.length > 1 || Math.abs(spare) <= 1e-6) {
                extra = hasRoom && solvedX.length > 1 && spare > 0 ? spare : 0;
            }
        }
    }

    if (hasFixed) { // 把虚拟列的求解结果写回原始列
        for (let i = 0; i < X.length; i++) X[i] = solvedX[groupOf![i]] + offsets![i];
    }
    return { extra, groupOf };
}

/**
 * 纯扁平化物理排版解算入口
 *
 * @param columns 二维数组，第一维为列，第二维为行，元素包含物理属性和状态属性
 * @param limit 宽度约束
 * @param options 排版物理配置
 * @returns 解算并补齐占位后的二维矩阵（所有盒子的 `box.x` 已就地更新），同时在返回数组上附带 {@link layoutHorizontalRegion} 返回的 `extra` 与 `groupOf`
 */
export function layoutHorizontal(
    columns: LayoutElement[][],
    limit: number,
    options: SolverOptions = {},
    horizontalLayoutHooks: readonly HorizontalLayoutHookEntry[] = [],
    fillMinRatio?: number,
): LayoutElement[][] & { extra: number; groupOf?: Uint32Array } {
    const normalizedOptions = normalizeSolverOptions(options);
    const { mat, rows } = fillPlaceholders(columns, normalizedOptions.globalC);
    const X = new Float64Array(mat.length);
    const fixed = new Uint8Array(Math.max(0, mat.length - 1));

    const ordered = horizontalLayoutHooks.length > 1
        ? [...horizontalLayoutHooks].sort((a, b) => (a.end - a.start) - (b.end - b.start))
        : horizontalLayoutHooks;
    for (const { start, end, hook } of ordered) {
        if (start < 0 || end < start || end >= mat.length) {
            throw new Error("Horizontal layout registration references invalid columns");
        }
        hook({
            columns: mat, rows,
            start, end,
            X, fixed,
            options: normalizedOptions,
        });
    }
    const region = layoutHorizontalRegion(mat, rows, X, fixed, limit, normalizedOptions, fillMinRatio);

    // 坐标写回
    for (let c = 0; c < mat.length; c++) {
        for (const el of mat[c]) el.box.x = X[c] - el.box.anchor;
    }
    return Object.assign(mat, region);
}
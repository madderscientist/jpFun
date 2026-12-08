export interface LineBreakOptions {
    /** 首行起算左边界（含首行声部名/花括号时的整体起点）；省略时按段自身边界计算 */
    readonly originLeft?: number;
    /** 续行额外占用的固定前缀宽（如重复声部名或花括号） */
    readonly continuationPrefix?: number;
    /** 单行最多合并的段数，默认 16 */
    readonly maxSegments?: number;
}

/** 给定自然排版测得的连续段边界与版心宽，返回最优断行点（0-based，表示在该段之后换行） */
export function chooseLineBreaks(
    segments: readonly { readonly left: number; readonly right: number }[],
    contentWidth: number,
    { originLeft, continuationPrefix = 0, maxSegments = 16 }: LineBreakOptions = {},
): number[] {
    const n = segments.length;
    if (n <= 1) return [];
    // 目标宽略高于版心以利用弹簧轻度压缩，超宽上限防止过度拥挤
    const target = contentWidth * 1.03, limit = contentWidth * 1.25;
    const window = Number.isFinite(maxSegments) ? Math.max(1, Math.trunc(maxSegments)) : n;
    // bestCost[end] / bestPrev[end] 记录排完前 end 段的最小累计失衡与最后一行起点
    const bestCost = new Float64Array(n + 1), bestPrev = new Int32Array(n + 1);

    for (let end = 1; end <= n; end++) {
        let left = Infinity, right = -Infinity, pickCost = Infinity, pickPrev = -1, singleCost = Infinity;
        // 从右向左扩展 [start, end)，滚动维护区间包络以省去内层重扫
        for (let start = end - 1; start >= Math.max(0, end - window); start--) {
            if (segments[start].left < left) left = segments[start].left;
            if (segments[start].right > right) right = segments[start].right;
            // 首行可从 originLeft 起算，续行叠加固定前缀宽；空段（±Infinity）按 0 宽计
            const width = start === 0 && originLeft !== undefined
                ? (Number.isFinite(right) ? Math.max(0, right - originLeft) : 0)
                : (Number.isFinite(left) && Number.isFinite(right) ? Math.max(0, right - left) : 0)
                    + (start > 0 ? continuationPrefix : 0);
            const diff = width - target;
            // 欠填行（< contentWidth）加权 4 倍，避免出现过稀疏的短行
            const cost = bestCost[start] + diff * diff * (width < contentWidth ? 4 : 1);
            if (start === end - 1) singleCost = cost;
            if (width <= limit && (pickPrev < 0 || cost < pickCost)) { pickCost = cost; pickPrev = start; }
        }
        // 所有候选均超限时兜底让单段独占一行
        bestCost[end] = pickPrev >= 0 ? pickCost : singleCost;
        bestPrev[end] = pickPrev >= 0 ? pickPrev : end - 1;
    }

    // 沿 bestPrev 反向回溯得到升序断点（每行起点 start 对应在 start - 1 段后换行）
    const breaks: number[] = [];
    for (let end = n; bestPrev[end] > 0; end = bestPrev[end]) breaks.push(bestPrev[end] - 1);
    return breaks.reverse();
}

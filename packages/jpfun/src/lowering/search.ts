import { Diagnostic } from "../diagnostic.js";
import type { ASTFunctionNode, FunctionArgs } from "../functions/ASTtypes.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { LoweringContext, TimeColumn } from "./loweringContext.js";

/** 按书写顺序收集位置参数，不足 minCount 时从前文补齐，仍不足时由调用方诊断 */
export function endpointLabels(args: FunctionArgs, candidates: readonly (ASTFunctionNode | null)[], minCount = 2) {
    const labels: ASTFunctionNode[] = [];
    for (const [key, value] of args) {
        if (typeof key === "number") labels.push(value as ASTFunctionNode);
    }
    for (let i = candidates.length - 1; labels.length < minCount && i >= 0; i--) {
        const node = candidates[i];
        if (node && !labels.includes(node)) labels.unshift(node);
    }
    return labels;
}

/** 按标签顺序取起点首事件、终点末事件的可见宿主 */
export function resolveVisualEndpoints(
    ctx: LoweringContext, relation: ASTFunctionNode & { from: ASTFunctionNode; to: ASTFunctionNode },
): [TemporalNodeBase, TemporalNodeBase] | undefined {
    const from = ctx.getTemporalNodes(relation.from)[0]?.rootHost;
    const to = ctx.getTemporalNodes(relation.to).at(-1)?.rootHost;
    if (from?.visual && to?.visual) return [from, to];
    ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint(relation.callName, relation.sourceSpan));
}

/** 有序时间线上第一个不满足 before 的位置 */
export function boundaryIndex<T>(points: readonly T[], before: (point: T) => boolean): number {
    let low = 0;
    let high = points.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (before(points[middle])) low = middle + 1;
        else high = middle;
    } return low;
}

/** 同刻可以有多列，二分定位到首列后按对象身份找宿主 */
export function hostColumnIndex(columns: readonly TimeColumn[], host: TemporalNodeBase) {
    const first = boundaryIndex(columns, column => column.t.compare(host.t) < 0);
    for (let i = first; i < columns.length && columns[i].t.equals(host.t); i++) {
        if (columns[i].includes(host)) return i;
    }
}

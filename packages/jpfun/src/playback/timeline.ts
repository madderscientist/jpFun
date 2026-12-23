import { ErrorDiagnostic } from "../diagnostic.js";
import type { Fraction } from "../fraction.js";
import type { SourceSpan } from "../parser/types.js";

export interface TimePoint<T> {
    readonly at: Fraction;
    readonly value: T;
}

export function checkWriteTime(at: Fraction, span: SourceSpan, start?: Fraction) {
    if (at.compare(0) < 0 || (start && at.compare(start) < 0) || !Number.isFinite(at.toNumber())) {
        throw new ErrorDiagnostic("E_STATE_TIME", "写入位置须为非负有限值且不早于当前位置", span);
    }
    return at;
}

/** 一条属性时间线。各段的取值算法由写入者决定 */
export class Timeline<Point extends { readonly at: Fraction }> {
    private readonly data: Point[] = [];

    get points(): readonly Point[] { return this.data; }

    at(time: Fraction): Point | undefined {
        if (!this.data.length) return;
        return this.data[nextIndex(this.data, time) - 1];
    }

    set(point: Point) {
        // 截断旧编辑预写的折点和保持值，每个点至多出栈一次
        const points = this.data;
        while (points.length && points[points.length - 1].at.compare(point.at) >= 0) points.pop();
        points.push({ ...point, at: point.at.clone() });
    }

    /** 分叉初值只填充子轨第一次写入之前的空白，保留已预写的点 */
    start(point: Point) {
        const first = this.data[0];
        if (!first || first.at.compare(point.at) > 0) this.data.unshift({ ...point, at: point.at.clone() });
    }
}

/** 严格晚于 time 的第一个折点 */
export function nextIndex(points: readonly { at: Fraction }[], time: Fraction) {
    // 顺序读谱时通常已到最后一段
    const last = points[points.length - 1];
    if (!last || last.at.compare(time) <= 0) return points.length;
    return boundaryIndex(points, point => point.at.compare(time) <= 0);
}

/** 有序时间线上第一个不满足 before 的位置 */
export function boundaryIndex<T>(points: readonly T[], before: (point: T) => boolean): number {
    let low = 0;
    let high = points.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (before(points[middle])) low = middle + 1;
        else high = middle;
    }
    return low;
}

/** 查询目标位置已经生效的最后一段 */
export function stepAt<T>(points: readonly T[], reached: (point: T) => boolean): T | undefined {
    return points[boundaryIndex(points, reached) - 1];
}

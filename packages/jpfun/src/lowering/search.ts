import type { TemporalNodeBase } from "../functions/temporal.js";
import type { TimeColumn } from "./loweringContext.js";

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

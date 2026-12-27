/** 有序序列中第一个不满足 before 的位置 */
export function boundaryIndex<T>(items: readonly T[], before: (item: T) => boolean) {
    let lo = 0, hi = items.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (before(items[mid])) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

export function groupFor<K, T>(groups: Map<K, T[]>, key: K): T[] {
    let group = groups.get(key);
    if (!group) {
        group = [];
        groups.set(key, group);
    }
    return group;
}

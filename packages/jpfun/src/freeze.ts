/** 递归冻结本包自有的默认数据（函数与符号定义、注册表），使它们不能跨编译被改写；已冻结的对象及其内部不再进入 */
export function deepFreeze<T>(value: T): T {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    }
    return value;
}

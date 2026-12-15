import { functionAddonKey, type TemporalNodeBase } from "jpfun";

/** 记谱时值：基本时值 2^log 个四分音符（2 为全音符，-1 为八分音符），再加附点 */
export interface Duration {
    log: number;
    dots: number;
}

const DIV = functionAddonKey("div");
const DOT = functionAddonKey("dot");

/**
 * 简谱的书写时值就是五线谱的书写时值：四分音符为基，每条减时线减半，附点照常；连音只缩放实际时值。
 * 复合体的修饰在 lowering 时已提升到最外层，因此读列上的节点自身
 */
export function writtenValue({ addon }: TemporalNodeBase): number {
    return 2 ** -(Number(addon?.[DIV]) || 0) * (2 - 2 ** -(Number(addon?.[DOT]) || 0));
}

/** 能否写成单个带附点的音符；书写时值都是二进分数，浮点运算是精确的 */
function notate(value: number, maxDots = 3): Duration | undefined {
    for (let dots = 0; dots <= maxDots; dots++) {
        const log = Math.log2(value / (2 - 2 ** -dots));
        if (Number.isInteger(log) && log <= 2 && log >= -6) return { log, dots };
    }
}

/**
 * 把一个音的各段书写时值合并成尽量少的音符：joined(i) 为真时第 i 段可以并入前一段，取能写成单个音符的最长前缀，其余用延音线相连
 * 单段总能写出（它本身就是简谱的一个书写时值），除非超出全音符到六十四分音符的范围，此时近似
 */
export function partition(values: readonly number[], joined: (index: number) => boolean) {
    const runs: { start: number; end: number; duration: Duration }[] = [];
    for (let start = 0; start < values.length;) {
        let end = start + 1, sum = values[start];
        let duration = notate(sum, 8) ?? { log: Math.max(-6, Math.min(2, Math.floor(Math.log2(sum)))), dots: 0 };
        // 最长的音符是三附点全音符（7.5 拍），超过后不必再试
        for (let next = start + 1; next < values.length && joined(next) && sum < 8; next++) {
            const merged = notate(sum += values[next]);
            if (merged) [end, duration] = [next + 1, merged];
        }
        runs.push({ start, end, duration });
        start = end;
    }
    return runs;
}

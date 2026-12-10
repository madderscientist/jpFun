import type { LengthValue } from "../types.js";

const LENGTH_RE = /^(\S+?)(em|px)?$/i;
const decimal = new Intl.NumberFormat("en-US", { useGrouping: false, maximumSignificantDigits: 17 });

/** 长度字面量：单位为 px 或 em，省略时为 px；不是有效长度时返回 null */
export function parseLength(value: string): LengthValue | null {
    const match = LENGTH_RE.exec(value);
    if (!match) return null;
    const num = Number(match[1]) + 0;   // + 0 将 -0 归一为 0，同时保留 NaN 与 ±Infinity
    if (!Number.isFinite(num)) return null;
    return match[2]?.toLowerCase() === "em" ? { px: 0, em: num } : { px: num, em: 0 };
}

/** 序列化长度值为解析器可读回的普通十进制形式，如 `12px`、`1.5em`、`1em + 12px`、`1em - 2px` */
export function formatLength({ px, em }: LengthValue): string {
    if (!em) return `${decimal.format(px || 0)}px`;
    const e = `${decimal.format(em)}em`;
    if (!px) return e;
    return `${e} ${px > 0 ? "+" : "-"} ${decimal.format(Math.abs(px))}px`;
}
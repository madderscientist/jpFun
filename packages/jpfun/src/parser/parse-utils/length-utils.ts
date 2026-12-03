import { LengthValue } from "../types.js";

const LENGTH_RE = /^(-?(?:\d+(?:\.\d*)?|\.\d+))(em|px)?$/i;

/** 长度字面量：单位为 px 或 em，省略时为 px；不是有效长度时返回 null */
export function parseLength(value: string): LengthValue | null {
    const match = LENGTH_RE.exec(value);
    if (!match) return null;
    const num = parseFloat(match[1]);
    return Number.isFinite(num) ? { value: num, unit: (match[2]?.toLowerCase() ?? "px") as LengthValue["unit"] } : null;
}
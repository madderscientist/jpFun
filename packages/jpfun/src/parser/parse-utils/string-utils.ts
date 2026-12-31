/**
 * 字符串字面量的唯一规则来源：实参、`@text` 糖、`L:` 歌词糖共用
 * 扫描与反转义必须互为镜像，否则会出现“扫得对、还原错”
 */
import { Diagnostic } from "../../diagnostic.js";
import type { SourceSpan } from "../types.js";

/** 找与 quotePos 处开引号配对的闭引号；找不到返回 -1 */
export function findClosingQuote(source: string, quotePos: number, end: number): number {
    for (let i = quotePos + 1; i < end; i++) {
        if (source[i] === "\\") i++;
        else if (source[i] === '"') return i;
    } return -1;
}

/** 区间 `[start, end)` 是否恰好是单个完整的引号字符串 */
export function isQuotedString(source: string, start = 0, end = source.length): boolean {
    return source[start] === '"' && findClosingQuote(source, start, end) === end - 1;
}

/** 剥掉成对的双引号（仅当整段是单个引号字符串）并解码编码/定界级转义（`\"`、`\\`、`\uXXXX`）；其余 `\X` 原样保留给具体函数解析 */
export function parseString(source: string): string | Diagnostic {
    return isQuotedString(source) ? decodeString(source.slice(1, -1), 1) : decodeString(source, 0);
}

// 第一组是可解码的转义，末尾的分支收下不完整或非法的 Unicode 转义以便诊断
const ESCAPE = /\\(["\\]|u[\da-fA-F]{4})|\\u.{0,4}/gs;

/** 解码已去掉引号的文字，按原文起点或续行偏移表定位非法转义 */
export function decodeString(raw: string, origin: number | readonly number[]): string | Diagnostic {
    if (!raw.includes("\\")) return raw;
    let diagnostic: Diagnostic | undefined;
    const text = raw.replace(ESCAPE, (escape, body: string | undefined, offset: number) => {
        if (body) return body.length === 1 ? body : String.fromCharCode(Number.parseInt(body.slice(1), 16));
        const end = offset + escape.length;
        diagnostic ??= Diagnostic.warning.InvalidUnicodeEscape(typeof origin === "number"
            ? { start: origin + offset, end: origin + end }
            : { start: origin[offset], end: origin[end - 1] + 1 });
        return escape;
    });
    return diagnostic ?? text;
}

/** 文字等长时只需起点，有转义时才列出每个码元的起点和整段的终点 */
export function stringOffsets(source: string, value: string, { start, end }: SourceSpan, offsets?: readonly number[]) {
    if (!offsets && isQuotedString(source, start, end)) { start++; end--; }
    // 续行文字先定位到拼接后的文字中
    const base = offsets ? 0 : start;
    if (value.length === (offsets?.length ?? end - start)) return base;

    // 非法转义会保留整段原文。能走到这里的转义都合法，且各自解码为一个 UTF-16 码元
    const raw = offsets ? offsets.map(i => source[i]).join("") : source.slice(start, end);
    const result: number[] = [];
    let pos = 0;
    for (const match of raw.matchAll(ESCAPE)) {
        while (pos <= match.index) result.push(base + pos++);
        pos = match.index + match[0].length;
    }
    while (pos <= raw.length) result.push(base + pos++);
    return result;
}

/** 生成双引号包裹的 jpFun 源码，仅转义反斜杠和双引号；与 JSON.stringify 不同，保留真实换行和制表符 */
export function quoteSourceString(value: string) {
    return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

import type { SourceSpan } from "./types.js";
import { findClosingQuote } from "./parse-utils/string-utils.js";

/**
 * 预处理核心模块（逐行扫描）：
 * 1. 构建 lineStarts（用于 offset -> 行列映射）
 * 2. 字符串外的 `%` 到行末等长替换为空格，纯注释行连同换行一起替换
 * 3. 处理行尾连续反斜杠：
 *    - 设行尾连续 `\` 个数为 n；
 *    - 第 1/3/5... 个 `\` 替换为空格，第 2/4/6... 个保留；
 *    - 若 n 为奇数，则该行换行符也替换为空格（续行）
 * 4. 字符串外 CRLF 中的 CR 等长替换为空格，词法层只消费 LF
 */
const CHAR_LF = 10;                         // \n 换行
const CHAR_CR = 13;                         // \r 回车
const CHAR_TAB = 9;                         // \t 水平制表符
const CHAR_VTAB = 11;                       // \v 垂直制表符
const CHAR_FF = 12;                         // \f 换页符
const CHAR_SPACE = 32;                      // ' ' 普通空格
const CHAR_NBSP = 160;                      // \u00A0 不间断空格
const CHAR_OGHAM_SPACE_MARK = 5760;         // \u1680 欧甘空格
const CHAR_NARROW_NO_BREAK_SPACE = 8239;    // \u202F 窄不间断空格
const CHAR_MEDIUM_MATHEMATICAL_SPACE = 8287;// \u205F 中等数学空格
const CHAR_IDEOGRAPHIC_SPACE = 12288;       // \u3000 中文全角空格
const CHAR_BOM = 65279;                     // \uFEFF 零宽不连字空格 (BOM)
const CHAR_QUOTE_DOUBLE = 34;               // '"'
const CHAR_BACKSLASH = 92;                  // '\\'
const CHAR_PERCENT = 37;                    // '%'

/**
 * 判断非换行空白（对齐 ECMAScript `\s` 中除 `\r`/`\n`/`\u2028`/`\u2029` 外的全部空白字符）：
 * - ASCII 空白：`' '` (32)、`'\t'` (9)、`'\v'` (11)、`'\f'` (12)
 * - Unicode 空白：`'\u00A0'` 不间断空格、`'\u1680'` 欧甘空格、`'\u2000'`..`'\u200A'` (8192..8202) 排版空格族、
 *   `'\u202F'` 窄不间断空格、`'\u205F'` 中等数学空格、`'\u3000'` 中文全角空格、`'\uFEFF'` BOM
 */
export function isNonLineWhitespace(ch: number): boolean {
    // 热路径优先处理 ASCII
    if (ch === CHAR_SPACE || ch === CHAR_TAB || ch === CHAR_VTAB || ch === CHAR_FF) return true;
    if (ch < 128) return false;
    return (
        ch === CHAR_NBSP ||
        ch === CHAR_OGHAM_SPACE_MARK ||
        (ch >= 8192 && ch <= 8202) || // \u2000..\u200A：En/Em Quad、En/Em/Three-Per-Em/Four-Per-Em/Six-Per-Em/Figure/Punctuation/Thin/Hair Space
        ch === CHAR_NARROW_NO_BREAK_SPACE ||
        ch === CHAR_MEDIUM_MATHEMATICAL_SPACE ||
        ch === CHAR_IDEOGRAPHIC_SPACE ||
        ch === CHAR_BOM
    );
}

export function preprocessSource(source: string): {
    maskedSource: string;
    lineStarts: number[];
    commentSpans: SourceSpan[];
} {
    const sourceLength: number = source.length;
    const lineStarts: number[] = [0];
    const commentSpans: SourceSpan[] = [];

    // 扁平区间表：[start0, end0, start1, end1, ...]
    // 约束：按起点递增写入；相邻/重叠区间会就地合并，减少后续 chunks 数量
    const replaceRanges: number[] = [];
    const pushReplaceRange = (start: number, end: number): void => {
        if (start >= end) return;
        const n = replaceRanges.length;
        if (n >= 2 && start <= replaceRanges[n - 1]) {
            if (end > replaceRanges[n - 1]) replaceRanges[n - 1] = end;
            return;
        }
        replaceRanges.push(start, end);
    };

    let quoteEnd = -1;
    let noPairedQuoteAfter = false;
    for (let i = 0; i < sourceLength;) {
        const lineStart = i;
        let commentStart = -1;
        for (; i < sourceLength; i++) {
            const ch = source.charCodeAt(i);
            if (ch === CHAR_CR || ch === CHAR_LF) break;
            if (i <= quoteEnd || commentStart >= 0) continue;
            if (ch === CHAR_PERCENT) {
                commentStart = i;
            } else if (ch === CHAR_QUOTE_DOUBLE && !noPairedQuoteAfter) {
                // 只有配对的引号才能屏蔽 %，一次前瞻失败后，后文不再有可配对的引号
                quoteEnd = findClosingQuote(source, i, sourceLength);
                noPairedQuoteAfter = quoteEnd < 0;
            }
        }

        // 从注释前或行尾回看，跳过空白后统计连续反斜杠
        let contentEnd = commentStart >= 0 ? commentStart : i;
        while (contentEnd > lineStart && isNonLineWhitespace(source.charCodeAt(contentEnd - 1))) contentEnd--;
        let slashStart = contentEnd;
        while (slashStart > lineStart && source.charCodeAt(slashStart - 1) === CHAR_BACKSLASH) slashStart--;
        for (let p = slashStart; p < contentEnd; p += 2) pushReplaceRange(p, p + 1);

        if (commentStart >= 0) {
            pushReplaceRange(commentStart, i);
            commentSpans.push({ start: commentStart, end: i });
        }
        if (i === sourceLength) break;

        const newlineWidth = source.charCodeAt(i) === CHAR_CR && source.charCodeAt(i + 1) === CHAR_LF ? 2 : 1;
        const commentOnly = commentStart >= 0 && contentEnd === lineStart;
        if (commentOnly || (contentEnd - slashStart) % 2 === 1) pushReplaceRange(i, i + newlineWidth);
        else if (i > quoteEnd && newlineWidth === 2) pushReplaceRange(i, i + 1);
        i += newlineWidth;
        lineStarts.push(i);
    }

    // 无替换快路径：直接复用原字符串
    if (replaceRanges.length === 0) return { maskedSource: source, lineStarts, commentSpans };

    // 分段组装，避免 O(n^2) 拼接
    const chunks: string[] = [];
    let lastCopyStart = 0;
    for (let i = 0; i < replaceRanges.length; i += 2) {
        const start = replaceRanges[i];
        const end = replaceRanges[i + 1];
        if (lastCopyStart < start) chunks.push(source.slice(lastCopyStart, start));
        chunks.push(" ".repeat(end - start));
        lastCopyStart = end;
    }
    if (lastCopyStart < sourceLength) chunks.push(source.slice(lastCopyStart));

    return { maskedSource: chunks.join(""), lineStarts, commentSpans };
}

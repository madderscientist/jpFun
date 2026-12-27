/**
 * 源码区间代数与词法边界原语
 *
 * 负责处理 SourceEdit[] 文本补丁合成、跨补丁区间重映射，以及 jpFun 语法特有的词法边界保护
 *（如裸 `H.xxx:` 行尾换行、函数实参内低八度逗号 `{1,}` 保护、顶层双回车 `\n\n` 换行判定等）。
 */
import {
    ASTBraceNode,
    analyzeScoreSyntax,
    applySourceEdits,
    skipSpaces,
    skipSpacesBack,
    type Rect,
    type SourceEdit,
    type SourceSpan,
    type SyntaxAnalysis,
} from "jpfun";
import { boundaryIndex } from "./collections.js";
import type { RhythmSpec, ScoreInsertSlot } from "./types.js";

/** 将一组不重叠的 SourceEdit 补丁合成为新源码文本 */
export { applySourceEdits as applySourceEditsToText } from "jpfun";

/** 简写展开时只剥去正文已有的一对花括号 */
export function contentSpan(source: string, node: { sourceSpan: SourceSpan }): SourceSpan {
    const { start, end } = node.sourceSpan;
    return node instanceof ASTBraceNode && source[start] === "{" && source[end - 1] === "}"
        ? { start: start + 1, end: end - 1 } : node.sourceSpan;
}

/** 同址先插入再替换，已排好序的事务补丁可直接用于多次选区映射 */
export function orderedEdits<T extends SourceEdit>(edits: readonly T[]): readonly T[] {
    const compare = (a: T, b: T) => a.span.start - b.span.start || a.span.end - b.span.end;
    for (let i = 1; i < edits.length; i++) {
        if (compare(edits[i - 1], edits[i]) > 0) return [...edits].sort(compare);
    }
    return edits;
}

/** 用原谱坐标的补丁只合成指定区间 */
export function editSlice(source: string, { start, end }: SourceSpan, edits: readonly SourceEdit[]) {
    return applySourceEdits(source.slice(start, end), edits.map(({ span, text }) => ({
        span: { start: span.start - start, end: span.end - start }, text,
    })));
}

/** 将一个原有的 SourceSpan 映射为应用补丁数组后的新源码区间；与区间相交的补丁，其替换文本并入新区间 */
export function mapSpanThroughEdits(span: SourceSpan, edits: readonly SourceEdit[]): SourceSpan {
    let start = span.start, end = span.end, delta = 0;
    for (const { span: e, text } of orderedEdits(edits)) {
        const change = text.length - (e.end - e.start);
        if (e.end <= span.start) {
            start += change;
            end += change;
        } else if (e.start <= span.start && e.end >= span.end) {
            start = e.start + delta;
            end = start + text.length;
        } else if (e.start < span.end) {
            if (e.start < span.start) start = e.start + delta;
            end = e.end > span.end ? e.start + delta + text.length : end + change;
        }
        delta += change;
    }
    return { start, end: Math.max(start, end) };
}

/** 计算多个矩形区域的最小外接包围盒 */
export function unionRects(rects: readonly Rect[]): Rect {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const r of rects) {
        left = Math.min(left, r.x);
        top = Math.min(top, r.y);
        right = Math.max(right, r.x + r.w);
        bottom = Math.max(bottom, r.y + r.h);
    }
    return left < Infinity ? { x: left, y: top, w: right - left, h: bottom - top } : { x: 0, y: 0, w: 0, h: 0 };
}

// 同一版词法结果只扫描一次，批量降八度时每个低八度逗号都要查询所在层
const delimiters = new WeakMap<SyntaxAnalysis, { at: number; open?: string }[]>();

function enclosingDelimiter(source: string, pos: number, syntax = analyzeScoreSyntax(source).syntax) {
    let index = delimiters.get(syntax);
    if (!index) {
        const stack: string[] = [];
        index = [];
        for (const { kind, span } of syntax.tokens) {
            if (kind !== "punctuation") continue;
            const ch = source[span.start];
            if (ch === "(" || ch === "{") stack.push(ch);
            else if (ch === ")" && stack.at(-1) === "(" || ch === "}" && stack.at(-1) === "{") stack.pop();
            else continue;
            index.push({ at: span.start, open: stack.at(-1) });
        }
        delimiters.set(syntax, index);
    }
    return index[boundaryIndex(index, d => d.at < pos) - 1]?.open;
}

/** 基于 `analyzeScoreSyntax` 真实语法记号判断 `pos` 是否直接处于 `@call(...)` 实参顶层 */
export function isInCallArg(source: string, pos: number, syntax?: SyntaxAnalysis): boolean {
    return enclosingDelimiter(source, pos, syntax) === "(";
}

/** 匹配词法末端未结束的 `$symbol` 词元（`$symbol` 吞到空白或 `}` 为止） */
export const SYMBOL_TOKEN_END_RE = /\$[^\s{}]+$/;

function tokenTail(str: string, from: number, to: number): string {
    let i = to;
    while (i > from && !/[\s{}]/.test(str[i - 1])) i--;
    return str.slice(i, to);
}

/** 保护编辑补丁产生的 `$symbol` 右边界，避免紧邻 `)` 等字符被 `$symbol` 词法器吞并 */
export function guardSymbolBoundaries(source: string, edits: readonly SourceEdit[]): SourceEdit[] {
    if (edits.length === 0) return [];
    const sorted = orderedEdits(edits);
    let tail = "", cursor = 0;
    return sorted.map((e, i) => {
        const gap = tokenTail(source, cursor, e.span.start);
        tail = gap.length < e.span.start - cursor ? gap : tail + gap;
        const add = tokenTail(e.text, 0, e.text.length);
        tail = add.length < e.text.length ? add : tail + add;
        cursor = e.span.end;
        let text = e.text;
        if (SYMBOL_TOKEN_END_RE.test(tail)) {
            let pos = e.span.end, next = "";
            for (let j = i + 1; j < sorted.length && !next; j++) {
                if (sorted[j].span.start > pos) next = source[pos] ?? "";
                else if (sorted[j].text) next = sorted[j].text[0];
                else pos = Math.max(pos, sorted[j].span.end);
            }
            next ||= source[pos] ?? "";
            if (next && !/[\s}]/.test(next) && !(next === ")" && SYMBOL_TOKEN_END_RE.test(tokenTail(source, 0, pos)))) {
                text += " ";
                tail = "";
            }
        }
        return { span: e.span, text };
    });
}

/** 判断在 `pos` 处插入/追加词元后是否需要补尾随空格（仅函数实参顶层免除逗号前空格） */
export function trailingSpace(source: string, pos: number, syntax?: SyntaxAnalysis): string {
    const next = source[pos] ?? "";
    return next && !/[\s)}]/.test(next) && !(next === "," && isInCallArg(source, pos, syntax)) ? " " : "";
}

/**
 * 在指定偏移插入源码片段时，自动按上下文补齐前后分隔空白：
 * - 若插入点位于裸 `H.title: ...` 等头部糖行末尾，必须先补 `\n` 避免新音符被吞入标题文本
 * - 仅在函数实参顶层免除逗号前的分隔空格，防止顶层插入片段与低八度 `,2` 粘连
 * - 返回替换范围、完整插入串及核心片段在新文档中的起止偏移 `[innerStart, innerEnd]`
 */
export function wrapInsertionText(
    source: string,
    slot: number | Pick<ScoreInsertSlot, "insertAt" | "graceSpan">,
    text: string,
    syntax?: SyntaxAnalysis,
) {
    const pos = typeof slot === "number" ? slot : slot.insertAt;
    const grace = typeof slot === "number" ? undefined : slot.graceSpan;
    if (grace && (pos === grace.end || pos === grace.start)) {
        // 箭头只绑定一个操作数，首次续写时将原倚音与新增内容一起分组
        const original = source.slice(grace.start, grace.end);
        const append = pos === grace.end;
        const fullText = append ? `{${original} ${text}}` : `{${text} ${original}}`;
        const innerStart = append ? grace.end + 2 : grace.start + 1;
        return { span: grace, fullText, innerStart, innerEnd: innerStart + text.length };
    }
    const onBareHeaderLine = pos > 0 && /(?:^|\r?\n)\s*H\.[a-z]+:[^\r\n]*$/.test(source.slice(0, pos));
    const lead = onBareHeaderLine ? "\n" : (pos > 0 && !/[\s({]/.test(source[pos - 1]) ? " " : "");
    const trail = trailingSpace(source, pos, syntax);
    return {
        span: { start: pos, end: pos },
        fullText: `${lead}${text}${trail}`,
        innerStart: pos + lead.length,
        innerEnd: pos + lead.length + text.length,
    };
}

/** 删除指定区间时一并吞掉紧邻的一侧水平空白，防止多次删除后残留连续空格 */
export function deleteRangeCleanly(source: string, span: SourceSpan): SourceSpan {
    const end = skipSpaces(source, span.end, source.length);
    return { start: end === span.end ? skipSpacesBack(source, span.start - 1) + 1 : span.start, end };
}

/** 将音高、升降号与八度格式化为简谱语法糖词元（如 `#1'`、`5,`） */
export function formatPitchToken(pitch: string, acc: string, octave: number): string {
    if (pitch === "-" || pitch === "0" || pitch === "8" || pitch === "9") return pitch;
    const octText = octave < 0 ? ",".repeat(-octave) : "'".repeat(octave);
    return `${acc}${pitch}${octText}`;
}

/** 将音高与时值（减时线 `/`、附点 `.`）拼接为完整音符语法糖 */
export function formatNoteWithRhythm(pitch: string, acc: string, octave: number, rhythm: RhythmSpec): string {
    const base = formatPitchToken(pitch, acc, octave);
    const divPart = "/".repeat(Math.max(0, Math.trunc(rhythm.div)));
    const dotPart = ".".repeat(Math.max(0, Math.trunc(rhythm.dot)));
    return `${base}${divPart}${dotPart}`;
}

/**
 * 判定指定位置是否可以使用顶层双回车 `\n\n` 换行语法糖：
 * `BrNode.deSugarAtom` 仅在括号深度为 0 且不处于 `N:` / `L:` 声部行内时才将 `\n\n` 解析为换行。
 */
export function isTopLevelLineBreakAllowed(source: string, pos: number, syntax?: SyntaxAnalysis): boolean {
    if (enclosingDelimiter(source, pos, syntax)) return false;
    const lineStart = source.lastIndexOf("\n", pos - 1) + 1;
    return !/^\s*[NL](?:\([^)]*\))?:/.test(source.slice(lineStart, pos));
}

/** 扫描源码中已存在的 `@label`，按前缀（如 `t1`, `t2`）分配不冲突的新标签名 */
export function allocateLabels(source: string, prefix: string, count: number, syntax = analyzeScoreSyntax(source).syntax): string[] {
    const existing = new Set<string>();
    for (const token of syntax.tokens) {
        if (token.kind === "label") {
            const raw = source.slice(token.span.start, token.span.end);
            existing.add(raw.startsWith("@") ? raw.slice(1) : raw);
        }
    }
    const result: string[] = [];
    for (let num = 1; result.length < count; num++) {
        const candidate = `${prefix}${num}`;
        if (!existing.has(candidate)) {
            existing.add(candidate);
            result.push(candidate);
        }
    }
    return result;
}

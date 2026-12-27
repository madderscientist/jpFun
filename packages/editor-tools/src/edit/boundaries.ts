import { applySourceEdits, parseNoteName, type SourceEdit, type SourceSpan, type SyntaxAnalysis } from "jpfun";
import { boundaryIndex } from "./collections.js";
import { editSlice, orderedEdits } from "./spans.js";

function needsSpace(text: string, start: number, end: number) {
    const right = text[end];
    if (!right || /\s/.test(right)) return false;
    const left = text.slice(start, end);
    if (/^@[^\s{}(),]+$/.test(left)) return !/[{}),]/.test(right);
    if (/(?:^|[\s^_])\$[^\s{}(),]+$/.test(left)) return right !== "}";
    if (!/[0-9#bn+-]/.test(right)) return false;
    return parseNoteName(left, 0, left.length, false)?.next === left.length
        && parseNoteName(text, start, text.length, false)?.next !== end;
}

/** 按原词元检查修改后的接缝，显式调用的字符串和数值实参不参与 */
export function guardStreamEdits(
    source: string, syntax: SyntaxAnalysis, edits: readonly SourceEdit[], literal?: ReadonlySet<SourceEdit>, scope?: SourceSpan,
): SourceEdit[] {
    if (!edits.length) return [];
    const result = [...orderedEdits(edits)];
    const joins = new Map<number, { start: number; index: number; before: boolean }>();
    let i = 0, delta = -(scope?.start ?? 0);

    // 插入恰好落在词元边界上时，它在左词元之后、右词元之前
    function advance(pos: number, includeInserts: boolean) {
        while (i < result.length) {
            const { span, text } = result[i];
            if (span.end > pos || !includeInserts && span.start === pos) break;
            delta += text.length - (span.end - span.start);
            i++;
        }
        return pos + delta;
    }

    // 正文内的合并只需要读这一段词元
    const { tokens } = syntax;
    const first = scope ? boundaryIndex(tokens, t => t.span.start < scope.start) : 0;
    for (let k = first; k < tokens.length; k++) {
        const { kind, span } = tokens[k];
        if (scope && span.end > scope.end) break;
        const start = advance(span.start, true);
        if (result[i]?.span.start < span.start) continue;
        const inserted = result[i - 1];
        if (inserted?.span.start === span.start && (kind === "atom" || kind === "label" || kind === "operator")) {
            joins.set(start, { start: start - inserted.text.length, index: i - 1, before: false });
        }
        const end = advance(span.end, false);
        // 补丁还可能从词元内开始，跨过后面的整段包装
        const before = result[i]?.span.start <= span.end;
        const join = before ? result[i].span.start + delta : end;
        if (start >= join) continue;
        // 右括号作为函数边界时隔开实参，作为连音线记号时可能被 $symbol 吞掉
        if (kind === "punctuation" && /[),]/.test(source[span.start])) joins.delete(start);
        if (kind !== "atom" && kind !== "label") continue;
        if (before || result[i - 1]?.span.end === span.end) joins.set(join, { start, index: before ? i : i - 1, before });
    }

    if (!joins.size) return result;
    const next = scope ? editSlice(source, scope, result) : applySourceEdits(source, result);
    for (const [end, { start, index, before }] of joins) {
        const edit = result[index];
        if (literal?.has(edit) || !needsSpace(next, start, end)) continue;
        result[index] = { span: edit.span, text: before ? " " + edit.text : edit.text + " " };
    }
    return result;
}

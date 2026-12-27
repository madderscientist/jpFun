import { ErrorDiagnostic, isQuotedString, parseNoteName, parseString, quoteSourceString, type SourceSpan, type SyntaxAnalysis } from "jpfun";
import type { NoteSite } from "./editor.js";
import { originalValue, type FunctionField } from "./fields.js";
import { isInCallArg } from "./spans.js";
import type { ScoreEdit } from "./transaction.js";

function octaveInName(name: string, octave: number) {
    const force = name.endsWith("!") ? "!" : "";
    const token = name.slice(0, name.length - force.length);
    if (/^[A-G]/.test(token)) {
        return (/[0-9]/.test(token) ? token.replace(/[+-]?\d+/, String(octave)) : token + octave) + force;
    }
    return token.replace(/[',]*$/, "") + (octave < 0 ? "," : "'").repeat(Math.abs(octave)) + force;
}

/** 只动八度时原地改写简写。原来就是函数调用的音符走参数补丁 */
export function writtenOctave(source: string, syntax: SyntaxAnalysis, span: SourceSpan, expanded: string, fields: FunctionField[]) {
    const value = fields.find(f => f.arg.name === "octave")?.value;
    const octave = Number(value);
    if (!Number.isSafeInteger(octave) || value !== String(octave)) return;
    if (fields.some(f => f.arg.name !== "octave" && f.value !== originalValue(expanded, f))) return;
    const text = octaveInName(source.slice(span.start, span.end), octave);
    return text.includes(",") && isInCallArg(source, span.start, syntax) ? `{${text}}` : text;
}

/** 按书写音高移动八度，保留相对/绝对音名和变音号。步进限制由宿主决定 */
export function shiftOctave(edit: ScoreEdit, note: NoteSite, delta: number): void {
    const { ast, instances } = note;
    if (!Number.isSafeInteger(delta)) throw new RangeError("八度变化须为整数");
    if (!instances) throw new TypeError("请用 score.notes() 或 selection.notes() 取得音符");
    if (!delta) return;
    if (instances.some(t => t.ast.octave !== ast.octave || t.ast.name !== ast.name)) {
        throw new ErrorDiagnostic("E_EDIT_CONFLICT", "同一处音符展开为不同的音名或八度", ast.sourceSpan);
    }
    if (!/^[1-7A-G]$/.test(ast.name)) return;
    const draft = edit.call(note);
    const name = draft.arg("name")!;
    const value = parseString(name.value ?? "");
    if (typeof value !== "string") throw value;
    const parsed = parseNoteName(value, 0, value.length, false);
    if (!parsed || parsed.next !== value.replace(/!$/, "").length) {
        throw new ErrorDiagnostic("E_NOTE_TRANSFORM", "音名由表达式生成，无法直接修改八度", ast.sourceSpan);
    }
    const field = draft.arg("octave")!;
    let current = parsed.octave ?? (parsed.absOctave ? ast.octave : 0);
    if (field.value) current = Number.isSafeInteger(Number(field.value)) ? Number(field.value) : ast.octave;
    const octave = current + delta;
    if (!Number.isSafeInteger(octave)) throw new ErrorDiagnostic("E_NOTE_TRANSFORM", "无效的八度", ast.sourceSpan);
    if (draft.site.expanded || field.original || field.value !== undefined) field.value = String(octave);
    if (field.value === undefined || parsed.octave !== null) {
        const text = octaveInName(value, octave);
        name.value = isQuotedString(name.value ?? "") || text.includes(",") ? quoteSourceString(text) : text;
    }
}

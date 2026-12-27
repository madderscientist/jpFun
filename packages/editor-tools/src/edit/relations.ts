import {
    ASTFunctionNode, ASTTextNode, ErrorDiagnostic, GraceNode,
    analyzeScoreSyntax, preprocessSource, quoteSourceString, readBrace, readCall, selects, skipSpaces, skipSpacesBack,
    type ASTNodeBase, type CallInfo, type CompileScoreResult, type GraceTemporal, type SourceEdit, type SourceSpan,
    type SyntaxAnalysis, type TemporalNodeBase,
} from "jpfun";
import { argumentIndexAt, callAt, labelSymbolAt } from "../language.js";
import { collectDeletedLabels, collectParenTieAttachments, isDescendantOrSelf, type ParenTieEntry } from "./index-targets.js";
import { allocateLabels, deleteRangeCleanly, guardSymbolBoundaries, isInCallArg, mapSpanThroughEdits, orderedEdits } from "./spans.js";
import {
    isLabelTarget, isRelationKind, type LabelTarget, type RelationCommandSpec, type RelationEditTarget, type ScoreEditResult,
} from "./types.js";

export const GREEDY_TOKEN_END_RE = /(?:@|\$)[^\s(){},]+$/;

const bySource = (a: LabelTarget, b: LabelTarget) => a.span.start - b.span.start;

/** 关系写在源码中最靠后的端点所属的谱面行之后，保持声部、歌词和已有关系的顺序 */
function relationInsertAt(source: string, target: LabelTarget): number {
    const grace = target.kind === "note" && target.graceBranchParent?.grace;
    if (grace && source[grace.sourceSpan.start] === "{") return grace.sourceSpan.end - 1;
    let unit: ASTNodeBase = target.ast;
    while (unit.parent?.parent) unit = unit.parent;
    const siblings = unit.parent?.children ?? [];
    let end = Math.max(target.postGroupInsertEnd, unit.sourceSpan.end);
    for (let i = siblings.indexOf(unit) + 1; i < siblings.length; i++) {
        const next = siblings[i];
        if (next instanceof ASTFunctionNode && ["br", "page", "head", "set", "voice", "voices"].includes(next.callName)) break;
        if (next instanceof ASTTextNode && !source.slice(next.sourceSpan.start, next.sourceSpan.end).trim()) continue;
        end = Math.max(end, next.sourceSpan.end);
    }
    if (source[end - 1] === "\r") end--;
    const tail = skipSpaces(source, end, source.length);
    if (source[tail] === "%") {
        end = tail;
        while (end < source.length && !/[\r\n]/.test(source[end])) end++;
    }
    return end;
}

/** 在原有谱面行之间增加一行源码，保留文档换行风格 */
export function relationLineEdit(source: string, at: number, call: string): SourceEdit {
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const start = at && !/[\r\n]/.test(source[at - 1]) ? eol : "";
    const next = skipSpaces(source, at, source.length);
    const end = next < source.length && !/[\r\n]/.test(source[next]) ? eol : "";
    return { span: { start: at, end: at }, text: start + call + end };
}

/** 按源码顺序定位调用和分配新标签，按点选顺序绑定参数。连梁要求端点沿谱面相邻 */
export function relationLabels(
    source: string, name: string, picked: readonly LabelTarget[],
    syntax = analyzeScoreSyntax(source).syntax, callStart?: number,
) {
    const ordered = [...picked].sort(bySource);
    const last = ordered.at(-1)!;
    const insertAt = callStart ?? relationInsertAt(source, last);
    if (last.span.end > insertAt) throw new Error("端点必须在调用之前");

    const latest = new Map<string, number>();
    for (const { kind, span } of syntax.tokens) {
        if (span.start >= insertAt) break;
        if (kind === "label" && source[span.start] === "@") latest.set(source.slice(span.start + 1, span.end), span.start);
    }
    const allocated = allocateLabels(source, name[0], picked.length, syntax);
    const edits: SourceEdit[] = [];
    const assigned = new Map<number, string>();
    for (const ep of ordered) {
        const pos = ep.span.end;
        if (assigned.has(pos)) continue;
        const old = ep.labelNode;
        if (old && (latest.get(old.label) ?? -1) <= old.sourceSpan.start) continue;
        const label = allocated[assigned.size];
        assigned.set(pos, label);
        if (old) {
            // 后来的同名声明遮住了原端点，只改写这次声明及其已有引用
            const group = labelSymbolAt(source, syntax, old.sourceSpan.start);
            if (!group) throw new ErrorDiagnostic("E_EDIT_RELATION_LABEL", "无法定位重名标签的引用", old.sourceSpan);
            for (const span of [group.declaration, ...group.references]) edits.push({ span, text: label });
        } else {
            const space = source[pos] && !/[\s){},]/.test(source[pos]) ? " " : "";
            edits.push({ span: { start: pos, end: pos }, text: `@${label}${space}` });
        }
    }
    const endpoints = name === "beam" ? ordered : picked;
    const labels = endpoints.map(ep => assigned.get(ep.span.end) ?? ep.labelNode!.label);
    return { insertAt, labels, edits };
}

/** 多连音包裹整段源码，连同选区末尾闭合的连音线括号一起移入正文 */
export function wrapTuplet(source: string, picked: readonly LabelTarget[], normal = 2) {
    if (!picked.length) throw new ErrorDiagnostic("E_EDIT_TUPLET_TARGETS", "@tuplet 至少需要选择一个音符", { start: 0, end: 0 });
    const ordered = [...picked].sort(bySource);
    const { maskedSource } = preprocessSource(source);
    const start = ordered[0].unitSpan.start;
    let end = ordered.at(-1)!.unitSpan.end, depth = 0, brace = 0;
    for (let i = start; i < end; i++) {
        const ch = maskedSource[i];
        if (ch === "{") brace++;
        else if (ch === "}" && brace) brace--;
        else if (!brace && ch === "(") depth++;
        else if (!brace && ch === ")") depth--;
    }
    for (let p = end; depth > 0;) {
        while (p < maskedSource.length && /\s/.test(maskedSource[p])) p++;
        if (maskedSource[p] !== ")") break;
        end = ++p;
        depth--;
    }
    const callText = `@tuplet({${source.slice(start, end)}}, ${normal})`;
    const edits: SourceEdit[] = [{ span: { start, end }, text: callText }];
    const arg = depth ? bareCallArgAt(source, maskedSource, start, analyzeScoreSyntax(source).syntax) : null;
    if (arg) {
        edits.unshift({ span: { start: arg.start, end: arg.start }, text: "{" });
        edits.push({ span: { start: arg.end, end: arg.end }, text: "}" });
    }
    const callStart = start + (arg ? 1 : 0);
    const nextSpan = { start: callStart, end: callStart + callText.length };
    return { edits: guardSymbolBoundaries(source, edits), nextMode: "select" as const, nextSpan, callText, callStart };
}

export function applyRelationCommand(source: string, spec: RelationCommandSpec): ScoreEditResult {
    const picked = spec.targets.filter(isLabelTarget);
    if (spec.kind === "tuplet") {
        const { edits, nextMode, nextSpan } = wrapTuplet(source, picked, spec.normal ?? 2);
        return { edits, nextMode, nextSpan };
    }
    if (picked.length < 2) throw new ErrorDiagnostic("E_EDIT_RELATION_TARGETS", "@{fn} 至少需要选择两个端点", { start: 0, end: 0 }, { fn: spec.kind });
    const endpoints = spec.kind === "tie" || spec.kind === "beam" ? picked : [picked[0], picked.at(-1)!];
    const lastEndpoint = endpoints.at(-1)!;
    const { insertAt, labels: args, edits } = relationLabels(source, spec.kind, endpoints);

    let name = spec.kind;
    if (spec.kind === "dyn") args.push(String(spec.dv ?? 24));
    else if (spec.kind === "ottava") args.push(String(spec.shift ?? 1));
    else if (spec.kind === "volta") args.push(String(spec.pass ?? 1));
    else if (spec.kind === "tempoCurve" || spec.kind === "tempocurve") {
        name = "tempoCurve";
        const deltas = spec.deltas ?? [];
        args.push(quoteSourceString(spec.text ?? (deltas.length ? "" : "rit.")));
        for (const delta of deltas) {
            if (!Number.isFinite(delta)) throw new ErrorDiagnostic("E_EDIT_TEMPO_CURVE_DELTA", "@tempoCurve 的速度偏移量必须是有限数", lastEndpoint.span);
            args.push(String(delta));
        }
    }
    edits.push(relationLineEdit(source, insertAt, `@${name}(${args.join(", ")})`));
    const guarded = guardSymbolBoundaries(source, edits);
    return { edits: guarded, nextMode: "select", nextSpan: mapSpanThroughEdits(lastEndpoint.span, guarded) };
}

/**
 * 删除多音关系调用（`@tie` / `@gliss` / `@tuplet` 等）：
 * - 对 `@tuplet({1 2 3}, 2)` 解包还原内部音符序列，不误删音符本身
 * - 对基于 `@label` 引用的关系函数，若某 `@label` 声明在排除本次待删调用后不再被引用，则级联清理该孤立标签声明
 */
function deleteRelationCall(
    source: string, maskedSource: string, syntax: SyntaxAnalysis, target: CallInfo | RelationEditTarget,
    deletedCallSpans: readonly SourceSpan[] = [target.span],
): SourceEdit[] {
    const { span: callSpan } = target;
    const call = "args" in target ? target : readCall(maskedSource, callSpan.start, callSpan.end);
    const kind = "relationKind" in target ? target.relationKind : target.name.toLowerCase();
    if (kind === "tuplet" && call?.args.length) {
        const { start, end } = call.args[0].valueSpan;
        const braced = source[start] === "{" && readBrace(maskedSource, start, end) === end - 1;
        const inner = braced ? source.slice(start + 1, end - 1) : source.slice(start, end);
        return [{ span: callSpan, text: inner.trim() }];
    }
    const span = deleteRangeCleanly(source, callSpan);
    // 独占一行的关系连同行首换行一起删，避免留下触发 @br 的空行
    const before = skipSpacesBack(source, callSpan.start - 1);
    const after = skipSpaces(source, callSpan.end, source.length);
    if (source[before] === "\n" && (after === source.length || /[\r\n]/.test(source[after]))) {
        span.start = before - (source[before - 1] === "\r" ? 1 : 0);
        span.end = after;
    }
    const edits: SourceEdit[] = [{ span, text: "" }];
    for (const { valueSpan } of call?.args ?? []) {
        const group = labelSymbolAt(source, syntax, valueSpan.start);
        if (!group?.references.every(span => selects(deletedCallSpans, span))) continue;
        const { start, end } = group.declaration;
        edits.push({ span: { start: start - 1, end }, text: "" });
    }
    return edits;
}

type DeleteEditItem = SourceEdit & { strictGap?: boolean };

/** 若 `pos` 处于未加 `{...}` 保护的调用实参顶层，返回该实参的值区间 */
function bareCallArgAt(source: string, maskedSource: string, pos: number, syntax: SyntaxAnalysis): SourceSpan | null {
    if (!isInCallArg(source, pos, syntax)) return null;
    const call = callAt(syntax.calls, pos);
    const span = call?.args[argumentIndexAt(call, pos)]?.valueSpan;
    return span && !(source[span.start] === "{" && readBrace(maskedSource, span.start, span.end) === span.end - 1) ? span : null;
}

/** 合并相邻/重叠的删除补丁，消除残留空白并保护词法空格 */
function finalizeDeleteEdits(source: string, items: DeleteEditItem[]): SourceEdit[] {
    const merged: DeleteEditItem[] = [];
    for (const cur of orderedEdits(items)) {
        const prev = merged.at(-1);
        if (prev && !prev.text && !cur.text
            && (cur.span.start <= prev.span.end || /^[^\S\n]+$/.test(source.slice(prev.span.end, cur.span.start)))) {
            prev.span.end = Math.max(prev.span.end, cur.span.end);
            prev.strictGap ||= cur.strictGap;
        } else merged.push(cur);
    }
    return guardSymbolBoundaries(source, merged.map((e, i) => {
        if (e.text !== "" || e.span.start >= e.span.end) return { span: e.span, text: e.text };
        let { start, end } = e.span;
        const l0 = source[start - 1] ?? "", r0 = source[end] ?? "";
        if ((!l0 || /\s/.test(l0)) && /[^\S\r\n]/.test(r0)) {
            end = skipSpaces(source, end, merged[i + 1]?.span.start ?? source.length);
        } else if ((!r0 || /[\r\n]/.test(r0)) && /[^\S\r\n]/.test(l0)) {
            start = skipSpacesBack(source, start - 1, merged[i - 1]?.span.end) + 1;
        }
        const l = source[start - 1] ?? "", r = source[end] ?? "";
        const needSpace = Boolean(l && r) && !/[\s({]/.test(l) && !/[\s)},]/.test(r)
            && (e.strictGap || GREEDY_TOKEN_END_RE.test(source.slice(0, start)) || !/[/.^_@]/.test(r));
        return { span: { start, end }, text: needSpace ? " " : "" };
    }));
}

/** 构造删除一对 `()` 连音线的编辑项；裸调用实参内暴露逗号时对整个实参补 `{...}` 保护 */
function deleteParenPair(
    source: string, maskedSource: string, syntax: SyntaxAnalysis,
    open: SourceSpan, close: SourceSpan, wrappedArgs = new Set<number>(),
): DeleteEditItem[] {
    const items = [open, close].map<DeleteEditItem>(span => ({ span: { ...span }, text: "", strictGap: true }));
    const argSpan = source.slice(open.end, close.start).includes(",") ? bareCallArgAt(source, maskedSource, open.start, syntax) : null;
    if (argSpan && !wrappedArgs.has(argSpan.start)) {
        wrappedArgs.add(argSpan.start);
        items.push({ span: { start: argSpan.start, end: argSpan.start }, text: "{" });
        items.push({ span: { start: argSpan.end, end: argSpan.end }, text: "}" });
    }
    return items;
}

/** 收集删去 `deletedRoot` 后剩余端点不足 2 个或交叠支点清空的成对 `()` 连音线 */
function collectBrokenParenTies(compiled: CompileScoreResult, ties: ParenTieEntry[], deletedRoot: ASTNodeBase | SourceSpan) {
    const span = "sourceSpan" in deletedRoot ? deletedRoot.sourceSpan : deletedRoot;
    const affected = ties.filter(({ open, close, first, last }) =>
        !(open.start >= span.start && close.end <= span.end)
        && (isDescendantOrSelf(first.ast, deletedRoot) || isDescendantOrSelf(last.ast, deletedRoot))
    );
    if (affected.length === 0) return [];
    const ordersByTrack = new Map(affected.map(({ first }) => [first.track, new Set<number>()]));
    const add = (n: TemporalNodeBase) => {
        const t = n.visual ? ASTFunctionNode.findLabelable(n.ast) : null;
        const ep = t === n.ast ? n : t ? compiled.lowering.astToTemporal.get(t)?.at(-1) : undefined;
        if (!ep?.visual || ep.track !== n.track || isDescendantOrSelf(ep.ast, deletedRoot)) return;
        ordersByTrack.get(ep.track)?.add(ep.order);
    };
    for (const col of compiled.lowering.columns) for (const n of col) add(n);
    for (const list of compiled.lowering.astToTemporal.values()) {
        for (const n of list) if (n.ast instanceof GraceNode) for (const g of (n as GraceTemporal).graces) add(g);
    }
    const kept = affected.filter(({ first, last }) => {
        let count = 0;
        for (const order of ordersByTrack.get(first.track)!) {
            if (order >= first.order && order <= last.order && ++count === 2) return true;
        }
        return false;
    });
    // 交叠的括号连音线按 FIFO 配对，删除共用端点时需同时清理两条线
    const broken = new Set(affected);
    const starts = new Set(kept.map(t => t.first)), ends = new Set(kept.map(t => t.last));
    for (const t of kept) {
        if (starts.has(t.last) && isDescendantOrSelf(t.last.ast, deletedRoot)) continue;
        if (ends.has(t.first) && isDescendantOrSelf(t.first.ast, deletedRoot)) continue;
        broken.delete(t);
    }
    return [...broken];
}

/** 删除一个或多个子树时，合并失效关系、孤立标签和括号连音线的清理补丁 */
export function deleteWithOrphanCleanup(
    context: { source: string; compiled: CompileScoreResult; syntax: SyntaxAnalysis; maskedSource?: string },
    deletedRoot: ASTNodeBase | SourceSpan | SourceSpan[],
    baseEdits: readonly SourceEdit[] = [],
): SourceEdit[] {
    const { source, compiled, syntax, maskedSource = compiled.maskedSource } = context;
    const items: DeleteEditItem[] = baseEdits.map(e => ({ span: { ...e.span }, text: e.text }));
    const roots = Array.isArray(deletedRoot) ? deletedRoot : [deletedRoot];
    const covered = (span: SourceSpan) => baseEdits.some(e => span.start >= e.span.start && span.end <= e.span.end);
    const calls = new Set<CallInfo>();
    for (const label of roots.flatMap(root => collectDeletedLabels(compiled.ast, root))) {
        if (!covered(label.sourceSpan)) items.push({ span: deleteRangeCleanly(source, label.sourceSpan), text: "" });
        const group = labelSymbolAt(source, syntax, label.sourceSpan.start);
        // 引用只归属最内层调用：外层 `@tuplet` 等只是容器，不随之解包
        for (const r of group?.references ?? []) {
            const call = callAt(syntax.calls, r.start);
            if (call && isRelationKind(call.name.toLowerCase())) calls.add(call);
        }
    }
    const deletedCallSpans = [...calls].map(c => c.span);
    for (const call of calls) {
        const edits = deleteRelationCall(source, maskedSource, syntax, call, deletedCallSpans);
        items.push(...edits.filter(e => !covered(e.span)));
    }
    const ties = collectParenTieAttachments(compiled);
    const wrappedArgs = new Set<number>();
    for (const { open, close } of roots.flatMap(root => collectBrokenParenTies(compiled, ties, root))) {
        const edits = deleteParenPair(source, maskedSource, syntax, open, close, wrappedArgs);
        items.push(...edits.filter(e => !covered(e.span)));
    }
    return finalizeDeleteEdits(source, items);
}

export function deleteRelation(
    source: string, maskedSource: string, target: RelationEditTarget, syntax: SyntaxAnalysis,
): SourceEdit[] {
    const items = target.sourceSpans?.length === 2
        ? deleteParenPair(source, maskedSource, syntax, target.sourceSpans[0], target.sourceSpans[1])
        : deleteRelationCall(source, maskedSource, syntax, target);
    return finalizeDeleteEdits(source, items);
}

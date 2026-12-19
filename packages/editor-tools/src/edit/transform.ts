/**
 * 源码无损改写引擎（AST / SourceSpan Round-Trip Rewriting）
 *
 * 将用户的单步交互动作（`ScoreEditAction`）或多音关系命令（`RelationCommandSpec`）
 * 转换为最小化的 `SourceEdit[]` 补丁，最大程度保留用户原有的语法糖风格与无关源码排版。
 */
import {
    ASTBraceNode,
    ASTFunctionNode,
    type ASTNodeBase,
    DivNode,
    ErrorDiagnostic,
    Fraction,
    SymbolNode,
    analyzeScoreSyntax,
    callArgName,
    compileScore,
    needsBraces,
    parseNoteName,
    preprocessSource,
    readCall,
    rewriteNoteCall,
    skipSpaces,
    skipSpacesBack,
    type CompileScoreResult,
    type SourceEdit,
    type SourceSpan,
    type SyntaxAnalysis,
    type TemporalNodeBase,
} from "jpfun";
import { callAt, labelSymbolAt } from "../language.js";
import { adjacentEditTarget, climbSingleWrappers, countTemporalsInSubtree, createScoreEditIndex, editTargetAt } from "./index-targets.js";
import { reflowLineBreaks } from "./reflow-lines.js";
import {
    allocateLabels,
    applySourceEditsToText,
    deleteRangeCleanly,
    formatNoteWithRhythm,
    formatPitchToken,
    formatStemSlice,
    isTopLevelLineBreakAllowed,
    mapSpanThroughEdits,
    wrapInsertionText,
} from "./spans.js";
import {
    BAR_SUGAR,
    isRelationKind,
    rhythmDuration,
    stepOctave,
    type BarEditTarget,
    type DashEditTarget,
    type MeterEditTarget,
    type NoteEditTarget,
    type RelationCommandSpec,
    type RestEditTarget,
    type RhythmSpec,
    type ScoreEditAction,
    type ScoreEditIndex,
    type ScoreEditResult,
    type ScoreEditTarget,
    type ScoreInsertSlot,
} from "./types.js";

/**
 * 原位改写单个音符的音高、变音记号与八度：
 * - 若原音符为语法糖（如 `#1'`），直接重写 `noteSpan` 并处理函数实参内的低八度逗号保护 `{1,}`
 * - 若原音符为显式 `@note(...)` 调用，按位置或命名参数精准重写 `name` / `acc` / `octave` 槽位
 */
function rewriteNotePitchInPlace(
    source: string,
    masked: string,
    target: NoteEditTarget,
    nextPitch: string,
    nextAcc: string,
    nextOctave: number,
): SourceEdit[] {
    const span = target.noteSpan;
    if (nextPitch === "-") return [{ span, text: "-" }];
    const unpitched = nextPitch === "0" || nextPitch === "8" || nextPitch === "9";
    const acc = unpitched ? "" : nextAcc;
    const octave = unpitched ? 0 : nextOctave;
    const call = readCall(masked, span.start, span.end);
    if (call?.span.end === span.end && call.closeParenSpan) {
        return rewriteNoteCall(source, masked, call, { name: nextPitch, acc, octave, absolute: false }, target.hasDefaultAcc);
    }
    // 音名末尾的 `!`（force）不属于音高，原样保留
    const pitchToken = formatPitchToken(nextPitch, acc, octave) + (source[span.end - 1] === "!" ? "!" : "");
    let replacement = pitchToken.includes(",") && needsBraces(masked, target.noteAst) ? `{${pitchToken}}` : pitchToken;
    const afterChar = source[span.end] ?? "";
    if (afterChar && /[0-9A-Za-z#b',]/.test(afterChar)) {
        const parsed = parseNoteName(replacement + afterChar, 0, replacement.length + 1, false);
        if (!parsed || parsed.next !== replacement.length) replacement += " ";
    }
    return [{ span, text: replacement }];
}

/** 收集最外层共享 `@div` 块及其内部嵌套的所有多音共享 `@div` 节点，以便在改写单音时值时一次性展开 */
function collectNestedSharedDivs(
    root: ASTNodeBase,
    astToTemporal: ReadonlyMap<ASTNodeBase, TemporalNodeBase[]>,
    out: DivNode[] = [],
) {
    if (root instanceof DivNode && countTemporalsInSubtree(root, astToTemporal) > 1) out.push(root);
    for (const child of root.children ?? []) collectNestedSharedDivs(child, astToTemporal, out);
    return out;
}

/**
 * 原位改写音符或延长线的时值（减时线 `div` 与附点 `dot`）：
 * - 若目标处于 `{1 2}/` 或 `{{1 2}/ 3}/` 等多音共享 `@div` 块中，自动剥离外层共享 `@div(...)` 包装，
 *   为每个成员独立补齐各自的 `/` 与 `.`，同时完整保留块内的小节线、倚音或装饰符号
 * - 若目标带有 `{1^$accent}/` 形式的单音外层包装，将其规范化为内层 `1/^$accent`
 */
function rewriteNoteRhythmInPlace(
    source: string,
    compiled: CompileScoreResult,
    index: ScoreEditIndex,
    target: NoteEditTarget | DashEditTarget,
    nextRhythm: RhythmSpec,
): { edits: SourceEdit[]; selectSpan: SourceSpan } {
    const rhythm: RhythmSpec = {
        div: Math.max(0, Math.min(3, Math.trunc(nextRhythm.div))),
        dot: Math.max(0, Math.min(2, Math.trunc(nextRhythm.dot))),
    };
    const sharedDiv = target.outerSharedDiv;

    if (sharedDiv) {
        const allSharedDivs = collectNestedSharedDivs(sharedDiv, compiled.lowering.astToTemporal);
        const cSpan = sharedDiv.content.sourceSpan;
        const innerSpan: SourceSpan = sharedDiv.content instanceof ASTBraceNode && source[cSpan.start] === "{" && source[cSpan.end - 1] === "}"
            ? { start: cSpan.start + 1, end: cSpan.end - 1 }
            : { ...cSpan };

        const members = index.streamTargets.filter((t): t is NoteEditTarget | DashEditTarget =>
            (t.kind === "note" || t.kind === "dash")
            && !(t.kind === "note" && t.isGrace)
            && !t.isChordMember
            && t.stemSpan.start >= innerSpan.start && t.stemSpan.end <= innerSpan.end
        );
        if (members.length > 0) {
            const innerEdits: SourceEdit[] = [];
            for (const nested of allSharedDivs.slice(1)) {
                const nc = nested.content.sourceSpan;
                const nStart = nested.content instanceof ASTBraceNode && source[nc.start] === "{" ? nc.start + 1 : nc.start;
                const nEnd = nested.content instanceof ASTBraceNode && source[nc.end - 1] === "}" ? nc.end - 1 : nc.end;
                if (nested.sourceSpan.start < nStart) innerEdits.push({ span: { start: nested.sourceSpan.start - innerSpan.start, end: nStart - innerSpan.start }, text: "" });
                if (nEnd < nested.sourceSpan.end) innerEdits.push({ span: { start: nEnd - innerSpan.start, end: nested.sourceSpan.end - innerSpan.start }, text: "" });
            }

            let targetRelSpan: SourceSpan = { start: target.stemSpan.start - innerSpan.start, end: target.stemSpan.end - innerSpan.start };
            for (const member of members) {
                const isTarget = member.span.start === target.span.start && member.span.end === target.span.end;
                const relSpan: SourceSpan = { start: member.stemSpan.start - innerSpan.start, end: member.stemSpan.end - innerSpan.start };
                innerEdits.push({ span: relSpan, text: formatStemSlice(source, member, isTarget ? rhythm : member.rhythm) });
                if (isTarget) targetRelSpan = relSpan;
            }
            const replacedInner = applySourceEditsToText(source.slice(innerSpan.start, innerSpan.end), innerEdits);
            const mappedRel = mapSpanThroughEdits(targetRelSpan, innerEdits);
            return {
                edits: [{ span: sharedDiv.sourceSpan, text: replacedInner }],
                selectSpan: { start: sharedDiv.sourceSpan.start + mappedRel.start, end: sharedDiv.sourceSpan.start + mappedRel.end },
            };
        }
    }

    const newStem = formatStemSlice(source, target, rhythm);
    if (target.kind === "note" && target.hasOuterWrapper && target.foldSpan) {
        const foldSlice = source.slice(target.foldSpan.start, target.foldSpan.end);
        const relStart = target.stemSpan.start - target.foldSpan.start;
        const relEnd = target.stemSpan.end - target.foldSpan.start;
        const updatedFold = foldSlice.slice(0, relStart) + newStem + foldSlice.slice(relEnd);
        const trailingLabel = target.label && !newStem.includes(`@${target.label}`) && !updatedFold.includes(`@${target.label}`) ? `@${target.label}` : "";
        return {
            edits: [{ span: target.unitSpan, text: `${updatedFold}${trailingLabel}` }],
            selectSpan: { start: target.unitSpan.start + relStart, end: target.unitSpan.start + relStart + newStem.length },
        };
    }

    const edits: SourceEdit[] = source.slice(target.stemSpan.start, target.stemSpan.end) !== newStem
        ? [{ span: target.stemSpan, text: newStem }]
        : [];
    return { edits, selectSpan: { start: target.stemSpan.start, end: target.stemSpan.start + newStem.length } };
}

const DYNAMIC_SYMBOL_RE = /^(?:p+|f+|mp|mf)$/i;

/** 定位音符所属的折叠容器（`@up`/`@down`/`^`/`_`）及其按源码顺序排列的 `SymbolNode` */
function foldSymbolsOf(target: NoteEditTarget): { foldAst: ASTFunctionNode; nodes: SymbolNode[] } | null {
    const stemAst = climbSingleWrappers(target.noteAst);
    const parent = stemAst.parent;
    if (!(parent instanceof ASTFunctionNode)
        || (parent.callName !== "up" && parent.callName !== "down")
        || parent.children?.[0] !== stemAst) return null;
    const nodes = parent.children
        .slice(1)
        .filter((child): child is SymbolNode => child instanceof SymbolNode && Boolean(child.definition?.name))
        .sort((a, b) => a.sourceSpan.start - b.sourceSpan.start);
    return { foldAst: parent, nodes };
}

/** 原位替换单个 `SymbolNode` 的名称（支持 `$name` 语法糖与显式 `@symbol(...)` / `@$(...)`） */
function replaceSymbolEdit(source: string, masked: string, sym: SymbolNode, name: string): SourceEdit | null {
    if (source[sym.sourceSpan.start] === "$") return { span: sym.sourceSpan, text: `$${name}` };
    const call = readCall(masked, sym.sourceSpan.start, sym.sourceSpan.end);
    const fn = call?.name.toLowerCase();
    const arg = call?.closeParenSpan && (fn === "symbol" || fn === "$")
        ? call.args.find((a, i) => a.nameSpan ? callArgName(masked, a) === "name" : i === 0)
        : undefined;
    if (!arg) return null;
    const v = arg.valueSpan;
    const quoted = v.end - v.start >= 2 && source[v.start] === '"' && source[v.end - 1] === '"';
    return { span: v, text: quoted ? `"${name}"` : name };
}

/** 按实际 `SymbolNode` 区间生成互不重叠的删除补丁（覆盖 `^`/`_` 语法糖与显式 `@up`/`@down`） */
function removeSymbolsEdits(
    source: string,
    masked: string,
    target: NoteEditTarget,
    foldAst: ASTFunctionNode,
    nodes: readonly SymbolNode[],
): SourceEdit[] {
    if (nodes.length === 0) return [];
    const foldCall = source[foldAst.sourceSpan.start] === "@"
        ? readCall(masked, foldAst.sourceSpan.start, foldAst.sourceSpan.end)
        : null;
    const fn = foldCall?.name.toLowerCase();
    const hostArg = foldCall?.closeParenSpan && foldCall.span.end === foldAst.sourceSpan.end
        && (fn === "up" || fn === "down") && (foldAst.children?.length ?? 0) - nodes.length === 1
        ? foldCall.args.find(a => !a.nameSpan)
        : undefined;
    if (foldCall && hostArg) {
        const host = hostArg.span;
        const after = source[foldCall.span.end] ?? "";
        const trail = after && !/[\s)}\],^_@]/.test(after) && !/[})]$/.test(source[host.end - 1] ?? "") ? " " : "";
        return [
            { span: { start: foldCall.span.start, end: host.start }, text: "" },
            { span: { start: host.end, end: foldCall.span.end }, text: trail },
        ];
    }

    const ranges: { start: number; end: number; flush: boolean }[] = [];
    for (const sym of nodes) {
        let op = sym.sourceSpan.start - 1;
        while (op >= target.unitSpan.start && /\s/.test(source[op])) op--;
        const ch = source[op];
        if (ch !== "^" && ch !== "_" && ch !== ",") continue;
        const start = ch === "," ? op : skipSpacesBack(source, op - 1, target.stemSpan.end) + 1;
        ranges.push({ start, end: sym.sourceSpan.end, flush: ch !== "," && op === target.stemSpan.end });
    }
    if (ranges[0]?.flush) {
        let last = 0;
        while (last + 1 < ranges.length && ranges[last + 1].start <= ranges[last].end) last++;
        ranges[last].end = skipSpaces(source, ranges[last].end, target.unitSpan.end);
    }
    return ranges.map(({ start, end }) => ({ span: { start, end }, text: "" }));
}

/**
 * 在音符上挂载或卸载装饰符号（`^$staccato`、`^$accent` 等）：
 * - 力度符号族（`p+` / `f+` / `mp` / `mf`）彼此互斥：切换力度时原位替换（保留 `^`/`_` 方向与堆叠顺序）并清理多余力度，再次点击同一力度则卸载
 * - `$symbol` 与 `@label` 词法器均吞到空白为止，追加时在两者之后补空格分隔。
 */
function toggleSymbolOnNote(
    source: string,
    masked: string,
    target: NoteEditTarget,
    symbolName: string,
): { edits: SourceEdit[]; selectSpan: SourceSpan } {
    const normalized = symbolName.replace(/^\$/, "");
    const lower = normalized.toLowerCase();
    const fold = foldSymbolsOf(target);

    const same = fold?.nodes.filter(n => n.definition!.name.toLowerCase() === lower) ?? [];
    if (same.length > 0) {
        const edits = removeSymbolsEdits(source, masked, target, fold!.foldAst, same);
        return { edits, selectSpan: mapSpanThroughEdits(target.span, edits) };
    }

    if (DYNAMIC_SYMBOL_RE.test(lower) && fold) {
        const existing = fold.nodes.filter(n => DYNAMIC_SYMBOL_RE.test(n.definition!.name));
        if (existing.length > 0) {
            const replace = replaceSymbolEdit(source, masked, existing[0], normalized);
            if (!replace) return { edits: [], selectSpan: target.span };
            const edits = [replace, ...removeSymbolsEdits(source, masked, target, fold.foldAst, existing.slice(1))];
            return { edits, selectSpan: mapSpanThroughEdits(target.span, edits) };
        }
    }

    const unitEnd = target.unitSpan.end;
    const sliceBefore = source.slice(target.stemSpan.start, unitEnd);
    const needsSpace = /@[A-Za-z0-9_]+$/.test(sliceBefore) || /\$\S+$/.test(sliceBefore);
    const afterChar = source[unitEnd] ?? "";
    const trailSpace = afterChar && !/[\s)}\],]/.test(afterChar) ? " " : "";
    return {
        edits: [{ span: { start: unitEnd, end: unitEnd }, text: `${needsSpace ? " " : ""}^$${normalized}${trailSpace}` }],
        selectSpan: target.span,
    };
}

/**
 * 删除多音关系调用（`@tie` / `@gliss` / `@tuplet` 等）：
 * - 对 `@tuplet({1 2 3}, 2)` 解包还原内部音符序列，不误删音符本身
 * - 对基于 `@label` 引用的关系函数，若某 `@label` 声明不再被其他位置引用，则级联清理该孤立标签声明
 */
function deleteRelationCallAndOrphanLabels(
    source: string,
    maskedSource: string,
    callSpan: SourceSpan,
    relationKind?: string,
    syntax: SyntaxAnalysis = analyzeScoreSyntax(source).syntax,
): SourceEdit[] {
    const call = readCall(maskedSource, callSpan.start, callSpan.end);
    if (relationKind === "tuplet" && call && call.args.length >= 1) {
        const cSpan = call.args[0].valueSpan;
        let inner = source.slice(cSpan.start, cSpan.end).trim();
        if (inner.startsWith("{") && inner.endsWith("}")) inner = inner.slice(1, -1).trim();
        return [{ span: callSpan, text: inner }];
    }
    const edits: SourceEdit[] = [{ span: deleteRangeCleanly(source, callSpan), text: "" }];
    if (!call) return edits;
    const removed = new Set<string>();
    for (const arg of call.args) {
        if (arg.nameSpan) continue;
        const group = labelSymbolAt(source, syntax, arg.valueSpan.start);
        if (!group || group.references.some(r => r.start < callSpan.start || r.end > callSpan.end)) continue;
        const declSpan: SourceSpan = { start: group.declaration.start - 1, end: group.declaration.end };
        const key = `${declSpan.start}:${declSpan.end}`;
        if (!removed.has(key)) {
            removed.add(key);
            edits.push({ span: declSpan, text: "" });
        }
    }
    return edits;
}

/**
 * 按当前拍号重排后续普通单小节线 `|`（保留双小节线 `||`、终止线 `|||` 与反复记号作为硬锚点，且不拆散 `@tuplet`）
 *
 * 以 `anchor`（选中目标起点或插入位置）之前最近的拍号为准；只重排拍号后首个音符所在的音轨（单声部即主轨，多声部为第一个声部），其余音轨的小节线保持不变。
 */
function reflowBarsForCurrentMeter(source: string, index: ScoreEditIndex, anchor: number): SourceEdit[] {
    const meters = index.streamTargets.filter((t): t is MeterEditTarget => t.kind === "meter");
    const active = [...meters].reverse().find(m => m.span.start <= anchor) ?? meters[0];
    if (!active || active.numerator <= 0 || active.denominator <= 0) return [];

    const measureDuration = new Fraction(active.numerator * 4, active.denominator);
    const nextMeter = meters.find(m => m.span.start > active.span.end);
    const rangeEnd = nextMeter ? nextMeter.span.start : source.length;
    const inRange = index.streamTargets.filter((t): t is NoteEditTarget | DashEditTarget | BarEditTarget | RestEditTarget =>
        t.span.start >= active.unitSpan.end && t.unitSpan.end <= rangeEnd
        && (t.kind === "note" || t.kind === "dash" || t.kind === "bar" || t.kind === "rest")
        && !(t.kind === "note" && t.isGrace) && !t.isChordMember
    );
    const track = inRange.find(t => t.kind !== "bar")?.trackIndex;
    const items = inRange.filter(t => t.trackIndex === track);
    if (items.length === 0) return [];

    const edits: SourceEdit[] = [];
    const acc = new Fraction(0, 1);
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === "bar") {
            if (item.barType === 0) edits.push({ span: deleteRangeCleanly(source, item.span), text: "" });
            else acc.set(0, 1);
            continue;
        }
        acc.add(item.compiledDuration.compare(0) > 0
            ? item.compiledDuration
            : item.kind === "rest"
                ? new Fraction(item.measures * measureDuration.numerator, measureDuration.denominator)
                : rhythmDuration(item.rhythm));
        while (acc.compare(measureDuration) >= 0) acc.sub(measureDuration);
        if (!acc.isZero()) continue;

        const nextNonPlain = items.slice(i + 1).find(c => !(c.kind === "bar" && c.barType === 0));
        if (nextNonPlain?.kind === "bar") continue;
        if (item.enclosingTupletSpan && nextNonPlain && nextNonPlain.span.end <= item.enclosingTupletSpan.end) continue;
        const insertPos = item.enclosingTupletSpan ? Math.max(item.unitSpan.end, item.enclosingTupletSpan.end) : item.unitSpan.end;
        edits.push({ span: { start: insertPos, end: insertPos }, text: " |" });
    }
    return edits;
}

function advanceAfterPitchEdit(index: ScoreEditIndex, targetSpan: SourceSpan, edits: SourceEdit[], advance = true): ScoreEditResult {
    const mappedCurrent = mapSpanThroughEdits(targetSpan, edits);
    if (!advance) return { edits, nextMode: "select", nextSpan: mappedCurrent };
    const next = adjacentEditTarget(index, targetSpan, 1);
    return next && (next.kind === "note" || next.kind === "dash")
        ? { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(next.span, edits) }
        : { edits, nextMode: "insert", nextSpan: mappedCurrent };
}

/** 在 `pos` 处插入 `text`（按需补空白），并选中插入的正文 */
function insertTextResult(
    source: string,
    pos: number,
    text: string,
    nextMode: ScoreEditResult["nextMode"] = "insert",
): ScoreEditResult {
    const { fullText, innerStart, innerEnd } = wrapInsertionText(source, pos, text);
    return {
        edits: [{ span: { start: pos, end: pos }, text: fullText }],
        nextMode,
        nextSpan: { start: innerStart, end: innerEnd },
    };
}

function applySettingEdit(
    source: string,
    index: ScoreEditIndex,
    target: ScoreEditTarget | null,
    slot: ScoreInsertSlot | undefined,
    inPlaceText: string | null,
    callText: string,
): ScoreEditResult {
    if (target && inPlaceText !== null) {
        return {
            edits: [{ span: target.span, text: inPlaceText }],
            nextMode: "select",
            nextSpan: { start: target.span.start, end: target.span.start + inPlaceText.length },
        };
    }
    const insertPos = target?.kind === "bar" ? target.unitSpan.end : target ? target.unitSpan.start : (slot ?? index.defaultInsertSlot).insertAt;
    return insertTextResult(source, insertPos, callText, target ? "select" : "insert");
}

export function applyScoreEditAction(
    source: string,
    compiled: CompileScoreResult,
    index: ScoreEditIndex,
    target: ScoreEditTarget | null,
    action: ScoreEditAction,
): ScoreEditResult {
    const { maskedSource } = preprocessSource(source);

    switch (action.type) {
        case "set-pitch": {
            if (!target) return { edits: [], nextMode: "select", nextSpan: null };
            if (target.kind === "note") {
                const edits = rewriteNotePitchInPlace(source, maskedSource, target, action.pitch, target.acc, target.octave);
                return advanceAfterPitchEdit(index, target.span, edits, action.advance !== false);
            }
            if (target.kind === "dash") {
                const edits: SourceEdit[] = [{ span: target.span, text: formatNoteWithRhythm(action.pitch, "", 0, target.rhythm, target.label) }];
                return advanceAfterPitchEdit(index, target.span, edits, action.advance !== false);
            }
            return { edits: [], nextMode: "select", nextSpan: target.span };
        }

        case "set-accidental": {
            if (target?.kind !== "note") return { edits: [], nextMode: "select", nextSpan: target?.span ?? null };
            const edits = rewriteNotePitchInPlace(source, maskedSource, target, target.pitch, target.acc === action.acc ? "" : action.acc, target.octave);
            return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(target.span, edits) };
        }

        case "adjust-octave": {
            if (target?.kind !== "note") return { edits: [], nextMode: "select", nextSpan: target?.span ?? null };
            const nextOct = stepOctave(target.octave, action.delta);
            if (nextOct === target.octave) return { edits: [], nextMode: "select", nextSpan: target.span };
            const edits = rewriteNotePitchInPlace(source, maskedSource, target, target.pitch, target.acc, nextOct);
            return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(target.span, edits) };
        }

        case "set-rhythm": {
            if (target?.kind === "note" || target?.kind === "dash") {
                const merged: RhythmSpec = { div: action.rhythm.div ?? target.rhythm.div, dot: action.rhythm.dot ?? target.rhythm.dot };
                const { edits, selectSpan } = rewriteNoteRhythmInPlace(source, compiled, index, target, merged);
                return { edits, nextMode: "select", nextSpan: selectSpan };
            }
            return { edits: [], nextMode: "select", nextSpan: target?.span ?? null };
        }

        case "toggle-symbol": {
            if (target?.kind !== "note") return { edits: [], nextMode: "select", nextSpan: target?.span ?? null };
            const { edits, selectSpan } = toggleSymbolOnNote(source, maskedSource, target, action.symbol);
            return { edits, nextMode: "select", nextSpan: selectSpan };
        }

        case "insert-grace": {
            if (target?.kind !== "note") return { edits: [], nextMode: "select", nextSpan: target?.span ?? null };
            const gracePitch = action.pitch ?? "6";
            if (action.side === "pre") {
                const hostText = source.slice(target.noteSpan.start, target.noteSpan.end);
                return {
                    edits: [{ span: target.noteSpan, text: `${gracePitch}>${hostText}` }],
                    nextMode: "select",
                    nextSpan: { start: target.noteSpan.start, end: target.noteSpan.start + gracePitch.length },
                };
            }
            const stemText = source.slice(target.stemSpan.start, target.stemSpan.end);
            const graceStart = target.stemSpan.start + stemText.length + 1;
            return {
                edits: [{ span: target.stemSpan, text: `${stemText}<${gracePitch}` }],
                nextMode: "select",
                nextSpan: { start: graceStart, end: graceStart + gracePitch.length },
            };
        }

        case "insert-note": {
            const { slot, pitch, acc = "", octave = 0, rhythm, autoBar = true } = action;
            const noteText = formatNoteWithRhythm(pitch, acc, octave, rhythm);
            let withBar = noteText;
            if (autoBar && slot.meter && slot.measureUsed.clone().add(rhythmDuration(rhythm)).equals(slot.meter.measureDuration)) {
                const tail = maskedSource.slice(slot.insertAt).trimStart();
                if (!/^(\||:\||@bar|@\|)/.test(tail)) withBar = `${noteText} |`;
            }
            return insertTextResult(source, slot.insertAt, withBar);
        }

        case "set-bar": {
            const barToken = BAR_SUGAR[action.barType] ?? "|";
            if (target?.kind === "bar") {
                const call = readCall(maskedSource, target.span.start, target.span.end);
                const typeArg = call?.closeParenSpan && call.args.find((a, idx) =>
                    a.nameSpan ? callArgName(maskedSource, a) === "type" : idx === 0);
                if (typeArg) {
                    const edits: SourceEdit[] = [{ span: typeArg.valueSpan, text: String(action.barType) }];
                    return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(target.span, edits) };
                }
                return {
                    edits: [{ span: target.span, text: barToken }],
                    nextMode: "select",
                    nextSpan: { start: target.span.start, end: target.span.start + barToken.length },
                };
            }
            const insertPos = target ? target.postGroupInsertEnd : (action.slot ?? index.defaultInsertSlot).insertAt;
            return insertTextResult(source, insertPos, barToken);
        }

        case "insert-line-break": {
            const insertPos = target ? target.postGroupInsertEnd : (action.slot ?? index.defaultInsertSlot).insertAt;
            if (isTopLevelLineBreakAllowed(maskedSource, insertPos)) {
                const start = skipSpacesBack(source, insertPos - 1) + 1;
                const end = skipSpaces(source, insertPos, source.length);
                return {
                    edits: [{ span: { start, end }, text: "\n\n" }],
                    nextMode: "insert",
                    nextSpan: { start: start + 1, end: start + 2 },
                };
            }
            return insertTextResult(source, insertPos, "@br()");
        }

        case "set-meter": {
            const { numerator, denominator } = action;
            const callText = `@meter(${numerator}, ${denominator})`;
            const inPlace = target?.kind === "meter"
                ? (source.slice(target.span.start, target.span.end).trimStart().startsWith("@") ? callText : `${numerator}/${denominator}`)
                : null;
            return applySettingEdit(source, index, target, action.slot, inPlace, callText);
        }

        case "set-key": {
            const tonality = action.tonality.trim() || "C";
            const raw = target?.kind === "key" ? source.slice(target.span.start, target.span.end).trimStart() : "";
            const inPlace = target?.kind === "key"
                ? (raw.startsWith("@key") ? `@key(${tonality})` : raw.startsWith("@1") ? `@1(${tonality})` : `1=${tonality}`)
                : null;
            return applySettingEdit(source, index, target, action.slot, inPlace, `@1(${tonality})`);
        }

        case "set-tempo": {
            const bpm = Math.max(20, Math.min(320, Math.round(action.bpm)));
            const callText = `@tempo(${bpm})`;
            const inPlace = target?.kind === "tempo"
                ? (source.slice(target.span.start, target.span.end).trimStart().startsWith("@") ? callText : String(bpm))
                : null;
            return applySettingEdit(source, index, target, action.slot, inPlace, callText);
        }

        case "reflow-bars": {
            const anchor = target ? target.span.start : (action.slot ?? index.defaultInsertSlot).insertAt;
            const edits = reflowBarsForCurrentMeter(source, index, anchor);
            return {
                edits,
                nextMode: target ? "select" : "insert",
                nextSpan: target ? mapSpanThroughEdits(target.span, edits) : null,
            };
        }

        case "reflow-lines": {
            const { type, barsPerLine, ...compileOptions } = action;
            const edits = reflowLineBreaks(source, compiled, { ...compileOptions, barsPerLine });
            let nextSpan: SourceSpan | null = target ? target.span : null;
            let next: ScoreEditResult["next"];
            if (target && edits.length > 0) {
                const nextSource = applySourceEditsToText(source, edits);
                const nextCompiled = compileScore(nextSource, compileOptions);
                const nextIndex = createScoreEditIndex(nextSource, nextCompiled);
                next = { compiled: nextCompiled, index: nextIndex };
                const findNth = <T>(oldList: readonly T[], newList: readonly T[], pred: (item: T) => boolean) => {
                    const ord = oldList.filter(pred).indexOf(target as unknown as T);
                    return ord >= 0 ? newList.filter(pred)[ord] : undefined;
                };
                const relocated = target.kind === "relation"
                    ? findNth(index.targets, nextIndex.targets, t => t.kind === "relation" && t.relationKind === target.relationKind)
                    : findNth(index.streamTargets, nextIndex.streamTargets, t => t.trackIndex === target.trackIndex && t.kind === target.kind)
                        ?? findNth(index.streamTargets, nextIndex.streamTargets, t => t.kind === target.kind);
                nextSpan = relocated?.span ?? null;
            }
            return { edits, nextMode: target && nextSpan ? "select" : "insert", nextSpan, next };
        }

        case "delete": {
            if (!target) {
                const brSpan = action.slot?.afterSpan;
                if (brSpan && !editTargetAt(index, brSpan)) {
                    const prev = [...index.streamTargets].reverse().find(t => t.unitSpan.end <= brSpan.start) ?? null;
                    const start = source[brSpan.start] === "\n" && brSpan.start > 0 && source[brSpan.start - 1] === "\n"
                        ? brSpan.start - 1
                        : brSpan.start;
                    const delSpan = source[start] === "\n" ? { start, end: brSpan.end } : deleteRangeCleanly(source, brSpan);
                    const replacement = delSpan.start > 0 && delSpan.end < source.length && !/\s/.test(source[delSpan.end]) ? " " : "";
                    const edits: SourceEdit[] = [{ span: delSpan, text: replacement }];
                    return { edits, nextMode: "insert", nextSpan: prev ? mapSpanThroughEdits(prev.span, edits) : null };
                }
                return { edits: [], nextMode: "insert", nextSpan: null };
            }
            if (target.kind === "relation") {
                const prev = [...index.streamTargets].reverse().find(t => t.span.end <= target.span.start)
                    ?? index.streamTargets[0] ?? null;
                const edits = deleteRelationCallAndOrphanLabels(source, maskedSource, target.span, target.relationKind);
                return { edits, nextMode: prev ? "select" : "insert", nextSpan: prev ? mapSpanThroughEdits(prev.span, edits) : null };
            }
            if ((target.kind === "meter" || target.kind === "key") && target.inHeader) {
                return { edits: [], nextMode: "select", nextSpan: target.span };
            }
            if (target.kind === "note" && target.isGrace && target.graceBranchParent) {
                const gp = target.graceBranchParent;
                if (countTemporalsInSubtree(gp.grace, compiled.lowering.astToTemporal) <= 1) {
                    const hostText = source.slice(gp.host.sourceSpan.start, gp.host.sourceSpan.end);
                    return {
                        edits: [{ span: gp.sourceSpan, text: hostText }],
                        nextMode: "select",
                        nextSpan: { start: gp.sourceSpan.start, end: gp.sourceSpan.start + hostText.length },
                    };
                }
            }
            const effectiveUnitSpan = target.kind === "note" && target.graceHostParent
                ? target.graceHostParent.sourceSpan
                : target.unitSpan;
            const neighbor = [...index.streamTargets].reverse().find(t => t.unitSpan.end <= effectiveUnitSpan.start)
                ?? index.streamTargets.find(t => t.span.start >= effectiveUnitSpan.end) ?? null;
            const delSpan = deleteRangeCleanly(source, effectiveUnitSpan);
            const edits: SourceEdit[] = [{ span: delSpan, text: "" }];

            if ((target.kind === "note" || target.kind === "dash") && target.label) {
                const { syntax } = analyzeScoreSyntax(source);
                const labelPos = source.indexOf(`@${target.label}`, target.stemSpan.start);
                const group = labelPos >= 0 ? labelSymbolAt(source, syntax, labelPos) : null;
                if (group) {
                    // 引用只归属最内层调用：外层 `@tuplet` 等只是容器，不随之解包
                    for (const call of new Set(group.references.map(r => callAt(syntax.calls, r.start)))) {
                        const rawName = call?.name.toLowerCase() ?? "";
                        if (!call || !isRelationKind(rawName)) continue;
                        for (const relEdit of deleteRelationCallAndOrphanLabels(source, maskedSource, call.span, rawName, syntax)) {
                            if (relEdit.span.end < delSpan.start || relEdit.span.start > delSpan.end) edits.push(relEdit);
                            else {
                                delSpan.start = Math.min(delSpan.start, relEdit.span.start);
                                delSpan.end = Math.max(delSpan.end, relEdit.span.end);
                            }
                        }
                    }
                }
            }
            return { edits, nextMode: neighbor ? "select" : "insert", nextSpan: neighbor ? mapSpanThroughEdits(neighbor.span, edits) : null };
        }
    }
}

export function applyRelationCommand(source: string, spec: RelationCommandSpec): ScoreEditResult {
    const picked = spec.targets
        .filter((t): t is NoteEditTarget | DashEditTarget => t.kind === "note" || t.kind === "dash")
        .sort((a, b) => a.span.start - b.span.start);

    if (spec.kind === "tuplet") {
        if (picked.length < 1) throw new ErrorDiagnostic("E_EDIT_TUPLET_TARGETS", "@tuplet 至少需要选择一个音符", { start: 0, end: 0 });
        const rangeSpan: SourceSpan = { start: picked[0].unitSpan.start, end: picked.at(-1)!.unitSpan.end };
        const replacement = `@tuplet({${source.slice(rangeSpan.start, rangeSpan.end)}}, ${spec.normal ?? 2})`;
        return {
            edits: [{ span: rangeSpan, text: replacement }],
            nextMode: "select",
            nextSpan: { start: rangeSpan.start, end: rangeSpan.start + replacement.length },
        };
    }

    if (picked.length < 2) throw new ErrorDiagnostic("E_EDIT_RELATION_TARGETS", "@{fn} 至少需要选择两个端点", { start: 0, end: 0 }, { fn: spec.kind });
    const endpoints = spec.kind === "tie" || spec.kind === "beam" ? picked : [picked[0], picked.at(-1)!];
    const allocated = allocateLabels(source, spec.kind[0], endpoints.filter(ep => !ep.label).length);
    let allocIndex = 0;

    const edits: SourceEdit[] = [];
    const labels = endpoints.map(ep => {
        if (ep.label) return ep.label;
        const label = allocated[allocIndex++];
        const pos = ep.labelInsertOffset;
        const afterChar = source[pos] ?? "";
        edits.push({ span: { start: pos, end: pos }, text: `@${label}${afterChar && !/[\s(){},]/.test(afterChar) ? " " : ""}` });
        return label;
    });

    const extraArg = spec.kind === "dyn" ? `, ${spec.dv ?? 24}`
        : spec.kind === "ottava" ? `, ${spec.shift ?? 1}`
        : spec.kind === "volta" ? `, ${spec.pass ?? 1}` : "";
    const callText = `@${spec.kind}(${labels.join(", ")}${extraArg})`;

    const lastEndpoint = endpoints.at(-1)!;
    const insertAt = lastEndpoint.unitSpan.end;
    const prevEdit = edits.at(-1);
    if (prevEdit && prevEdit.span.start === insertAt && prevEdit.span.end === insertAt) {
        const trail = insertAt < source.length && !/[\s)}\],]/.test(source[insertAt]) ? " " : "";
        prevEdit.text = `${prevEdit.text.trimEnd()} ${callText}${trail}`;
    } else {
        edits.push({ span: { start: insertAt, end: insertAt }, text: wrapInsertionText(source, insertAt, callText).fullText });
    }

    return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(lastEndpoint.span, edits) };
}

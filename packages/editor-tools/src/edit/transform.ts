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
    GraceNode,
    type GraceTemporal,
    type SymbolNode,
    type Track,
    analyzeScoreSyntax,
    callArgName,
    compileScore,
    isQuotedString,
    needsBraces,
    parseNoteName,
    preprocessSource,
    quoteSourceString,
    readBrace,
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
import { argumentIndexAt, callAt, labelSymbolAt } from "../language.js";
import {
    adjacentEditTarget,
    climbSingleWrappers,
    collectDeletedLabels,
    collectParenTieAttachments,
    countTemporalsInSubtree,
    createScoreEditIndex,
    editTargetAt,
    isDescendantOrSelf,
    trailingSiblingLabel,
    unwrapSymbolNode,
    type ParenTieEntry,
} from "./index-targets.js";
import { reflowLineBreaks } from "./reflow-lines.js";
import {
    allocateLabels,
    applySourceEditsToText,
    deleteRangeCleanly,
    formatNoteWithRhythm,
    formatPitchToken,
    guardSymbolBoundaries,
    isInCallArg,
    isTopLevelLineBreakAllowed,
    mapSpanThroughEdits,
    trailingSpace,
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
    const span = target.ast.sourceSpan;
    if (nextPitch === "-") return [{ span, text: "-" }];
    const unpitched = nextPitch === "0" || nextPitch === "8" || nextPitch === "9";
    const acc = unpitched ? "" : nextAcc;
    const octave = unpitched ? 0 : nextOctave;
    const call = readCall(masked, span.start, span.end);
    if (call?.span.end === span.end && call.closeParenSpan) {
        return rewriteNoteCall(source, masked, call, { name: nextPitch, acc, octave, absolute: false }, target.ast.hasDefaultAcc);
    }
    // 音名末尾的 `!`（force）不属于音高，原样保留
    const pitchToken = formatPitchToken(nextPitch, acc, octave) + (source[span.end - 1] === "!" ? "!" : "");
    let replacement = pitchToken.includes(",") && needsBraces(masked, target.ast) ? `{${pitchToken}}` : pitchToken;
    const afterChar = source[span.end] ?? "";
    if (afterChar && /[0-9A-Za-z#b',]/.test(afterChar)) {
        const parsed = parseNoteName(replacement + afterChar, 0, replacement.length + 1, false);
        if (!parsed || parsed.next !== replacement.length) replacement += " ";
    }
    return [{ span, text: replacement }];
}

/** 剥离显式 `{...}` 大括号节点的外层花括号区间 */
function unwrapBraceSpan(source: string, node: ASTNodeBase): SourceSpan {
    const s = node.sourceSpan;
    return node instanceof ASTBraceNode && source[s.start] === "{" && source[s.end - 1] === "}"
        ? { start: s.start + 1, end: s.end - 1 }
        : s;
}

/** 查找包裹在 `node`（如 `@up/@down`）外层的单音 `@div/@dot` 包装 */
function outerRhythmOf(node: ASTNodeBase): ASTFunctionNode | undefined {
    let outer: ASTFunctionNode | undefined;
    for (let cur: ASTNodeBase | null = node.parent; cur; cur = cur.parent) {
        if (cur instanceof ASTFunctionNode && (cur.callName === "div" || cur.callName === "dot")) outer = cur;
        else if (!(cur instanceof ASTBraceNode)) break;
    }
    return outer;
}

/** 重写音符或延长线的时值主体（保留内部原有的 `@label` 绑定） */
function formatStemSlice(source: string, member: NoteEditTarget | DashEditTarget, rhythm: RhythmSpec): string {
    const baseText = source.slice(member.ast.sourceSpan.start, member.ast.sourceSpan.end);
    const lSpan = member.labelNode?.sourceSpan;
    const internalLabel = lSpan && lSpan.start >= member.span.start && lSpan.end <= member.span.end
        ? `@${member.labelNode!.label}` : "";
    return `${baseText}${"/".repeat(rhythm.div)}${".".repeat(rhythm.dot)}${internalLabel}`;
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
        const innerSpan = unwrapBraceSpan(source, sharedDiv.content);

        const members = index.streamTargets.filter((t): t is NoteEditTarget | DashEditTarget =>
            (t.kind === "note" || t.kind === "dash")
            && !(t.kind === "note" && t.graceBranchParent)
            && !t.chordParent
            && t.span.start >= innerSpan.start && t.span.end <= innerSpan.end
        );
        if (members.length > 0) {
            const innerEdits: SourceEdit[] = [];
            for (const nested of allSharedDivs.slice(1)) {
                const { start: nStart, end: nEnd } = unwrapBraceSpan(source, nested.content);
                if (nested.sourceSpan.start < nStart) innerEdits.push({ span: { start: nested.sourceSpan.start - innerSpan.start, end: nStart - innerSpan.start }, text: "" });
                if (nEnd < nested.sourceSpan.end) innerEdits.push({ span: { start: nEnd - innerSpan.start, end: nested.sourceSpan.end - innerSpan.start }, text: "" });
            }

            let targetRelSpan: SourceSpan = { start: target.span.start - innerSpan.start, end: target.span.end - innerSpan.start };
            for (const member of members) {
                const isTarget = member.span.start === target.span.start && member.span.end === target.span.end;
                const relSpan: SourceSpan = { start: member.span.start - innerSpan.start, end: member.span.end - innerSpan.start };
                innerEdits.push({ span: relSpan, text: formatStemSlice(source, member, isTarget ? rhythm : member.rhythm) });
                if (isTarget) targetRelSpan = relSpan;
            }
            const innerSlice = source.slice(innerSpan.start, innerSpan.end);
            const guardedInner = guardSymbolBoundaries(innerSlice, innerEdits);
            const replacedInner = applySourceEditsToText(innerSlice, guardedInner);
            const mappedRel = mapSpanThroughEdits(targetRelSpan, guardedInner);
            return {
                edits: guardSymbolBoundaries(source, [{ span: sharedDiv.sourceSpan, text: replacedInner }]),
                selectSpan: { start: sharedDiv.sourceSpan.start + mappedRel.start, end: sharedDiv.sourceSpan.start + mappedRel.end },
            };
        }
    }

    const newStem = formatStemSlice(source, target, rhythm);
    const outerRhythm = target.kind === "note" && target.foldAst && !target.chordParent ? outerRhythmOf(target.foldAst) : undefined;
    if (outerRhythm) {
        let inner: ASTNodeBase = outerRhythm;
        while (inner instanceof ASTFunctionNode && (inner.callName === "div" || inner.callName === "dot") && inner.children?.[0]) {
            inner = inner.children[0];
        }
        const needsGrouping = (outerRhythm.parent instanceof ASTFunctionNode
            && (outerRhythm.parent.callName === "grace" || outerRhythm.parent.callName === "up"
                || outerRhythm.parent.callName === "down" || outerRhythm.parent.callName === "slide"))
            || Boolean(trailingSiblingLabel(outerRhythm));
        const innerSpan = needsGrouping ? inner.sourceSpan : unwrapBraceSpan(source, inner);
        const innerSlice = source.slice(innerSpan.start, innerSpan.end);
        const relStart = target.span.start - innerSpan.start;
        const relEnd = target.span.end - innerSpan.start;
        const updated = innerSlice.slice(0, relStart) + newStem + innerSlice.slice(relEnd);
        return {
            edits: guardSymbolBoundaries(source, [{ span: outerRhythm.sourceSpan, text: updated }]),
            selectSpan: { start: outerRhythm.sourceSpan.start + relStart, end: outerRhythm.sourceSpan.start + relStart + newStem.length },
        };
    }

    const edits: SourceEdit[] = source.slice(target.span.start, target.span.end) !== newStem
        ? [{ span: target.span, text: newStem }]
        : [];
    return { edits, selectSpan: { start: target.span.start, end: target.span.start + newStem.length } };
}

const DYNAMIC_SYMBOL_RE = /^(?:p+|f+|mp|mf)$/i;
const GREEDY_TOKEN_END_RE = /(?:@|\$)[^\s(){},]+$/;

/** 仅当实参值包含会破坏调用语法的分隔符/引号/空白或为空时加双引号编码 */
function formatCallArgValue(value: string): string {
    return value === "" || /[\s,(){}"=%\\]/.test(value) ? quoteSourceString(value) : value;
}

/**
 * AST 改写原语 1：按声明槽位原位改写闭合的显式 `@fn(...)` 实参。
 * 保留原有引号、额外命名参数与排版，缺失槽位在右括号前以 `name=value` 追加；后续新功能可直接复用。
 */
function rewriteCallArgs(
    source: string,
    masked: string,
    span: SourceSpan,
    updates: readonly { index: number; name: string; value: string }[],
    expectedNames: readonly string[],
): SourceEdit[] | null {
    if (source[span.start] !== "@") return null;
    const call = readCall(masked, span.start, span.end);
    if (!call?.closeParenSpan || call.span.end !== span.end || !expectedNames.includes(call.name.toLowerCase())) return null;

    const edits: SourceEdit[] = [];
    const additions: string[] = [];
    for (const { index, name, value } of updates) {
        const v = call.args
            .filter((a, i) => a.nameSpan
                ? callArgName(masked, a) === name
                : i === index && a.valueSpan.start < a.valueSpan.end)
            .at(-1)?.valueSpan;
        if (v) {
            const quoted = isQuotedString(source, v.start, v.end);
            const targetSpan = quoted ? { start: v.start + 1, end: v.end - 1 } : v;
            const text = quoted ? quoteSourceString(value).slice(1, -1) : formatCallArgValue(value);
            if (source.slice(targetSpan.start, targetSpan.end) !== text) edits.push({ span: targetSpan, text });
        } else {
            additions.push(`${name}=${formatCallArgValue(value)}`);
        }
    }
    if (additions.length > 0) {
        const pos = call.closeParenSpan.start;
        const before = masked.slice(call.openParenSpan.end, pos).trimEnd();
        const sep = before ? (before.endsWith(",") ? " " : ", ") : "";
        edits.push({ span: { start: pos, end: pos }, text: `${sep}${additions.join(", ")}` });
    }
    return edits;
}

/**
 * AST 改写原语 2：从 `@up`/`@down` 折叠节点中移除指定非宿主成员（装饰符号或和弦非根音）。
 * 全量清空显式 `@up(host, ...)`/`@down(host, ...)` 且无独立折叠标签时整层拆包还原为宿主。
 */
function removeFoldMembers(
    source: string, masked: string, foldAst: ASTFunctionNode, members: readonly ASTNodeBase[],
): SourceEdit[] | null {
    const hostNode = foldAst.children?.[0];
    if (members.length === 0 || !hostNode) return [];
    const sorted = [...members].sort((a, b) => a.sourceSpan.start - b.sourceSpan.start);
    const { start: foldStart, end: foldEnd } = foldAst.sourceSpan;

    const allRemoved = sorted.length === (foldAst.children?.length ?? 0) - 1;
    const call = source[foldStart] === "@" && allRemoved ? readCall(masked, foldStart, foldEnd) : null;
    if (call?.closeParenSpan && call.span.end === foldEnd && /^(?:up|down)$/i.test(call.name)
        && !(foldAst.label && ASTFunctionNode.findLabelable(hostNode)?.label)) {
        const host = call.args.find(a => !a.nameSpan && a.span.start <= hostNode.sourceSpan.start && a.span.end >= hostNode.sourceSpan.end)?.span;
        if (host && host.end <= sorted[0].sourceSpan.start) {
            return [{ span: foldAst.sourceSpan, text: source.slice(host.start, host.end) }];
        }
    }

    const hostEnd = hostNode.sourceSpan.end;
    const spans: SourceSpan[] = [];
    for (const child of sorted) {
        const { start: symStart, end: symEnd } = child.sourceSpan;
        let op = symStart - 1;
        while (op >= foldStart && /\s/.test(masked[op])) op--;
        const ch = op >= foldStart ? masked[op] : "";
        if (ch !== "^" && ch !== "_" && ch !== ",") return null;
        const start = ch === "," ? op : skipSpacesBack(source, op - 1, hostEnd) + 1;
        const last = spans[spans.length - 1];
        if (last && start <= last.end) last.end = Math.max(last.end, symEnd);
        else spans.push({ start, end: symEnd });
    }
    if (spans[0]?.start === hostEnd && (source[hostEnd] === "^" || source[hostEnd] === "_")) {
        spans[0].end = skipSpaces(source, spans[0].end, foldEnd);
    }
    return spans.map(span => ({ span, text: "" }));
}

/**
 * 在音符上挂载或卸载装饰符号（普通符号默认上方 `^$staccato`，力度记号默认下方 `_$p`）：
 * - 力度族（`p+` / `f+` / `mp` / `mf`）互斥：切换时原位替换（保留 `^`/`_` 方向）并清理多余力度，再点同力度卸载全部力度
 * - `$symbol` 与 `@label` 词法器均吞到空白为止，追加时在其后补空格分隔。
 */
function toggleSymbolOnNote(
    source: string, masked: string, target: NoteEditTarget, symbolName: string, syntax?: SyntaxAnalysis,
): SourceEdit[] {
    const normalized = symbolName.replace(/^\$/, "");
    const lower = normalized.toLowerCase();
    const foldAst = target.foldAst;
    const entries = (foldAst?.children ?? []).slice(1)
        .map(child => ({ child, sym: unwrapSymbolNode(child) }))
        .filter((e): e is { child: ASTNodeBase; sym: SymbolNode } => e.sym !== null)
        .sort((a, b) => a.child.sourceSpan.start - b.child.sourceSpan.start);

    const isDyn = DYNAMIC_SYMBOL_RE.test(lower);
    const same = entries.filter(e => e.sym.definition!.name.toLowerCase() === lower);
    const dynamics = isDyn ? entries.filter(e => DYNAMIC_SYMBOL_RE.test(e.sym.definition!.name)) : [];
    const finish = (edits: SourceEdit[]) => guardSymbolBoundaries(source, edits);
    if (same.length > 0) return finish(removeFoldMembers(source, masked, foldAst!, (isDyn ? dynamics : same).map(e => e.child)) ?? []);
    if (dynamics.length > 0) {
        const { sym } = dynamics[0];
        const symSpan = sym.sourceSpan;
        const replaceEdits = source[symSpan.start] === "$"
            ? [{ span: { start: symSpan.start + 1, end: symSpan.end }, text: normalized }]
            : rewriteCallArgs(source, masked, symSpan, [{ index: 0, name: "name", value: normalized }], ["symbol"]);
        const extra = replaceEdits ? removeFoldMembers(source, masked, foldAst!, dynamics.slice(1).map(d => d.child)) : null;
        return replaceEdits && extra ? finish([...replaceEdits, ...extra]) : [];
    }

    const op = isDyn ? "_" : "^";
    const anchorStart = foldAst ? foldAst.sourceSpan.start : target.unitSpan.start;
    const insertPos = foldAst ? foldAst.sourceSpan.end : target.unitSpan.end;
    const needsSpace = GREEDY_TOKEN_END_RE.test(source.slice(foldAst ? anchorStart : target.span.start, insertPos));
    const nextCh = masked[skipSpaces(masked, insertPos, masked.length)] ?? "";
    const trailingLabel = foldAst ? trailingSiblingLabel(foldAst) : undefined;
    if (/[/.><&]/.test(nextCh) || (trailingLabel && trailingLabel.target === foldAst && nextCh !== "}")) {
        return [
            { span: { start: anchorStart, end: anchorStart }, text: "{" },
            { span: { start: insertPos, end: insertPos }, text: `${needsSpace ? " " : ""}${op}$${normalized}}` },
        ];
    }
    return finish([{ span: { start: insertPos, end: insertPos }, text: `${needsSpace ? " " : ""}${op}$${normalized}` }]);
}

/**
 * 删除多音关系调用（`@tie` / `@gliss` / `@tuplet` 等）：
 * - 对 `@tuplet({1 2 3}, 2)` 解包还原内部音符序列，不误删音符本身
 * - 对基于 `@label` 引用的关系函数，若某 `@label` 声明在排除本次待删调用后不再被引用，则级联清理该孤立标签声明
 */
function deleteRelationCallAndOrphanLabels(
    source: string,
    maskedSource: string,
    callSpan: SourceSpan,
    relationKind?: string,
    syntax: SyntaxAnalysis = analyzeScoreSyntax(source).syntax,
    deletedCallSpans: readonly SourceSpan[] = [callSpan],
): SourceEdit[] {
    const call = readCall(maskedSource, callSpan.start, callSpan.end);
    if (relationKind === "tuplet" && call && call.args.length >= 1) {
        const cSpan = call.args[0].valueSpan;
        const s = skipSpaces(source, cSpan.start, cSpan.end);
        const e = skipSpacesBack(source, cSpan.end - 1, s) + 1;
        const hasBraces = source[s] === "{" && readBrace(maskedSource, s, e) === e - 1;
        const inner = (hasBraces ? source.slice(s + 1, e - 1) : source.slice(s, e)).trim();
        return [{ span: callSpan, text: inner }];
    }
    const edits: SourceEdit[] = [{ span: deleteRangeCleanly(source, callSpan), text: "" }];
    if (!call) return edits;
    const removed = new Set<number>();
    const isOutsideDeleted = (r: SourceSpan) => !deletedCallSpans.some(c => r.start >= c.start && r.end <= c.end);
    for (const arg of call.args) {
        if (arg.nameSpan) continue;
        const group = labelSymbolAt(source, syntax, arg.valueSpan.start);
        if (!group || group.references.some(isOutsideDeleted)) continue;
        const start = group.declaration.start - 1;
        if (!removed.has(start)) {
            removed.add(start);
            edits.push({ span: { start, end: group.declaration.end }, text: "" });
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
        && !(t.kind === "note" && t.graceBranchParent) && !t.chordParent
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
        const insertPos = item.enclosingTupletSpan ? Math.max(item.postGroupInsertEnd, item.enclosingTupletSpan.end) : item.postGroupInsertEnd;
        edits.push({ span: { start: insertPos, end: insertPos }, text: " |" });
    }
    return guardSymbolBoundaries(source, edits);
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
    syntax: SyntaxAnalysis,
    pos: number,
    text: string,
    nextMode: ScoreEditResult["nextMode"] = "insert",
): ScoreEditResult {
    const { fullText, innerStart, innerEnd } = wrapInsertionText(source, pos, text, syntax);
    return {
        edits: [{ span: { start: pos, end: pos }, text: fullText }],
        nextMode,
        nextSpan: { start: innerStart, end: innerEnd },
    };
}

function applySettingEdit(
    source: string,
    masked: string,
    syntax: SyntaxAnalysis,
    index: ScoreEditIndex,
    target: ScoreEditTarget | null,
    slot: ScoreInsertSlot | undefined,
    matchKind: "meter" | "key" | "tempo",
    callNames: readonly string[],
    updates: readonly { index: number; name: string; value: string }[],
    sugarText: string,
    callText: string,
): ScoreEditResult {
    if (target?.kind === matchKind) {
        const edits = source[target.span.start] === "@"
            ? (rewriteCallArgs(source, masked, target.span, updates, callNames) ?? [])
            : [{ span: target.span, text: sugarText }];
        return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(target.span, edits) };
    }
    const insertPos = target?.kind === "bar" ? target.unitSpan.end : target ? target.unitSpan.start : (slot ?? index.defaultInsertSlot).insertAt;
    return insertTextResult(source, syntax, insertPos, callText, target ? "select" : "insert");
}

interface DeleteEditItem { span: SourceSpan; text: string; strictGap?: boolean }

/** 若 `pos` 处于未加 `{...}` 保护的调用实参顶层，返回该实参的值区间 */
function bareCallArgAt(source: string, maskedSource: string, pos: number, syntax: SyntaxAnalysis): SourceSpan | null {
    if (!isInCallArg(source, pos, syntax)) return null;
    const call = callAt(syntax.calls, pos);
    const span = call?.args[argumentIndexAt(call, pos)]?.valueSpan;
    return span && !(source[span.start] === "{" && readBrace(maskedSource, span.start, span.end) === span.end - 1) ? span : null;
}

/** 合并相邻/重叠的删除补丁，消除残留空白并保护词法空格 */
function finalizeDeleteEdits(source: string, items: DeleteEditItem[]): SourceEdit[] {
    items.sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end);
    const merged: DeleteEditItem[] = [];
    for (const cur of items) {
        const prev = merged.at(-1);
        if (prev && prev.text === "" && cur.text === "") {
            if (cur.span.start <= prev.span.end || /^[^\S\n]+$/.test(source.slice(prev.span.end, cur.span.start))) {
                prev.span.end = Math.max(prev.span.end, cur.span.end);
                prev.strictGap ||= cur.strictGap;
                continue;
            }
        }
        merged.push(cur);
    }
    const isHSpace = (ch: string) => ch !== "" && ch !== "\n" && ch !== "\r" && /\s/.test(ch);
    return guardSymbolBoundaries(source, merged.map((e, i) => {
        if (e.text !== "" || e.span.start >= e.span.end) return { span: e.span, text: e.text };
        let { start, end } = e.span;
        const l0 = source[start - 1] ?? "", r0 = source[end] ?? "";
        if ((!l0 || l0 === "\n" || l0 === "\r" || isHSpace(l0)) && isHSpace(r0)) {
            end = Math.min(i + 1 < merged.length ? merged[i + 1].span.start : source.length, skipSpaces(source, end, source.length));
        } else if ((!r0 || r0 === "\n" || r0 === "\r") && isHSpace(l0)) {
            start = Math.max(i > 0 ? merged[i - 1].span.end : 0, skipSpacesBack(source, start - 1) + 1);
        }
        const l = source[start - 1] ?? "", r = source[end] ?? "";
        const needSpace = Boolean(l && r) && !/[\s({]/.test(l) && !/[\s)},]/.test(r)
            && (e.strictGap || GREEDY_TOKEN_END_RE.test(source.slice(0, start)) || !/[/.^_@]/.test(r));
        return { span: { start, end }, text: needSpace ? " " : "" };
    }));
}

/** 构造删除一对 `()` 连音线的编辑项；裸调用实参内暴露逗号时对整个实参补 `{...}` 保护 */
function deleteParenPair(
    source: string,
    maskedSource: string,
    open: SourceSpan,
    close: SourceSpan,
    syntax: SyntaxAnalysis,
    wrappedArgs = new Set<number>(),
): DeleteEditItem[] {
    const items: DeleteEditItem[] = [
        { span: { ...open }, text: "", strictGap: true },
        { span: { ...close }, text: "", strictGap: true },
    ];
    const argSpan = source.slice(open.end, close.start).includes(",") ? bareCallArgAt(source, maskedSource, open.start, syntax) : null;
    if (argSpan && !wrappedArgs.has(argSpan.start)) {
        wrappedArgs.add(argSpan.start);
        items.push({ span: { start: argSpan.start, end: argSpan.start }, text: "{" });
        items.push({ span: { start: argSpan.end, end: argSpan.end }, text: "}" });
    }
    return items;
}

/** 收集删去 `deletedRoot` 后剩余端点不足 2 个或交叠支点清空的成对 `()` 连音线 */
function collectBrokenParenTies(compiled: CompileScoreResult, deletedRoot: ASTNodeBase): ParenTieEntry[] {
    const affected = collectParenTieAttachments(compiled).filter(({ open, close, first, last }) =>
        !(open.start >= deletedRoot.sourceSpan.start && close.end <= deletedRoot.sourceSpan.end)
        && (isDescendantOrSelf(first.ast, deletedRoot) || isDescendantOrSelf(last.ast, deletedRoot))
    );
    if (affected.length === 0) return [];
    const ordersByTrack = new Map<Track, Set<number>>();
    const add = (n: TemporalNodeBase) => {
        const t = n.visual ? ASTFunctionNode.findLabelable(n.ast) : null;
        const ep = t === n.ast ? n : t ? compiled.lowering.astToTemporal.get(t)?.at(-1) : undefined;
        if (!ep?.visual || ep.track !== n.track || isDescendantOrSelf(ep.ast, deletedRoot)) return;
        (ordersByTrack.get(ep.track) ?? ordersByTrack.set(ep.track, new Set()).get(ep.track)!).add(ep.order);
    };
    for (const col of compiled.lowering.columns) for (const n of col) add(n);
    for (const list of compiled.lowering.astToTemporal.values()) {
        for (const n of list) if (n.ast instanceof GraceNode) for (const g of (n as GraceTemporal).graces) add(g);
    }
    const count = (t: Track, lo: number, hi: number) => [...(ordersByTrack.get(t) ?? [])].filter(o => o >= lo && o <= hi).length;
    const kept = affected.filter(t => count(t.first.track, t.first.order, t.last.order) >= 2);
    const broken = new Set(affected.filter(t => !kept.includes(t)));
    // 核心番茄 FIFO 规则保证交叠连续连音共享唯一支点（a.last === b.first）
    for (const a of kept) for (const b of kept) {
        if (a.last === b.first && isDescendantOrSelf(a.last.ast, deletedRoot)) { broken.add(a); broken.add(b); }
    }
    return [...broken];
}

/**
 * AST 改写原语 3：收集 `deletedRoot` 子树关联标签，级联清理其引用的失效关系、孤立标签与失效的 `()` 连音线，
 * 并合并相邻/重叠的删除补丁、保护词法空格。
 */
function deleteWithOrphanCleanup(
    source: string,
    maskedSource: string,
    compiled: CompileScoreResult,
    deletedRoot: ASTNodeBase,
    baseEdits: readonly SourceEdit[],
    syntax: SyntaxAnalysis,
): SourceEdit[] {
    const items: DeleteEditItem[] = baseEdits.map(e => ({ span: { ...e.span }, text: e.text }));
    const delLabels = collectDeletedLabels(compiled.ast, deletedRoot);
    for (const l of delLabels) {
        if (!baseEdits.some(e => l.sourceSpan.start >= e.span.start && l.sourceSpan.end <= e.span.end)) {
            items.push({ span: deleteRangeCleanly(source, l.sourceSpan), text: "" });
        }
    }
    const calls = new Set<SyntaxAnalysis["calls"][number]>();
    for (const label of delLabels) {
        const group = labelSymbolAt(source, syntax, label.sourceSpan.start);
        // 引用只归属最内层调用：外层 `@tuplet` 等只是容器，不随之解包
        for (const r of group?.references ?? []) {
            const call = callAt(syntax.calls, r.start);
            if (call && isRelationKind(call.name.toLowerCase())) calls.add(call);
        }
    }
    const deletedCallSpans = [...calls].map(c => c.span);
    for (const call of calls) {
        for (const e of deleteRelationCallAndOrphanLabels(source, maskedSource, call.span, call.name.toLowerCase(), syntax, deletedCallSpans)) {
            items.push({ span: { ...e.span }, text: e.text });
        }
    }
    const wrappedArgs = new Set<number>();
    for (const { open, close } of collectBrokenParenTies(compiled, deletedRoot)) {
        items.push(...deleteParenPair(source, maskedSource, open, close, syntax, wrappedArgs));
    }
    return finalizeDeleteEdits(source, items);
}

export function applyScoreEditAction(
    source: string,
    compiled: CompileScoreResult,
    index: ScoreEditIndex,
    target: ScoreEditTarget | null,
    action: ScoreEditAction,
): ScoreEditResult {
    const maskedSource = compiled.maskedSource.length === source.length
        ? compiled.maskedSource
        : preprocessSource(source).maskedSource;
    let cachedSyntax: SyntaxAnalysis | undefined;
    const getSyntax = () => (cachedSyntax ??= analyzeScoreSyntax(source).syntax);

    switch (action.type) {
        case "set-pitch": {
            if (!target) return { edits: [], nextMode: "select", nextSpan: null };
            if (target.kind === "note") {
                const edits = rewriteNotePitchInPlace(source, maskedSource, target, action.pitch, target.acc, target.octave);
                return advanceAfterPitchEdit(index, target.span, edits, action.advance !== false);
            }
            if (target.kind === "dash") {
                const edits: SourceEdit[] = [{ span: target.ast.sourceSpan, text: action.pitch }];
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
            const edits = toggleSymbolOnNote(source, maskedSource, target, action.symbol, getSyntax());
            return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(target.span, edits) };
        }

        case "insert-grace": {
            if (target?.kind !== "note") return { edits: [], nextMode: "select", nextSpan: target?.span ?? null };
            const gracePitch = action.pitch ?? "6";
            const hostSpan = target.unitSpan;
            const hostText = source.slice(hostSpan.start, hostSpan.end);
            const inInfixChord = Boolean(target.chordParent) && !isInCallArg(source, hostSpan.start, getSyntax());
            if (action.side === "pre") {
                const text = inInfixChord ? `{${gracePitch}>${hostText}}` : `${gracePitch}>${hostText}`;
                const start = hostSpan.start + (inInfixChord ? 1 : 0);
                return { edits: [{ span: hostSpan, text }], nextMode: "select", nextSpan: { start, end: start + gracePitch.length } };
            }
            if (inInfixChord) {
                const graceStart = hostSpan.start + hostText.length + 2;
                return { edits: [{ span: hostSpan, text: `{${hostText}<${gracePitch}}` }], nextMode: "select", nextSpan: { start: graceStart, end: graceStart + gracePitch.length } };
            }
            const alreadyBraced = source[hostSpan.start] === "{" && source[hostSpan.end - 1] === "}";
            const fold = !target.chordParent && !alreadyBraced && target.foldAst && !outerRhythmOf(target.foldAst) ? target.foldAst : undefined;
            const needsWrap = Boolean(fold && readCall(maskedSource, fold.sourceSpan.start, fold.sourceSpan.end)?.span.end !== fold.sourceSpan.end);
            const prefix = needsWrap ? `{${hostText}}` : `${hostText}${GREEDY_TOKEN_END_RE.test(hostText) ? " " : ""}`;
            const graceStart = hostSpan.start + prefix.length + 1;
            return { edits: [{ span: hostSpan, text: `${prefix}<${gracePitch}` }], nextMode: "select", nextSpan: { start: graceStart, end: graceStart + gracePitch.length } };
        }

        case "insert-note": {
            const { slot, pitch, acc = "", octave = 0, rhythm, autoBar = true } = action;
            const noteText = formatNoteWithRhythm(pitch, acc, octave, rhythm);
            let withBar = noteText;
            if (autoBar && slot.meter && slot.measureUsed.clone().add(rhythmDuration(rhythm)).equals(slot.meter.measureDuration)) {
                const tail = maskedSource.slice(slot.insertAt).trimStart();
                if (!/^(\||:\||@bar|@\|)/.test(tail)) withBar = `${noteText} |`;
            }
            return insertTextResult(source, getSyntax(), slot.insertAt, withBar);
        }

        case "set-bar": {
            const barToken = BAR_SUGAR[action.barType] ?? "|";
            if (target?.kind === "bar") {
                const edits = source[target.span.start] === "@"
                    ? (rewriteCallArgs(source, maskedSource, target.span, [{ index: 0, name: "type", value: String(action.barType) }], ["bar"]) ?? [])
                    : [{ span: target.span, text: barToken }];
                return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(target.span, edits) };
            }
            const insertPos = target ? target.postGroupInsertEnd : (action.slot ?? index.defaultInsertSlot).insertAt;
            return insertTextResult(source, getSyntax(), insertPos, barToken);
        }

        case "insert-line-break": {
            const syntax = getSyntax();
            const insertPos = target ? target.postGroupInsertEnd : (action.slot ?? index.defaultInsertSlot).insertAt;
            if (isTopLevelLineBreakAllowed(source, insertPos, syntax)) {
                const start = skipSpacesBack(source, insertPos - 1) + 1;
                const end = skipSpaces(source, insertPos, source.length);
                return {
                    edits: [{ span: { start, end }, text: "\n\n" }],
                    nextMode: "insert",
                    nextSpan: { start: start + 1, end: start + 2 },
                };
            }
            return insertTextResult(source, syntax, insertPos, "@br()");
        }

        case "set-meter": {
            const { numerator, denominator } = action;
            return applySettingEdit(
                source, maskedSource, getSyntax(), index, target, action.slot, "meter", ["meter"],
                [{ index: 0, name: "num", value: String(numerator) }, { index: 1, name: "den", value: String(denominator) }],
                `${numerator}/${denominator}`, `@meter(${numerator}, ${denominator})`,
            );
        }

        case "set-key": {
            const tonality = action.tonality.trim() || "C";
            return applySettingEdit(
                source, maskedSource, getSyntax(), index, target, action.slot, "key", ["key", "1"],
                [{ index: 0, name: "tonality", value: tonality }],
                `1=${tonality}`, `@1(${formatCallArgValue(tonality)})`,
            );
        }

        case "set-tempo": {
            const bpm = Math.max(20, Math.min(320, Math.round(action.bpm)));
            return applySettingEdit(
                source, maskedSource, getSyntax(), index, target, action.slot, "tempo", ["tempo"],
                [{ index: 0, name: "bpm", value: String(bpm) }],
                String(bpm), `@tempo(${bpm})`,
            );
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
                    ? findNth(index.targets, nextIndex.targets, t =>
                        t.kind === "relation"
                        && t.trackIndex === target.trackIndex
                        && t.relationKind === target.relationKind
                        && Boolean(t.sourceSpans?.length) === Boolean(target.sourceSpans?.length))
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
            const selectNeighbor = (beforeEnd: number, afterStart: number, edits: SourceEdit[]): ScoreEditResult => {
                const neighbor = [...index.streamTargets].reverse().find(t => t.unitSpan.end <= beforeEnd)
                    ?? index.streamTargets.find(t => t.span.start >= afterStart) ?? null;
                return { edits, nextMode: neighbor ? "select" : "insert", nextSpan: neighbor ? mapSpanThroughEdits(neighbor.span, edits) : null };
            };
            if (target.kind === "relation") {
                const items = target.sourceSpans?.length === 2
                    ? deleteParenPair(source, maskedSource, target.sourceSpans[0], target.sourceSpans[1], getSyntax())
                    : deleteRelationCallAndOrphanLabels(source, maskedSource, target.span, target.relationKind, getSyntax()).map(e => ({ span: { ...e.span }, text: e.text }));
                return selectNeighbor(target.span.start, 0, finalizeDeleteEdits(source, items));
            }
            if ((target.kind === "meter" || target.kind === "key") && target.inHeader) {
                return { edits: [], nextMode: "select", nextSpan: target.span };
            }
            const syntax = getSyntax();
            if (target.kind === "note" && target.graceBranchParent) {
                const gp = target.graceBranchParent;
                if (countTemporalsInSubtree(gp.grace, compiled.lowering.astToTemporal) <= 1) {
                    const baseEdits: SourceEdit[] = [{ span: gp.sourceSpan, text: source.slice(gp.host.sourceSpan.start, gp.host.sourceSpan.end) }];
                    const edits = deleteWithOrphanCleanup(source, maskedSource, compiled, gp.grace, baseEdits, syntax);
                    return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(gp.host.sourceSpan, edits) };
                }
            }
            if (target.kind === "note" && target.chordParent) {
                const { fold, child } = target.chordParent;
                const foldEdits = removeFoldMembers(source, maskedSource, fold, [child]);
                if (!foldEdits) return { edits: [], nextMode: "select", nextSpan: target.span };
                const edits = deleteWithOrphanCleanup(source, maskedSource, compiled, child, foldEdits, syntax);
                return selectNeighbor(target.span.start, target.unitSpan.end, edits);
            }
            const deletedAst = target.kind === "note"
                ? target.graceHostParent ?? climbSingleWrappers(target.foldAst ?? target.ast)
                : climbSingleWrappers(target.ast);
            const edits = deleteWithOrphanCleanup(
                source, maskedSource, compiled, deletedAst,
                [{ span: deleteRangeCleanly(source, deletedAst.sourceSpan), text: "" }],
                syntax,
            );
            return selectNeighbor(deletedAst.sourceSpan.start, deletedAst.sourceSpan.end, edits);
        }
    }
}

export function applyRelationCommand(source: string, spec: RelationCommandSpec): ScoreEditResult {
    const picked = spec.targets
        .filter((t): t is NoteEditTarget | DashEditTarget => t.kind === "note" || t.kind === "dash")
        .sort((a, b) => a.span.start - b.span.start);

    if (spec.kind === "tuplet") {
        if (picked.length < 1) throw new ErrorDiagnostic("E_EDIT_TUPLET_TARGETS", "@tuplet 至少需要选择一个音符", { start: 0, end: 0 });
        const { maskedSource } = preprocessSource(source);
        const start = picked[0].unitSpan.start;
        let end = picked.at(-1)!.unitSpan.end, depth = 0, brace = 0;
        for (let i = start; i < end; i++) {
            const ch = maskedSource[i];
            if (ch === "{") brace++; else if (ch === "}" && brace > 0) brace--;
            else if (brace === 0 && ch === "(") depth++; else if (brace === 0 && ch === ")") depth--;
        }
        for (let p = end; depth > 0;) {
            while (p < maskedSource.length && /\s/.test(maskedSource[p])) p++;
            if (maskedSource[p] !== ")") break;
            end = ++p;
            depth--;
        }
        const replacement = `@tuplet({${source.slice(start, end)}}, ${spec.normal ?? 2})`;
        const edits: SourceEdit[] = [{ span: { start, end }, text: replacement }];
        const argSpan = depth !== 0 ? bareCallArgAt(source, maskedSource, start, analyzeScoreSyntax(source).syntax) : null;
        if (argSpan) {
            edits.unshift({ span: { start: argSpan.start, end: argSpan.start }, text: "{" });
            edits.push({ span: { start: argSpan.end, end: argSpan.end }, text: "}" });
        }
        const guarded = guardSymbolBoundaries(source, edits);
        const repStart = start + (argSpan ? 1 : 0);
        return { edits: guarded, nextMode: "select", nextSpan: { start: repStart, end: repStart + replacement.length } };
    }

    if (picked.length < 2) throw new ErrorDiagnostic("E_EDIT_RELATION_TARGETS", "@{fn} 至少需要选择两个端点", { start: 0, end: 0 }, { fn: spec.kind });
    const { syntax } = analyzeScoreSyntax(source);
    const endpoints = spec.kind === "tie" || spec.kind === "beam" ? picked : [picked[0], picked.at(-1)!];
    const allocated = allocateLabels(source, spec.kind[0], endpoints.filter(ep => !ep.labelNode).length);
    let allocIndex = 0;

    const edits: SourceEdit[] = [];
    const labels = endpoints.map(ep => {
        if (ep.labelNode) return ep.labelNode.label;
        const label = allocated[allocIndex++];
        const pos = ep.span.end;
        const afterChar = source[pos] ?? "";
        edits.push({ span: { start: pos, end: pos }, text: `@${label}${afterChar && !/[\s){},]/.test(afterChar) ? " " : ""}` });
        return label;
    });

    const extraArg = spec.kind === "dyn" ? `, ${spec.dv ?? 24}`
        : spec.kind === "ottava" ? `, ${spec.shift ?? 1}`
        : spec.kind === "volta" ? `, ${spec.pass ?? 1}` : "";
    const callText = `@${spec.kind}(${labels.join(", ")}${extraArg})`;

    const lastEndpoint = endpoints.at(-1)!;
    const insertAt = lastEndpoint.postGroupInsertEnd;
    const prevEdit = edits.at(-1);
    if (prevEdit && prevEdit.span.start === insertAt && prevEdit.span.end === insertAt) {
        prevEdit.text = `${prevEdit.text.trimEnd()} ${callText}${trailingSpace(source, insertAt, syntax)}`;
    } else {
        edits.push({ span: { start: insertAt, end: insertAt }, text: wrapInsertionText(source, insertAt, callText, syntax).fullText });
    }

    const guarded = guardSymbolBoundaries(source, edits);
    return { edits: guarded, nextMode: "select", nextSpan: mapSpanThroughEdits(lastEndpoint.span, guarded) };
}

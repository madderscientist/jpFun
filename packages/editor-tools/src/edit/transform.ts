/**
 * 源码无损改写引擎（AST / SourceSpan Round-Trip Rewriting）
 *
 * 将用户的单步交互动作（`ScoreEditAction`）或多音关系命令（`RelationCommandSpec`）
 * 转换为最小化的 `SourceEdit[]` 补丁，最大程度保留用户原有的语法糖风格与无关源码排版。
 */
import {
    ASTBraceNode,
    ASTFunctionNode,
    ASTTextNode,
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
    resolveArgDef,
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
    wrapInsertionText,
} from "./spans.js";
import {
    BAR_SUGAR,
    isLabelTarget,
    isRelationKind,
    rhythmDuration,
    stepOctave,
    type BarEditTarget,
    type DashEditTarget,
    type LabelTarget,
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
    const afterChar = source[span.end] ?? "";
    const bare = (pitchToken.includes(",") || afterChar === ",") && needsBraces(masked, target.ast);
    if (bare) return [{ span, text: pitchToken.includes(",") ? `{${pitchToken}}` : pitchToken }];
    let replacement = pitchToken;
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
    const stem = `${baseText}${"/".repeat(rhythm.div)}${".".repeat(rhythm.dot)}${internalLabel}`;
    // 保留单音内容实参的边界，避免拆掉时值包装后低八度逗号变成参数分隔符
    const protect = source[member.span.start] === "{" || (!baseText.startsWith("@") && baseText.includes(","));
    return protect && isInCallArg(source, member.span.start) ? `{${stem}}` : stem;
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
    nextRhythm: Partial<RhythmSpec>,
): ScoreEditResult {
    const rhythm: RhythmSpec = {
        div: Math.max(0, Math.min(3, Math.trunc(nextRhythm.div ?? target.rhythm.div))),
        dot: Math.max(0, Math.min(2, Math.trunc(nextRhythm.dot ?? target.rhythm.dot))),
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

            const relative = ({ start, end }: SourceSpan) => ({ start: start - innerSpan.start, end: end - innerSpan.start });
            for (const member of members) {
                const isTarget = member.span.start === target.span.start && member.span.end === target.span.end;
                innerEdits.push({ span: relative(member.span), text: formatStemSlice(source, member, isTarget ? rhythm : member.rhythm) });
            }
            const innerSlice = source.slice(innerSpan.start, innerSpan.end);
            const guardedInner = guardSymbolBoundaries(innerSlice, innerEdits);
            const replacedInner = applySourceEditsToText(innerSlice, guardedInner);
            const mappedRel = mapSpanThroughEdits(relative(target.span), guardedInner);
            return {
                edits: guardSymbolBoundaries(source, [{ span: sharedDiv.sourceSpan, text: replacedInner }]),
                nextMode: "select",
                nextSpan: { start: sharedDiv.sourceSpan.start + mappedRel.start, end: sharedDiv.sourceSpan.start + mappedRel.end },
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
            nextMode: "select",
            nextSpan: { start: outerRhythm.sourceSpan.start + relStart, end: outerRhythm.sourceSpan.start + relStart + newStem.length },
        };
    }

    const edits: SourceEdit[] = source.slice(target.span.start, target.span.end) !== newStem
        ? [{ span: target.span, text: newStem }]
        : [];
    return { edits, nextMode: "select", nextSpan: { start: target.span.start, end: target.span.start + newStem.length } };
}

const DYNAMIC_SYMBOL_RE = /^(?:p+|f+|mp|mf)$/i;
const GREEDY_TOKEN_END_RE = /(?:@|\$)[^\s(){},]+$/;

/** 仅当实参值包含会破坏调用语法的分隔符/引号/空白或为空时加双引号编码 */
function formatCallArgValue(value: string): string {
    return value === "" || /[\s,(){}"=%\\]/.test(value) ? quoteSourceString(value) : value;
}

/** 按声明顺序改写调用中的位置或具名参数，保留引号和排版，缺失参数在末尾追加 */
function rewriteCallArgs(
    source: string, masked: string, node: ASTFunctionNode, values: readonly string[],
): SourceEdit[] | null {
    const { def, sourceSpan: span } = node;
    if (!def || source[span.start] !== "@") return null;
    const call = readCall(masked, span.start, span.end);
    if (!call?.closeParenSpan || call.span.end !== span.end) return null;
    if (![def.name].flat().some(name => name.toLowerCase() === call.name.toLowerCase())) return null;

    const edits: SourceEdit[] = [];
    const additions: string[] = [];
    for (const [index, value] of values.entries()) {
        const name = resolveArgDef(def, undefined, index)?.name;
        if (!name) return null;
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
 * 从 `@up`/`@down` 折叠节点中移除指定非宿主成员（装饰符号或和弦非根音）。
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
function toggleSymbolOnNote(source: string, masked: string, target: NoteEditTarget, symbolName: string): SourceEdit[] {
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
            : rewriteCallArgs(source, masked, sym, [normalized]);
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
    relationKind: string,
    syntax: SyntaxAnalysis,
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
    const span = deleteRangeCleanly(source, callSpan);
    // 独占一行的关系连同行首换行一起删，避免留下触发 @br 的空行
    const before = skipSpacesBack(source, callSpan.start - 1);
    const after = skipSpaces(source, callSpan.end, source.length);
    if (source[before] === "\n" && (after === source.length || /[\r\n]/.test(source[after]))) {
        span.start = before - (source[before - 1] === "\r" ? 1 : 0);
        span.end = after;
    }
    const edits: SourceEdit[] = [{ span, text: "" }];
    if (!call) return edits;
    const removed = new Set<number>();
    const isOutsideDeleted = (r: SourceSpan) => !deletedCallSpans.some(c => r.start >= c.start && r.end <= c.end);
    for (const arg of call.args) {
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
function collectBrokenParenTies(compiled: CompileScoreResult, deletedRoot: ASTNodeBase | SourceSpan): ParenTieEntry[] {
    const span = "sourceSpan" in deletedRoot ? deletedRoot.sourceSpan : deletedRoot;
    const affected = collectParenTieAttachments(compiled).filter(({ open, close, first, last }) =>
        !(open.start >= span.start && close.end <= span.end)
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
    // 交叠的括号连音线按 FIFO 配对，删除共用端点时需同时清理两条线
    for (const a of kept) for (const b of kept) {
        if (a.last === b.first && isDescendantOrSelf(a.last.ast, deletedRoot)) { broken.add(a); broken.add(b); }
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
    const calls = new Set<SyntaxAnalysis["calls"][number]>();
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
        for (const e of deleteRelationCallAndOrphanLabels(source, maskedSource, call.span, call.name.toLowerCase(), syntax, deletedCallSpans)) {
            if (!covered(e.span)) items.push(e);
        }
    }
    const wrappedArgs = new Set<number>();
    for (const { open, close } of roots.flatMap(root => collectBrokenParenTies(compiled, root))) {
        items.push(...deleteParenPair(source, maskedSource, open, close, syntax, wrappedArgs).filter(e => !covered(e.span)));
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

    function keepSelection(edits: SourceEdit[] = []): ScoreEditResult {
        const nextSpan = target ? mapSpanThroughEdits(target.span, edits) : null;
        return { edits, nextMode: "select", nextSpan };
    }

    function insert(at: number | ScoreInsertSlot, text: string, nextMode: ScoreEditResult["nextMode"] = "insert"): ScoreEditResult {
        const { span, fullText, innerStart, innerEnd } = wrapInsertionText(source, at, text);
        return { edits: [{ span, text: fullText }], nextMode, nextSpan: { start: innerStart, end: innerEnd } };
    }

    function setSetting(
        kind: "bar" | "meter" | "key" | "tempo", values: string[], sugar: string, slot = index.defaultInsertSlot,
    ) {
        if (target?.kind === kind) {
            if (source[target.span.start] !== "@") return keepSelection([{ span: target.span, text: sugar }]);
            return keepSelection(rewriteCallArgs(source, maskedSource, target.ast, values) ?? []);
        }
        // 小节线接在整组之后，调拍与速度落在小节线后、其他元素前
        if (kind === "bar") return insert(target?.postGroupInsertEnd ?? slot, sugar);
        const call = `@${kind === "key" ? "1" : kind}(${values.map(formatCallArgValue).join(", ")})`;
        if (!target) return insert(slot, call);
        return insert(target.kind === "bar" ? target.unitSpan.end : target.unitSpan.start, call, "select");
    }

    switch (action.type) {
        case "set-pitch": {
            if (target?.kind !== "note" && target?.kind !== "dash") return keepSelection();
            const edits = target.kind === "dash"
                ? [{ span: target.ast.sourceSpan, text: action.pitch }]
                : rewriteNotePitchInPlace(source, maskedSource, target, action.pitch, target.acc, target.octave);
            if (action.advance === false) return keepSelection(edits);
            const next = adjacentEditTarget(index, target.span, 1);
            return next && (next.kind === "note" || next.kind === "dash")
                ? { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(next.span, edits) }
                : { edits, nextMode: "insert", nextSpan: mapSpanThroughEdits(target.span, edits) };
        }

        case "set-accidental": {
            if (target?.kind !== "note") return keepSelection();
            const acc = target.acc === action.acc ? "" : action.acc;
            return keepSelection(rewriteNotePitchInPlace(source, maskedSource, target, target.pitch, acc, target.octave));
        }

        case "adjust-octave": {
            if (target?.kind !== "note") return keepSelection();
            const octave = stepOctave(target.octave, action.delta);
            if (octave === target.octave) return keepSelection();
            return keepSelection(rewriteNotePitchInPlace(source, maskedSource, target, target.pitch, target.acc, octave));
        }

        case "set-rhythm":
            if (target?.kind !== "note" && target?.kind !== "dash") return keepSelection();
            return rewriteNoteRhythmInPlace(source, compiled, index, target, action.rhythm);

        case "toggle-symbol":
            if (target?.kind !== "note") return keepSelection();
            return keepSelection(toggleSymbolOnNote(source, maskedSource, target, action.symbol));

        case "insert-grace": {
            if (target?.kind !== "note") return keepSelection();
            const pitch = action.pitch ?? "6";
            const span = target.unitSpan;
            const group = target.chordParent && !isInCallArg(source, span.start);
            const pre = action.side === "pre";
            let host = source.slice(span.start, span.end);
            if (!pre && !group) {
                // 后倚音要绑定整组叠层，并与末尾的标签或记号分隔
                const fold = !target.chordParent && target.foldAst;
                if (fold && !(host.startsWith("{") && host.endsWith("}")) && !outerRhythmOf(fold)
                    && readCall(maskedSource, fold.sourceSpan.start, fold.sourceSpan.end)?.span.end !== fold.sourceSpan.end) {
                    host = `{${host}}`;
                } else if (GREEDY_TOKEN_END_RE.test(host)) host += " ";
            }
            const pair = pre ? `${pitch}>${host}` : `${host}<${pitch}`;
            const text = group ? `{${pair}}` : pair;
            const start = span.start + (group ? 1 : 0) + (pre ? 0 : host.length + 1);
            return { edits: [{ span, text }], nextMode: "select", nextSpan: { start, end: start + pitch.length } };
        }

        case "insert-note": {
            const { slot, pitch, acc = "", octave = 0, rhythm, autoBar = true } = action;
            const noteText = formatNoteWithRhythm(pitch, acc, octave, rhythm);
            let withBar = noteText;
            if (!slot.graceSpan && autoBar && slot.meter && slot.measureUsed.clone().add(rhythmDuration(rhythm)).equals(slot.meter.measureDuration)) {
                const tail = maskedSource.slice(slot.insertAt).trimStart();
                if (!/^(\||:\||@bar|@\|)/.test(tail)) withBar = `${noteText} |`;
            }
            return insert(slot, withBar);
        }

        case "set-bar":
            return setSetting("bar", [String(action.barType)], BAR_SUGAR[action.barType] ?? "|", action.slot);

        case "insert-line-break": {
            const insertPos = target ? target.postGroupInsertEnd : (action.slot ?? index.defaultInsertSlot).insertAt;
            if (isTopLevelLineBreakAllowed(source, insertPos)) {
                const start = skipSpacesBack(source, insertPos - 1) + 1;
                const end = skipSpaces(source, insertPos, source.length);
                return {
                    edits: [{ span: { start, end }, text: "\n\n" }],
                    nextMode: "insert",
                    nextSpan: { start: start + 1, end: start + 2 },
                };
            }
            return insert(insertPos, "@br()");
        }

        case "set-meter": {
            const num = String(action.numerator), den = String(action.denominator);
            return setSetting("meter", [num, den], `${num}/${den}`, action.slot);
        }

        case "set-key": {
            const tonality = action.tonality.trim() || "C";
            return setSetting("key", [tonality], `1=${tonality}`, action.slot);
        }

        case "set-tempo": {
            const bpm = String(Math.max(20, Math.min(320, Math.round(action.bpm))));
            return setSetting("tempo", [bpm], bpm, action.slot);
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
                const findNth = (matches: (item: ScoreEditTarget) => boolean) => {
                    const ordinal = index.targets.filter(matches).indexOf(target);
                    return nextIndex.targets.filter(matches)[ordinal];
                };
                const relocated = target.kind === "relation"
                    ? findNth(t => t.kind === "relation" && t.trackIndex === target.trackIndex
                        && t.relationKind === target.relationKind && !!t.sourceSpans?.length === !!target.sourceSpans?.length)
                    : findNth(t => t.trackIndex === target.trackIndex && t.kind === target.kind)
                        ?? findNth(t => t.kind === target.kind);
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
            if ((target.kind === "meter" || target.kind === "key") && target.inHeader) return keepSelection();
            const syntax = analyzeScoreSyntax(source).syntax;
            if (target.kind === "relation") {
                const items = target.sourceSpans?.length === 2
                    ? deleteParenPair(source, maskedSource, target.sourceSpans[0], target.sourceSpans[1], syntax)
                    : deleteRelationCallAndOrphanLabels(source, maskedSource, target.span, target.relationKind, syntax);
                return selectNeighbor(Math.min(target.span.start, target.postGroupInsertEnd), 0, finalizeDeleteEdits(source, items));
            }
            const context = { source, compiled, maskedSource, syntax };
            if (target.kind === "note" && target.graceBranchParent) {
                const gp = target.graceBranchParent;
                if (countTemporalsInSubtree(gp.grace, compiled.lowering.astToTemporal) <= 1) {
                    const baseEdits: SourceEdit[] = [{ span: gp.sourceSpan, text: source.slice(gp.host.sourceSpan.start, gp.host.sourceSpan.end) }];
                    const edits = deleteWithOrphanCleanup(context, gp.grace, baseEdits);
                    return { edits, nextMode: "select", nextSpan: mapSpanThroughEdits(gp.host.sourceSpan, edits) };
                }
            }
            if (target.kind === "note" && target.chordParent) {
                const { fold, child } = target.chordParent;
                const foldEdits = removeFoldMembers(source, maskedSource, fold, [child]);
                if (!foldEdits) return keepSelection();
                const edits = deleteWithOrphanCleanup(context, child, foldEdits);
                return selectNeighbor(target.span.start, target.unitSpan.end, edits);
            }
            const deletedAst = target.kind === "note"
                ? target.graceHostParent ?? climbSingleWrappers(target.foldAst ?? target.ast)
                : climbSingleWrappers(target.ast);
            const edit = { span: deleteRangeCleanly(source, deletedAst.sourceSpan), text: "" };
            const edits = deleteWithOrphanCleanup(context, deletedAst, [edit]);
            return selectNeighbor(deletedAst.sourceSpan.start, deletedAst.sourceSpan.end, edits);
        }
    }
}

/** 关系写在末端点所属的谱面行之后，保持声部、歌词和已有关系的顺序 */
export function relationInsertAt(source: string, target: LabelTarget): number {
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

/** 给点选的音符或增时线分配插入位置能引用的标签，按传入顺序返回 */
export function relationLabels(
    source: string, endpoints: readonly LabelTarget[], insertAt: number, prefix: string,
    syntax = analyzeScoreSyntax(source).syntax,
) {
    const latest = new Map<string, number>();
    for (const { kind, span } of syntax.tokens) {
        if (span.start >= insertAt) break;
        if (kind === "label" && source[span.start] === "@") latest.set(source.slice(span.start + 1, span.end), span.start);
    }
    const allocated = allocateLabels(source, prefix, endpoints.length, syntax);
    const edits: SourceEdit[] = [];
    const assigned = new Map<number, string>();
    const labels = endpoints.map(ep => {
        const pos = ep.span.end;
        const known = assigned.get(pos);
        if (known) return known;
        const old = ep.labelNode;
        if (old && (latest.get(old.label) ?? -1) <= old.sourceSpan.start) return old.label;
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
        return label;
    });
    return { labels, edits };
}

export function applyRelationCommand(source: string, spec: RelationCommandSpec): ScoreEditResult {
    const picked = spec.targets
        .filter(isLabelTarget)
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
    const endpoints = spec.kind === "tie" || spec.kind === "beam" ? picked : [picked[0], picked.at(-1)!];
    const lastEndpoint = endpoints.at(-1)!;
    const insertAt = relationInsertAt(source, lastEndpoint);
    const { labels: args, edits } = relationLabels(source, endpoints, insertAt, spec.kind[0]);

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
    const callText = `@${name}(${args.join(", ")})`;

    edits.push(relationLineEdit(source, insertAt, callText));

    const guarded = guardSymbolBoundaries(source, edits);
    return { edits: guarded, nextMode: "select", nextSpan: mapSpanThroughEdits(lastEndpoint.span, guarded) };
}

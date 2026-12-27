/**
 * 源码无损改写引擎（AST / SourceSpan Round-Trip Rewriting）
 *
 * 将单步交互动作与选区删除转换为源码补丁，保留原有写法与无关排版
 */
import {
    ASTBraceNode,
    ASTFunctionNode,
    type ASTNodeBase,
    Fraction,
    analyzeScoreSyntax,
    compileScore,
    isQuotedString,
    needsBraces,
    parseNoteName,
    preprocessSource,
    quoteSourceString,
    readCall,
    rewriteNoteCall,
    skipSpaces,
    skipSpacesBack,
    type CompileScoreResult,
    type SourceEdit,
    type SourceSpan,
} from "jpfun";
import { guardStreamEdits } from "./boundaries.js";
import { boundaryIndex } from "./collections.js";
import { createScoreEditor } from "./editor.js";
import { EMPTY_CONTENT } from "./empty-content.js";
import { isFold } from "./fold.js";
import { callEdits, functionFields } from "./fields.js";
import { FunctionDraft, functionSite, type FunctionEditContext } from "./function-call.js";
import { shiftOctave } from "./octave.js";
import { editSingleRhythm } from "./rhythm.js";
import { checkSnapshot } from "./transaction.js";
import {
    adjacentEditTarget,
    climbSingleWrappers,
    countTemporalsInSubtree,
    createScoreEditIndex,
    editTargetAt,
    trailingSiblingLabel,
    unwrapSymbolNode,
} from "./index-targets.js";
import { reflowLineBreaks } from "./reflow-lines.js";
import { deleteRelation, deleteWithOrphanCleanup, GREEDY_TOKEN_END_RE } from "./relations.js";
import { unwrappedContent, type ScoreObject } from "./structure.js";
import {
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
    rhythmDuration,
    stepOctave,
    type BarEditTarget,
    type LabelTarget,
    type NoteEditTarget,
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
    source: string, masked: string, target: NoteEditTarget, nextPitch: string, nextAcc = target.acc,
): SourceEdit[] {
    const span = target.ast.sourceSpan;
    if (nextPitch === "-") return [{ span, text: "-" }];
    const unpitched = nextPitch === "0" || nextPitch === "8" || nextPitch === "9";
    const acc = unpitched ? "" : nextAcc;
    const octave = unpitched ? 0 : target.octave;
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

/** 穿过大括号，判断叠层外是否已有时值包装 */
function hasOuterRhythm(node: ASTNodeBase) {
    let parent = node.parent;
    while (parent instanceof ASTBraceNode) parent = parent.parent;
    return parent instanceof ASTFunctionNode && (parent.callName === "div" || parent.callName === "dot");
}

const DYNAMIC_SYMBOL_RE = /^(?:p+|f+|mp|mf)$/i;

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

    const fields = functionFields(def, source, call);
    const positional = fields.filter(f => !f.extra && !f.arg.namedOnly);
    for (const [index, value] of values.entries()) {
        const field = positional[index];
        if (!field) return null;
        field.value = isQuotedString(field.value ?? "") ? quoteSourceString(value) : formatCallArgValue(value);
    }
    return callEdits(def, fields, source, call);
}

/**
 * 按源码顺序从 `@up`/`@down` 折叠节点中移除指定非宿主成员（装饰符号或和弦非根音）
 * 全量清空显式 `@up(host, ...)`/`@down(host, ...)` 且无独立折叠标签时整层拆包还原为宿主。
 */
function removeFoldMembers(
    source: string, masked: string, foldAst: ASTFunctionNode, members: readonly ASTNodeBase[],
): SourceEdit[] | null {
    const hostNode = foldAst.children?.[0];
    if (members.length === 0 || !hostNode) return [];
    const { start: foldStart, end: foldEnd } = foldAst.sourceSpan;

    const allRemoved = members.length === (foldAst.children?.length ?? 0) - 1;
    const call = source[foldStart] === "@" && allRemoved ? readCall(masked, foldStart, foldEnd) : null;
    if (call?.closeParenSpan && call.span.end === foldEnd && /^(?:up|down)$/i.test(call.name)
        && !(foldAst.label && ASTFunctionNode.findLabelable(hostNode)?.label)) {
        const host = call.args.find(a => !a.nameSpan && a.span.start <= hostNode.sourceSpan.start && a.span.end >= hostNode.sourceSpan.end)?.span;
        if (host && host.end <= members[0].sourceSpan.start) {
            return [{ span: foldAst.sourceSpan, text: source.slice(host.start, host.end) }];
        }
    }

    const hostEnd = hostNode.sourceSpan.end;
    const spans: SourceSpan[] = [];
    for (const child of members) {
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
    const isDyn = DYNAMIC_SYMBOL_RE.test(lower);
    const foldAst = target.foldAst;
    const entries = (foldAst?.children ?? []).slice(1)
        .flatMap(child => {
            const sym = unwrapSymbolNode(child);
            if (!sym) return [];
            const name = sym.definition!.name.toLowerCase();
            return name === lower || isDyn && DYNAMIC_SYMBOL_RE.test(name) ? [{ child, sym, name }] : [];
        })
        .sort((a, b) => a.child.sourceSpan.start - b.child.sourceSpan.start);

    if (foldAst && entries.length) {
        const remove = entries.some(e => e.name === lower);
        const members = entries.slice(remove ? 0 : 1).map(e => e.child);
        const edits = removeFoldMembers(source, masked, foldAst, members);
        if (!edits) return [];
        if (remove) return guardSymbolBoundaries(source, edits);
        const { sym } = entries[0];
        const symSpan = sym.sourceSpan;
        const replaceEdits = source[symSpan.start] === "$"
            ? [{ span: { start: symSpan.start + 1, end: symSpan.end }, text: normalized }]
            : rewriteCallArgs(source, masked, sym, [normalized]);
        return replaceEdits ? guardSymbolBoundaries(source, [...replaceEdits, ...edits]) : [];
    }

    const { start, end } = foldAst?.sourceSpan ?? target.unitSpan;
    const needsSpace = GREEDY_TOKEN_END_RE.test(source.slice(foldAst ? start : target.span.start, end));
    const text = `${needsSpace ? " " : ""}${isDyn ? "_" : "^"}$${normalized}`;
    const nextCh = masked[skipSpaces(masked, end, masked.length)] ?? "";
    if (/[/.><&]/.test(nextCh) || (foldAst && nextCh !== "}" && trailingSiblingLabel(foldAst)?.target === foldAst)) {
        return [
            { span: { start, end: start }, text: "{" },
            { span: { start: end, end }, text: text + "}" },
        ];
    }
    return guardSymbolBoundaries(source, [{ span: { start: end, end }, text }]);
}

/**
 * 按当前拍号重排后续普通单小节线 `|`（保留显式调用、双小节线 `||`、终止线 `|||` 与反复记号作为硬锚点，且不拆散 `@tuplet`）
 *
 * 以 `anchor`（选中目标起点或插入位置）之前最近的拍号为准；只重排拍号后首个音符所在的音轨（单声部即主轨，多声部为第一个声部），其余音轨的小节线保持不变。
 */
function reflowBarsForCurrentMeter(source: string, index: ScoreEditIndex, anchor: number): SourceEdit[] {
    const meters = index.streamTargets.filter(t => t.kind === "meter");
    const active = meters[boundaryIndex(meters, m => m.span.start <= anchor) - 1] ?? meters[0];
    if (!active || active.numerator <= 0 || active.denominator <= 0) return [];

    const measureDuration = new Fraction(active.numerator * 4, active.denominator);
    const rangeEnd = meters.find(m => m.span.start > active.span.end)?.span.start ?? source.length;
    const inRange = index.streamTargets.filter((t): t is LabelTarget | BarEditTarget =>
        t.span.start >= active.unitSpan.end && t.unitSpan.end <= rangeEnd
        && (isLabelTarget(t) || t.kind === "bar")
        && !(t.kind === "note" && t.graceBranchParent) && !t.chordParent
    );
    const track = inRange.find(t => t.kind !== "bar")?.trackIndex;
    const items = inRange.filter(t => t.trackIndex === track);
    if (items.length === 0) return [];

    const movable = (item: typeof items[number]) =>
        item.kind === "bar" && item.barType === 0 && source[item.span.start] !== "@";
    const edits: SourceEdit[] = [];
    const acc = new Fraction(0, 1);
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === "bar") {
            if (movable(item)) edits.push({ span: deleteRangeCleanly(source, item.span), text: "" });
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

        let next = i + 1;
        while (next < items.length && movable(items[next])) next++;
        const nextNonPlain = items[next];
        if (nextNonPlain?.kind === "bar") continue;
        if (item.enclosingTupletSpan && nextNonPlain && nextNonPlain.span.end <= item.enclosingTupletSpan.end) continue;
        const insertPos = item.enclosingTupletSpan ? Math.max(item.postGroupInsertEnd, item.enclosingTupletSpan.end) : item.postGroupInsertEnd;
        edits.push({ span: { start: insertPos, end: insertPos }, text: " |" });
    }
    return guardStreamEdits(source, analyzeScoreSyntax(source).syntax, edits);
}

/** 编辑后继续定位原谱中的目标，原位置被替换时选中新文本 */
function mappedSelection(
    edits: SourceEdit[], span?: SourceSpan, nextMode: ScoreEditResult["nextMode"] = span ? "select" : "insert",
): ScoreEditResult {
    return { edits, nextMode, nextSpan: span ? mapSpanThroughEdits(span, edits) : null };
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

    const keepSelection = (edits: SourceEdit[] = []) => mappedSelection(edits, target?.span, "select");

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
                : rewriteNotePitchInPlace(source, maskedSource, target, action.pitch);
            if (action.advance === false) return keepSelection(edits);
            const next = adjacentEditTarget(index, target.span, 1);
            return next && (next.kind === "note" || next.kind === "dash")
                ? mappedSelection(edits, next.span)
                : mappedSelection(edits, target.span, "insert");
        }

        case "set-accidental": {
            if (target?.kind !== "note") return keepSelection();
            const acc = target.acc === action.acc ? "" : action.acc;
            return keepSelection(rewriteNotePitchInPlace(source, maskedSource, target, target.pitch, acc));
        }

        case "adjust-octave": {
            if (target?.kind !== "note") return keepSelection();
            const octave = stepOctave(target.octave, action.delta);
            if (octave === target.octave) return keepSelection();
            const score = createScoreEditor(source, { compiled, index });
            const [note] = score.select({ targets: [target] }).notes();
            if (!note) return keepSelection();
            return keepSelection(score.edit(edit => shiftOctave(edit, note, octave - target.octave)).edits);
        }

        case "set-rhythm": {
            if (target?.kind !== "note" && target?.kind !== "dash") return keepSelection();
            const { div, dot } = action.rhythm;
            return editSingleRhythm(createScoreEditor(source, { compiled, index }), target, {
                div: div === undefined ? undefined : Math.max(0, Math.min(3, Math.trunc(div))),
                dot: dot === undefined ? undefined : Math.max(0, Math.min(2, Math.trunc(dot))),
            });
        }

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
                if (fold && !(host.startsWith("{") && host.endsWith("}")) && !hasOuterRhythm(fold)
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
            const anchor = target?.span.start ?? (action.slot ?? index.defaultInsertSlot).insertAt;
            return mappedSelection(reflowBarsForCurrentMeter(source, index, anchor), target?.span);
        }

        case "reflow-lines": {
            const { type, barsPerLine, ...compileOptions } = action;
            const edits = reflowLineBreaks(source, compiled, { ...compileOptions, barsPerLine });
            let nextSpan = target?.span ?? null;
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
            return { edits, nextMode: nextSpan ? "select" : "insert", nextSpan, next };
        }

        case "delete": {
            const previous = (at: number) => {
                for (let i = index.streamTargets.length - 1; i >= 0; i--) {
                    const item = index.streamTargets[i];
                    if (item.unitSpan.end <= at) return item;
                }
            };
            if (!target) {
                const br = action.slot?.afterSpan;
                if (!br || editTargetAt(index, br)) return mappedSelection([]);
                const start = source[br.start] === "\n" && source[br.start - 1] === "\n" ? br.start - 1 : br.start;
                const span = source[start] === "\n" ? { start, end: br.end } : deleteRangeCleanly(source, br);
                const text = span.start > 0 && span.end < source.length && !/\s/.test(source[span.end]) ? " " : "";
                return mappedSelection([{ span, text }], previous(br.start)?.span, "insert");
            }
            const selectNeighbor = (before: number, after: number, edits: SourceEdit[]) => {
                const neighbor = previous(before) ?? index.streamTargets.find(t => t.span.start >= after);
                return mappedSelection(edits, neighbor?.span);
            };
            if ((target.kind === "meter" || target.kind === "key") && target.inHeader) return keepSelection();
            const syntax = analyzeScoreSyntax(source).syntax;
            if (target.kind === "relation") {
                const edits = deleteRelation(source, maskedSource, target, syntax);
                return selectNeighbor(Math.min(target.span.start, target.postGroupInsertEnd), 0, edits);
            }
            const context = { source, compiled, maskedSource, syntax };
            const grace = target.kind === "note" && target.graceBranchParent;
            if (grace && countTemporalsInSubtree(grace.grace, compiled.lowering.astToTemporal, 2) <= 1) {
                const host = grace.host.sourceSpan;
                const edit = { span: grace.sourceSpan, text: source.slice(host.start, host.end) };
                return mappedSelection(deleteWithOrphanCleanup(context, grace.grace, [edit]), host);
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

/** 空正文没有可删字符，删除它所属的容器；最后一个声部连同声部组一起删除 */
function deletionTarget(item: ScoreObject) {
    const { owner, items } = item.container;
    const target = owner?.slots.length === 1 && items.length === 1 && item.name === "empty" ? owner : item;
    const group = target.container.owner;
    return group?.name === "voices" && group.slots.length === 1 ? group : target;
}

/** 删除同一容器内的连续对象，保留尚待填写的正文，清理失去端点的关系 */
export function deleteScoreSelection(context: FunctionEditContext, items: readonly ScoreObject[]): ScoreEditResult {
    if (!items.length) return { edits: [], nextMode: "insert", nextSpan: null };
    for (const item of items) checkSnapshot(context, item);
    const { source, compiled, index } = context;
    const single = items.length === 1;
    const first = single ? deletionTarget(items[0]) : items[0];
    const { owner, items: siblings } = first.container;
    const whole = siblings.length === items.length;
    if (single && first.target && (!owner || first.target.kind === "relation" || !whole && !isFold(owner.name))) {
        return applyScoreEditAction(source, compiled, index, first.target, { type: "delete" });
    }

    if (owner && single && whole) {
        const mark = isFold(owner.name) && first.name === "symbol";
        const empty = first.name === "empty";
        if ((empty && owner.name === "grace") || (mark && owner.slots.length === 2)) {
            const text = unwrappedContent(context, owner, first.container);
            if (empty && text === EMPTY_CONTENT) return deleteScoreSelection(context, [owner]);
            const start = owner.span.start;
            return { edits: [{ span: owner.span, text }], nextMode: "select", nextSpan: { start, end: start + text.length } };
        }
        if (mark || empty || owner.name === "voices") {
            const site = functionSite(context, owner);
            if (site?.def.extraArgs === "content" && owner.slots.length > 1) {
                const draft = new FunctionDraft(context, site);
                draft.removeLayer(owner.slots.indexOf(first.container));
                const { edits, callStart, callText } = draft.build();
                return { edits, nextMode: "select", nextSpan: { start: callStart, end: callStart + callText.length } };
            }
        }
    }

    const span = single ? first.span : { start: first.span.start, end: items.at(-1)!.span.end };
    const fill = owner && whole;
    const text = fill && !(owner.name === "voice" && source[span.start - 1] === "{") ? EMPTY_CONTENT : "";
    const edit = { span: fill ? span : deleteRangeCleanly(source, span), text };
    const edits = deleteWithOrphanCleanup(context, span, [edit]);
    const at = siblings.indexOf(first);
    const previous = siblings[at - 1];
    const next = fill ? span : (previous ?? siblings[at + items.length])?.span;
    return mappedSelection(edits, next, previous ? "insert" : "select");
}

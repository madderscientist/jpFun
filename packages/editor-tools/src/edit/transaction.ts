import { ASTFunctionNode, ErrorDiagnostic, primaryName, type ASTNodeBase, type CallInfo, type SourceEdit, type SourceSpan } from "jpfun";
import type { NoteSite, ScoreEditor } from "./editor.js";
import { guardStreamEdits } from "./boundaries.js";
import { groupFor } from "./collections.js";
import { FunctionDraft, functionSite, type FunctionEditContext } from "./function-call.js";
import { isDescendantOrSelf } from "./index-targets.js";
import { writeRhythm } from "./rhythm.js";
import { editSlice, mapSpanThroughEdits, orderedEdits } from "./spans.js";
import { objectPath, type ScoreObject } from "./structure.js";
import type { ScoreEditTarget } from "./types.js";

type CallTarget = NoteSite | ScoreEditTarget | ScoreObject | ASTFunctionNode | CallInfo;

/** 所有位置都相对于编辑前的源码。相同调用在同一事务中共用草稿 */
export interface ScoreEdit {
    readonly score: ScoreEditor;
    call(target: CallTarget): FunctionDraft;
    insert(at: number, text: string): void;
    replace(span: SourceSpan, text: string): void;
    remove(span: SourceSpan): void;
    add(edits: readonly SourceEdit[]): void;
}

export interface ScoreChange {
    readonly edits: SourceEdit[];
    mapSpan(span: SourceSpan): SourceSpan;
}

/** 纯源码调用按语法快照校验，谱面对象按生成它的 AST 或附件校验 */
export function checkSnapshot(score: FunctionEditContext, target: CallTarget) {
    const ast = target instanceof ASTFunctionNode ? target : "ast" in target ? target.ast : undefined;
    const span = target instanceof ASTFunctionNode ? target.sourceSpan : target.span;
    const object = "container" in target ? target : undefined;
    // 展平后还原的叠层可能只有祖先持有 AST
    let root: ASTNodeBase | undefined = ast ?? (object && objectPath(object)[0].ast);
    while (root?.parent) root = root.parent;
    const call = "openParenSpan" in target ? target : object?.call;
    const item = object?.target ?? target;
    const relation = "kind" in item && item.kind === "relation" ? item : undefined;
    const stale = root ? root !== ("ast" in score ? score.ast : score.compiled.ast)
        : call && (score.callsByStart ? score.callsByStart.get(call.span.start) !== call : !score.syntax.calls.includes(call));
    if (stale || relation && !score.compiled.layout.attachments.some(a => a.regions === relation.regions)) {
        throw new ErrorDiagnostic("E_EDIT_SNAPSHOT", "编辑目标与当前乐谱版本不符", span);
    }
    return { ast, span };
}

function changes(score: ScoreEditor, pending: SourceEdit[], literal: ReadonlySet<SourceEdit>, scope?: SourceSpan) {
    const { source } = score;
    const edits: SourceEdit[] = [];
    for (const edit of orderedEdits(pending)) {
        const { span, text } = edit;
        const { start, end } = span;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > source.length) {
            throw new ErrorDiagnostic("E_EDIT_RANGE", "编辑位置超出源码范围", span);
        }
        if (source.slice(start, end) === text) continue;
        const prev = edits.at(-1);
        if (prev && prev.span.end > start) {
            if (prev.span.start === start && prev.span.end === end && prev.text === text) continue;
            throw new ErrorDiagnostic("E_EDIT_CONFLICT", "同一处源码有冲突的修改", span);
        }
        edits.push(edit);
    }
    return edits.some(e => !literal.has(e)) ? guardStreamEdits(source, score.syntax, edits, literal, scope) : edits;
}

/** 外层简写要整段展开时，先把各自正文内的子项补丁合回原文 */
function mergeContent(score: ScoreEditor, draft: FunctionDraft, pending: Map<number, SourceEdit[]>, literal: ReadonlySet<SourceEdit>) {
    const { layerSpans, call, replace } = draft.site;
    if (!layerSpans || !call || !replace || !pending.size) return false;
    let merged = false;
    const fields = new Map(draft.contentFields.map(f => [f.original, f]));
    for (const [i, span] of layerSpans.entries()) {
        const local: SourceEdit[] = [];
        for (let at = span.start; at <= span.end; at++) {
            const list = pending.get(at);
            if (!list) continue;
            pending.delete(at);
            for (const e of list) {
                // 外层两端的手写插入留在组外，音符的时值后缀留在正文里
                const boundary = at === e.span.end && (at === replace.start || at === replace.end);
                if (e.span.end > span.end || boundary && literal.has(e)) groupFor(pending, at).push(e);
                else local.push(e);
            }
        }
        if (!local.length) continue;
        const field = fields.get(call.args[i]);
        const raw = score.source.slice(span.start, span.end);
        if (!field || draft.content(field).trim() !== raw.trim()) {
            throw new ErrorDiagnostic("E_EDIT_CONFLICT", "正文和其中的对象被同时替换", span);
        }
        const text = editSlice(score.source, span, changes(score, local, literal, span));
        draft.setContent(field, draft.name === "voice" || draft.name === "voices" ? text.trim() : text);
        merged = true;
    }
    return merged;
}

export function editScore(score: ScoreEditor, write: (edit: ScoreEdit) => void): ScoreChange {
    const supplied: SourceEdit[] = [];
    const drafts = new Map<string, FunctionDraft>();
    const voices = new Map<FunctionDraft, { owner: FunctionDraft; index: number }>();
    const edit: ScoreEdit = {
        score,
        insert(at, text) { edit.replace({ start: at, end: at }, text); },
        replace(span, text) { supplied.push({ span, text }); },
        remove(span) { edit.replace(span, ""); },
        add(edits) { for (const item of edits) supplied.push(item); },
        call(target) {
            const { ast, span } = checkSnapshot(score, target);
            if (ast && !isDescendantOrSelf(ast, span)) {
                throw new ErrorDiagnostic("E_EDIT_CALL", "请直接选择调用或定义，避免改写其它实例", span);
            }
            const site = functionSite(score, "instances" in target ? target.ast : target);
            if (!site?.replace) throw new ErrorDiagnostic("E_EDIT_CALL", "无法定位可编辑的函数调用", span);
            const key = `${site.replace.start}:${site.replace.end}:${primaryName(site.def)}`;
            const cached = drafts.get(key);
            if (cached) return cached;
            const { voiceGroup, ...local } = site;
            const draft = new FunctionDraft(score, local);
            drafts.set(key, draft);
            if (voiceGroup) voices.set(draft, { owner: edit.call(voiceGroup.node), index: voiceGroup.index });
            return draft;
        },
    };
    write(edit);

    // 同一位置先写原音符的后缀，再依次写宿主提交的标签或新正文，最后追加外层参数
    const pending = new Map<number, SourceEdit[]>();
    const stage = (e: SourceEdit) => groupFor(pending, e.span.start).push(e);
    writeRhythm(edit).forEach(stage);
    const literal = new Set(supplied);
    supplied.forEach(stage);
    const width = (draft: FunctionDraft) => draft.site.replace!.end - draft.site.replace!.start;
    for (const draft of [...drafts.values()].sort((a, b) => width(a) - width(b))) {
        let result = draft.build(false);
        if (result.callText === draft.site.expanded) continue;
        if (mergeContent(score, draft, pending, literal)) result = draft.build(false);
        const voice = voices.get(draft);
        if (!voice) result.edits.forEach(stage);
        else {
            const original = voice.owner.site.call!.args[voice.index];
            const layer = voice.owner.layers.find(f => f.original === original);
            if (!layer || layer.value !== draft.site.expanded) {
                throw new ErrorDiagnostic("E_EDIT_CONFLICT", "同一声部有冲突的修改", draft.site.replace!);
            }
            layer.value = result.callText;
        }
    }
    const edits = changes(score, [...pending.values()].flat(), literal);
    return { edits, mapSpan: span => mapSpanThroughEdits(span, edits) };
}

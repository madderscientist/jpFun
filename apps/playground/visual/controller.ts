import "./scorepad.css";
import {
    CompilationError, GraceNode, isQuotedString, PageNode, primaryName, quoteSourceString, SymbolNode, TextNode, VoiceNode,
    type CompileScoreOptions, type Rect, type SourceEdit, type SourceSpan,
} from "jpfun";
import {
    appendFoldLayer, applyScoreEditAction, continuousSelection,
    deleteScoreSelection, EMPTY_CONTENT, formatNoteWithRhythm, FunctionDraft, functionSite, insertSlotAfter, isFold, isRhythmTarget,
    objectPath, pageStartAt, scoreObjectAt, setFieldInput, setRhythm, stepOctave, trailingSiblingLabel, unwrappedContent, wrapInsertionText,
    type ContentSlot, type FunctionField, type FunctionSite, type ScoreChange, type ScoreEditAction,
    type ScoreEditResult, type ScoreEditor, type ScoreObject,
} from "@jpfun/editor-tools/edit";
import { functionDefinitions, functionDefinitionsAt } from "@jpfun/editor-tools/language";
import { pitchChange, type PitchOperation } from "../pitch.js";
import { requiredElement as element } from "../platform.js";
import { button as makeButton, pageValues, renderFunctionFields, row, type FunctionFormRenderer } from "./function-editor.js";
import { functionLabel, renderOctaveGlyph, renderScorePadMarkup } from "./scorepad.js";

export type VisualHighlight = { region: Rect } & (
    | { kind: "selected" | "caret" | "rail" }
    | { kind: "picked"; order: number }
    | { kind: "empty"; active: boolean; activate(): void }
    | { kind: "continue"; title: string; icon: string; above: boolean; activate(): void }
);

/** 源码变更的位置映射（与 CodeMirror `ChangeSet.mapPos` 结构兼容） */
export interface PositionMapping {
    mapPos(pos: number, assoc?: number): number;
}

export interface VisualEditController {
    setActive(active: boolean): void;
    readonly active: boolean;
    reflowLines(barsPerLine?: number): boolean;
    transformPitch(operation: PitchOperation): boolean;
    onCompiled(document: ScoreEditor): void;
    /** 源码已变更；非本控制器发起的变更会按 `changes` 映射游标并清空选区快照栈 */
    onInvalidated(changes: PositionMapping): void;
    handlePreviewClick(x: number, y: number, tolerance: number, page: number, extend: boolean): void;
}

export interface VisualEditOptions {
    /** 按函数主名替换参数区，保留顶部操作、谱面拾取和提交 */
    functionForms?: Readonly<Record<string, FunctionFormRenderer>>;
    ensureCompiled(): ScoreEditor | null;
    /** 与预览一致的编译选项，自动断行按它测宽并重排 */
    compileOptions?: Omit<CompileScoreOptions, "horizontalOnly">;
    /** 校验后同步写入并渲染，自动换行已经生成的编译结果和索引可直接复用 */
    applyEdits(source: string, edits: readonly SourceEdit[], next?: ScoreEditResult["next"]): boolean;
    onUndo?(): boolean;
    onRedo?(): boolean;
    onHighlightsChanged(highlights: readonly VisualHighlight[], reveal: boolean): void;
    onRevealInSource(span: SourceSpan): void;
    onStatusError(message: string, detail?: string): void;
}

type Position = "before" | "on" | "after";
type Point = SourceSpan & { name: string };
type Snapshot = { focus?: Point; anchor?: Point; position: Position; page: number; lineBreak?: SourceSpan };

export function createVisualEditController(host: VisualEditOptions): VisualEditController {
    element("#visualPane").innerHTML = renderScorePadMarkup();
    const desk = element<HTMLElement>("#scorepad");
    const hint = element<HTMLElement>("#hint");
    const palette = element<HTMLElement>("#palette");
    const inputPanel = element<HTMLElement>("#inputPanel");
    const keys = element<HTMLElement>("#keys");
    const textForm = element<HTMLFormElement>("#padTextForm");
    const textInput = element<HTMLTextAreaElement>("#padText");
    const textSubmit = element<HTMLButtonElement>("#padTextForm button");
    const inspector = element<HTMLElement>("#inspector");
    const picking = element<HTMLElement>("#picking");
    const search = element<HTMLInputElement>("#findFunction");
    const existing = element<HTMLSelectElement>("#editExistingCall");
    const more = element<HTMLDetailsElement>("#padFunctions");
    const undo: Snapshot[] = [], redo: Snapshot[] = [];
    let active = false, ownEdit = false, autoBar = true;
    let page = 0;
    let score: ScoreEditor;
    let focus: ScoreObject | undefined, anchor: ScoreObject | undefined;
    let position: Position = "on";
    let breakSpan: SourceSpan | undefined;
    let properties = false;
    let command: FunctionDraft | undefined;
    let div = 0, dot = 0, octave = 0, accidental = "";

    function action<T>(run: () => T) {
        if (!active || !host.ensureCompiled()) return;
        hint.textContent = "";
        try {
            return run();
        } catch (error) {
            hint.textContent = error instanceof Error && !(error instanceof CompilationError) ? error.message : String(error);
            host.onStatusError("编辑未生效", hint.textContent);
        }
    }

    function button(label: string, run: () => void, title = label) {
        return makeButton(label, () => action(run), title);
    }

    function select(item?: ScoreObject, side: Position = "on", extend = false) {
        if (extend && anchor && item) {
            if (!continuousSelection(anchor, item).length) throw new Error("请在同一声部的连续内容中选择");
        } else anchor = item;
        focus = item;
        position = side;
        breakSpan = undefined;
    }

    function selection() {
        return anchor && focus && position === "on" ? continuousSelection(anchor, focus) : [];
    }

    function snapshot(): Snapshot {
        const point = (i?: ScoreObject) => i && { name: i.name, ...i.span };
        return { anchor: point(anchor), focus: point(focus), position, page, lineBreak: breakSpan };
    }

    function restore(state?: Snapshot, change?: ScoreChange) {
        page = Math.min(state?.page ?? page, score.compiled.layout.pages.length - 1);
        if (!state) return;
        function find(point?: Point) {
            if (!point) return;
            // 低八度逗号可能引入花括号，改写后的音符落在映射区间内
            const span = change?.mapSpan(point);
            return score.structure.items.find(i => i.name === point.name &&
                (span ? i.span.start >= span.start && i.span.start < span.end : i.span.start === point.start));
        }
        focus = find(state.focus);
        anchor = find(state.anchor) ?? focus;
        position = state.position;
        breakSpan = change && state.lineBreak ? change.mapSpan(state.lineBreak) : state.lineBreak;
    }

    function historyStep(from: Snapshot[], to: Snapshot[]) {
        const before = snapshot();
        ownEdit = true;
        try {
            if (!(from === undo ? host.onUndo : host.onRedo)?.()) return;
            const last = from.pop();
            if (last) { restore(last); to.push(before); }
            else select();
            command = undefined;
            draw(true);
        } finally { ownEdit = false; }
    }

    // CodeMirror 只记录一次源码事务。同步重编译后，再按新索引定位
    function commit(edits: readonly SourceEdit[], locate: (before: Snapshot) => void, next?: ScoreEditResult["next"]) {
        if (!edits.length || edits.every(e => raw(e.span) === e.text)) return false;
        const before = snapshot();
        ownEdit = true;
        try {
            if (!host.applyEdits(score.source, edits, next)) return false;
        } finally {
            ownEdit = false;
        }
        undo.push(before);
        if (undo.length > 200) undo.shift();
        redo.length = 0;
        command = undefined;
        locate(before);
        draw(true);
        return true;
    }

    function execute(change: ScoreEditAction) {
        const target = position === "on" ? focus?.target ?? null : null;
        return applyResult(applyScoreEditAction(score, target, change), change.type);
    }

    function applyResult(result: ScoreEditResult, type: ScoreEditAction["type"]) {
        return commit(result.edits, () => {
            const span = result.nextSpan;
            if (type === "insert-line-break" && span) {
                select(undefined, "after");
                breakSpan = span;
                return;
            }
            const { items, objects } = score.structure;
            const next = span && items.find(i => i.target?.span.start === span.start && i.target.span.end === span.end);
            const bar = type === "insert-note" && span && items.find(i => i.name === "bar" && i.span.end === span.end);
            select(bar || next || (span ? objects.get(span.start) : undefined), result.nextMode === "insert" ? "after" : "on");
        }, result.next);
    }

    function raw({ start, end }: SourceSpan) { return score.source.slice(start, end); }
    function empty(item: ScoreObject) { return item.name === "empty"; }
    function parent(item: ScoreObject) { return item.container.owner; }
    function isMark(item: ScoreObject) { return item.name === "symbol" && isFold(parent(item)?.name); }

    function title(item: ScoreObject) {
        if (empty(item)) return "空位";
        if (item.ast instanceof VoiceNode && item.ast.name) return item.ast.name;
        if (item.ast instanceof SymbolNode && item.ast.definition) return item.ast.definition.name;
        return functionLabel(item.name);
    }

    // 叠层与本音只接收一个占时元素，连续旋律保留本层插入光标
    function nextInput(item: ScoreObject): ScoreObject {
        const owner = parent(item);
        if (!owner) return item;
        if (isFold(owner.name)) {
            return owner.slots.flatMap(s => s.items).find(s => s !== item && empty(s)) ?? nextInput(owner);
        }
        if (owner.name === "grace" && owner.slots[0] === item.container) {
            return owner.slots[1].items.find(empty) ?? nextInput(owner);
        }
        return owner.name === "voices" ? nextInput(owner) : item;
    }

    function after(item: ScoreObject) {
        const next = nextInput(item);
        select(next, empty(next) ? "on" : "after");
    }

    function enterSlot(slot: ContentSlot) {
        const item = slot.items.at(-1);
        if (!item) return;
        if (item.name === "voice") return enterSlot(item.slots[0]);
        const owner = slot.owner;
        const single = owner && (isFold(owner.name) || owner.name === "grace" && owner.slots[0] === slot);
        select(item, empty(item) || single ? "on" : "after");
    }

    function stepSlot(back: boolean) {
        if (!focus) return;
        let slot = focus.container;
        if (slot.owner?.name === "voice" && parent(slot.owner)?.name === "voices") slot = slot.owner.container;
        const owner = slot.owner;
        if (!owner) return jumpBlank(back);
        const slots = owner.ast instanceof GraceNode && owner.ast.side === "pre" ? [...owner.slots].reverse() : owner.slots;
        const next = slots[slots.indexOf(slot) + (back ? -1 : 1)];
        if (next && owner.name === "grace" && next === owner.slots[0] && !next.items.some(empty)) after(owner);
        else if (next) enterSlot(next);
        else if (back) select(owner, "before");
        else after(owner);
        draw();
    }

    function jumpBlank(back = false) {
        const { holes } = score.structure;
        if (!holes.length) return;
        const ordered = back ? [...holes].reverse() : holes;
        const hole = ordered.find(i => back ? i.span.start < (focus?.span.start ?? 0) : i.span.start > (focus?.span.start ?? -1));
        choose(hole ?? ordered[0]);
    }

    function cursor(item = focus, side: Position = position) {
        let at = breakSpan?.end ?? score.insertAt;
        if (item) {
            const label = item.ast && trailingSiblingLabel(item.ast);
            at = side === "before" ? item.span.start : label?.sourceSpan.end ?? item.span.end;
        }
        const owner = item && parent(item);
        const graceSpan = owner?.ast instanceof GraceNode && owner.slots[1] === item?.container
            ? owner.ast.grace.sourceSpan : undefined;
        return { start: at, end: at, graceSpan };
    }

    function range() {
        const items = selection();
        return items.length ? { start: items[0].span.start, end: items.at(-1)!.span.end } : cursor();
    }

    function slot() {
        const prev = breakSpan ?? focus?.target?.span ?? focus?.span;
        const base = insertSlotAfter(score.source, score.compiled, score.index, prev);
        if (focus && position === "on") return base;
        const { start, graceSpan } = cursor();
        return { ...base, insertAt: start, graceSpan };
    }

    function write(text: string, mode: "select" | "fill" | "next", span: SourceSpan & { graceSpan?: SourceSpan } = range()) {
        const { span: replace, fullText, innerStart } = span.start === span.end
            ? wrapInsertionText(score.source, { insertAt: span.start, graceSpan: span.graceSpan }, text, score.syntax)
            : { span, fullText: text, innerStart: span.start };
        commit([{ span: replace, text: fullText }], () => {
            const { items, objects, holes } = score.structure;
            const item = objects.get(innerStart) ?? items.find(i =>
                i.span.start >= innerStart && i.span.end <= innerStart + text.length);
            const hole = item?.ast instanceof GraceNode && item.ast.side === "pre" ? item.slots[1]?.items.find(empty)
                : holes.find(i => i.span.start >= innerStart && i.span.start < innerStart + text.length);
            if (mode === "fill" && hole) select(hole);
            else if (mode === "next" && item) after(item);
            else select(item);
        });
    }

    function pitch(value: string, advance = true) {
        if (command) return;
        if (selection().length > 1) throw new Error("请先点选一个音符或插入位置");
        if (value !== "|" && editNote({ type: "set-pitch", pitch: value, advance })) return;
        if (focus && position === "on" && !empty(focus)) after(focus);
        const acc = accidental;
        if (value !== "|") accidental = "";
        if (focus && empty(focus)) {
            const text = value === "|" ? value : formatNoteWithRhythm(value, acc, octave, { div, dot });
            const bare = text.includes(",") && score.lowered.contextAt(focus.span.start)?.type === "content";
            write(bare ? `{${text}}` : text, "next");
        } else if (value === "|") execute({ type: "set-bar", barType: 0, slot: slot() });
        else execute({ type: "insert-note", pitch: value, acc, octave, rhythm: { div, dot }, slot: slot(),
            autoBar: autoBar && !focus?.target?.enclosingTupletSpan && !(focus && objectPath(focus).some(i => i.name === "grace")) });
    }

    function writeText() {
        const text = quoteSourceString(textInput.value);
        const items = selection();
        const item = items.at(-1);
        if (items.length === 1 && item?.ast instanceof TextNode) {
            return applySelectionChange(score.edit(edit => {
                if (isQuotedString(raw(item.span))) edit.replace(item.span, text);
                else edit.call(item).setArg(0, text);
            }));
        }
        // 提交成功后再移动光标，校验失败和撤销都保留原选区
        const next = item && !empty(item) ? nextInput(item) : item;
        write(text, "next", next && !empty(next) ? cursor(next, "after") : next?.span);
    }

    function wrap(name: string, count?: number) {
        const selected = selectedItem();
        if (isFold(name) && selected) {
            const fold = selected.name === name ? selected : parent(selected);
            if (fold?.name === name) return addLayer(fold);
        }
        const span = range();
        const grace = name === "pre" || name === "post";
        const def = score.definitions.get(grace ? "grace" : name)!;
        const draft = new FunctionDraft(score, { def });
        draft.prepareContent(raw(span));
        if (grace) setFieldInput(draft.arg("side")!, name);
        if (count) draft.setArg("n", String(count));
        write(draft.build().callText, count ? "select" : "fill", span);
    }

    function addMark(name: string, side: "up" | "down") {
        if (!focus || empty(focus) || focus.name === "voices" || focus.name === "voice") throw new Error("先点选需要添加记号的音符");
        if (selection().length > 1) throw new Error("请选择一个音符放置记号");
        const base = isMark(focus) ? parent(focus)! : focus;
        const mark = `@symbol(${quoteSourceString(name)})`;
        if (base.name === side) return addLayer(base, mark);
        const span = base.span;
        const prefix = `@${side}({${raw(span)}}, {`;
        commit([{ span, text: prefix + mark + "})" }], () => select(score.structure.objects.get(span.start + prefix.length)));
    }

    function addLayer(fold: ScoreObject, value = EMPTY_CONTENT) {
        const edit = appendFoldLayer(fold, value);
        const pending = value === EMPTY_CONTENT && fold.slots.flatMap(s => s.items).find(empty);
        const start = pending ? pending.span.start : edit.span.start + edit.text.indexOf(value);
        commit([edit], () => select(score.structure.objects.get(start)));
    }

    function remove() {
        if (breakSpan) return execute({ type: "delete", slot: slot() });
        if (!focus && !properties) select(score.structure.root.items.at(-1), "after");
        if (!focus) return;
        const siblings = focus.container.items;
        const target = position === "before" ? siblings[siblings.indexOf(focus) - 1] : focus;
        if (!target) return;
        const items = position === "on" ? selection() : [target];
        applyResult(deleteScoreSelection(score, items), "delete");
    }

    function updateDraft(draft: FunctionDraft, keep?: ScoreObject) {
        if (draft.context.source !== score.source) return;
        const result = draft.build();
        if (!draft.site.call && draft.name === "page") {
            return commit([{ span: { start: 0, end: 0 }, text: result.callText + "\n" }], () => select());
        }
        return commit(result.edits, () => {
            select(keep && score.structure.items.find(i => i.name === keep.name && i.span.start === result.callStart));
            if (draft.name !== "page") return;
            // 调高纸张可能合并自动续页，后续修改仍应落到同一处页首
            const start = draft.site.replace?.start;
            if (pageStartAt(score.compiled, page)?.sourceSpan.start !== start) {
                const pages = score.compiled.layout.pages;
                page = Math.max(0, pages.findIndex((_, i) => pageStartAt(score.compiled, i)?.sourceSpan.start === start));
            }
        });
    }

    function expandKeys(open: boolean) {
        keys.hidden = !open;
        element("#expandKeys").setAttribute("aria-expanded", String(open));
    }

    function showInput() {
        if (inputPanel.parentElement === palette) properties = false;
        expandKeys(true);
        draw(true);
        if (!properties) palette.scrollTop = 0;
    }

    function editContent(item: ScoreObject, draft: FunctionDraft, field: FunctionField) {
        const slot = item.slots[draft.contentFields.indexOf(field)];
        if (slot?.items.length) {
            enterSlot(slot);
            showInput();
        } else {
            draft.setContent(field, EMPTY_CONTENT);
            updateDraft(draft, item);
        }
    }

    function renderProperties() {
        const item = focus && empty(focus) ? parent(focus) : focus;
        const pageStart = item ? undefined : pageStartAt(score.compiled, page);
        const target = item ?? pageStart;
        const site = target ? functionSite(score, target) : { def: PageNode.def };
        const draft = site && new FunctionDraft(score, site);
        const layoutPage = score.compiled.layout.pages[page];
        inspector.replaceChildren();
        if (item) {
            const source = button("定位源码", () => host.onRevealInSource(item.span));
            if (!draft) return inspector.append(source);
            const controls = [source];
            if (item.slots.length && item.name !== "voices" && parent(item)?.name !== "voices") {
                controls.push(button("解除组合", () => write(unwrappedContent(score, item), "select", item.span)));
            }
            row(inspector, title(item), ...controls);
        } else if (score.compiled.layout.pages.length > 1) {
            row(inspector, `页面 · 第 ${page + 1} 页`);
        }
        if (!draft) return;
        const effective = !item && layoutPage ? pageValues(layoutPage.config, pageStart?.justify) : undefined;
        if (effective && page > 0 && layoutPage.config === score.compiled.layout.pages[page - 1]?.config) {
            const note = document.createElement("small");
            note.textContent = "自动续页，与前页共用设置";
            inspector.append(note);
        }
        renderFunctionFields(inspector, draft, field => {
            if (item) action(() => editContent(item, draft, field));
        }, host.functionForms?.[draft.name], {
            effective,
            apply: () => action(() => updateDraft(draft, item)),
            appendLayer: item && isFold(item.name) ? () => action(() => addLayer(item)) : undefined,
        });
    }

    function start(site: FunctionSite, quick = false) {
        const span = range();
        const context = { ...score, selected: focus?.target ?? null, insertAt: span.start };
        const draft = new FunctionDraft(context, site, quick);
        if (!site.call && !quick) draft.prepareContent(raw(span));
        command = draft;
        draw();
    }

    function submit(draft: FunctionDraft) {
        if (!picking.querySelector("form")!.reportValidity()) return;
        const result = draft.build();
        if (!draft.site.call) {
            if (draft.name === "text" && position === "on" && focus && empty(focus)) return write(result.callText, "next");
            if (!draft.defining && !draft.maxTargets && draft.contentFields.length) return write(result.callText, "fill");
        }
        if (!commit(result.edits, () => {
            const { objects } = score.structure;
            select(objects.get(result.callStart) ?? objects.get(result.nextSpan?.start ?? -1));
        })) {
            command = undefined;
            draw();
        }
    }

    function renderCommand(draft: FunctionDraft) {
        const form = document.createElement("form");
        form.onsubmit = e => { e.preventDefault(); action(() => submit(draft)); };
        const cancel = button("取消", () => { command = undefined; draw(); });
        cancel.id = "commandCancel";
        const confirm = document.createElement("button");
        confirm.id = "commandConfirm";
        confirm.textContent = "确定";
        confirm.disabled = !draft.ready;
        row(form, functionLabel(draft.name, draft.site.def.description), cancel, confirm);
        if (draft.maxTargets) {
            const picked = document.createElement("div");
            picked.className = "scorepad-chip-row";
            const count = draft.picked.length;
            const limit = Number.isFinite(draft.maxTargets) ? ` / ${draft.maxTargets}` : "";
            picked.textContent = count ? `已选 ${count}${limit}` : "点选谱面上的音符";
            draft.picked.forEach((target, i) => picked.append(button(
                `${i + 1} · ${target.kind === "note" ? target.pitch : target.kind === "rest" ? "休止" : "−"} ×`, () => { draft.toggle(target); draw(); })));
            form.append(picked);
        }
        renderFunctionFields(form, draft, field => action(() => {
            if (draft.site.call) {
                const existing = score.structure.items.find(i => i.call === draft.site.call);
                if (!existing) throw new Error("该内容没有可定位的谱面位置");
                command = undefined;
                return editContent(existing, draft, field);
            }
            draft.setContent(field, raw(range()) || EMPTY_CONTENT);
            submit(draft);
        }), host.functionForms?.[draft.name]);
        picking.replaceChildren(form);
    }

    function catalog() {
        const groups = element("#functionGroups");
        const available = score ? functionDefinitionsAt(score.source, score.syntax, range().start, score.definitions) : functionDefinitions;
        const entries = [...new Set(available.values())].map(def => {
            const name = primaryName(def);
            const label = functionLabel(name, def.description);
            const item = button(label, () => start({ def }), def.description);
            const code = document.createElement("small");
            code.textContent = "@" + name;
            item.append(code);
            item.dataset.functionName = name;
            return { item, keywords: [def.name, label, def.description].flat().join(" ").toLowerCase() };
        });
        function filter() {
            const query = search.value.trim().toLowerCase().replace(/^@/, "");
            groups.replaceChildren(...entries.filter(e => e.keywords.includes(query)).map(e => e.item));
            if (!groups.childElementCount) groups.textContent = "没有匹配的函数";
        }
        search.oninput = filter;
        filter();
    }

    function refreshCalls() {
        if (!more.open || !score) return;
        existing.replaceChildren(new Option("编辑已有调用…", ""));
        for (const call of score.compiled.callsByStart.values()) {
            if (!call.closeParenSpan) continue;
            const snippet = raw(call.span).replace(/\s+/g, " ");
            existing.add(new Option(snippet.length <= 48 ? snippet : snippet.slice(0, 47) + "…", String(call.span.start)));
        }
        existing.hidden = existing.options.length < 2;
    }

    for (const drawer of palette.querySelectorAll<HTMLDetailsElement>("details:not([open])")) {
        drawer.ontoggle = () => {
            if (!drawer.open) return;
            if (drawer !== more) return drawer.scrollIntoView({ block: "nearest" });
            refreshCalls();
            catalog();
        };
    }
    existing.onchange = () => {
        if (!existing.value) return;
        const call = score.compiled.callsByStart.get(Number(existing.value));
        existing.selectedIndex = 0;
        const site = call && functionSite(score, call);
        if (site) action(() => start(site));
    };

    function renderPanels() {
        const pickingNow = !!command;
        for (const [id, active] of [["symbols", !properties], ["props", properties]] as const) {
            const tab = element<HTMLButtonElement>("#" + id);
            tab.setAttribute("aria-pressed", String(active && !pickingNow));
            tab.disabled = pickingNow;
        }
        inputPanel.hidden = pickingNow;
        palette.hidden = pickingNow || properties;
        if (more.open && !palette.hidden) catalog();
        inspector.hidden = pickingNow || !properties;
        picking.hidden = !pickingNow;
        if (command) renderCommand(command);
        else picking.replaceChildren();
        if (inspector.hidden) inspector.replaceChildren();
        else renderProperties();
    }

    function selectedItem() {
        return position === "on" && focus === anchor ? focus : undefined;
    }

    function selectedNote() {
        const target = selectedItem()?.target;
        return target?.kind === "note" || target?.kind === "dash" ? target : undefined;
    }

    function editNote(change: ScoreEditAction) {
        const target = selectedNote();
        if (!target) return false;
        const result = applyScoreEditAction(score, target, change);
        if (!result.edits.length) return true;
        // 单音编辑可能拆开共享减时线，音符顺序仍与编辑前一致
        const index = score.index.streamTargets.indexOf(target);
        const advance = change.type === "set-pitch" && change.advance !== false;
        const locate = () => {
            const updated = score.index.streamTargets[index];
            const item = updated && score.structure.items.find(i => i.target === updated);
            if (!advance || !item) return select(item);
            const siblings = item.container.items;
            const next = siblings[siblings.indexOf(item) + 1];
            if (next) select(next);
            else after(item);
        };
        if (advance && result.edits.every(e => raw(e.span) === e.text)) {
            locate();
            draw(true);
        } else commit(result.edits, locate);
        return true;
    }

    function syncKeys() {
        const target = selectedNote();
        const note = target?.kind === "note" ? target : undefined;
        const rhythm = target?.rhythm ?? { div, dot };
        const acc = note?.acc ?? accidental;
        const height = note?.octave ?? octave;
        const value = target?.kind === "dash" ? "-" : note?.pitch;
        const indicator = element("#padOctaveState");
        indicator.innerHTML = renderOctaveGlyph(height);
        indicator.setAttribute("aria-pressed", String(height !== 0));
        for (const key of keys.querySelectorAll("button")) {
            const data = key.dataset;
            if (data.div !== undefined) key.setAttribute("aria-pressed", String(Number(data.div) === rhythm.div));
            if (data.dot !== undefined) key.setAttribute("aria-pressed", String(Number(data.dot) === rhythm.dot));
            if (data.acc) key.setAttribute("aria-pressed", String(data.acc === acc));
            if (data.pitch) key.setAttribute("aria-pressed", String(data.pitch === value));
        }
    }

    function rhythmKey(kind: "div" | "dot", n: number) {
        const items = selection();
        if (items.length > 1) {
            // 加减时线按比例缩短整组，附点则分别作用于各音
            if (kind === "div" && n) return wrap(kind, n);
            const targets = score.select({ items }).targets().filter(isRhythmTarget);
            if (targets.every(t => t.rhythm[kind] === n)) n = 0;
            return applySelectionChange(score.edit(edit => setRhythm(edit, targets, { [kind]: n })));
        }
        const target = selectedNote();
        const current = target?.rhythm ?? { div, dot };
        if (kind === "dot" && current.dot === n) n = 0;
        if (position === "on" && focus && !empty(focus) && !target) {
            if (n) wrap(kind, n);
            return;
        }
        div = kind === "div" ? n : current.div;
        dot = kind === "dot" ? n : current.dot;
        if (!editNote({ type: "set-rhythm", rhythm: { div, dot } })) syncKeys();
    }

    function applySelectionChange(change: ScoreChange) {
        return commit(change.edits, before => restore(before, change));
    }

    function applyPitch(operation: PitchOperation, items = selection()) {
        return applySelectionChange(pitchChange(score, operation, items.length ? { items } : undefined));
    }

    function shiftOctave(delta: number) {
        const items = selection();
        const inserting = !items.length || items.length === 1 && empty(items[0]);
        const target = selectedNote();
        const current = target?.kind === "note" ? target.octave : octave;
        if (target?.kind === "note" || inserting) octave = delta ? stepOctave(current, delta) : 0;
        // 插入时八度键只设置下一个音，工具栏菜单才按整谱处理
        if (inserting) return syncKeys();
        const operation = delta > 0 ? "octave-up" : delta < 0 ? "octave-down" : "octave-reset";
        if (!applyPitch(operation, items)) syncKeys();
    }

    function toggleAcc(acc: "#" | "b" | "n") {
        if (selectedNote()?.kind === "note") editNote({ type: "set-accidental", acc });
        else {
            accidental = accidental === acc ? "" : acc;
            syncKeys();
        }
    }

    textInput.oninput = () => {
        textSubmit.disabled = !textInput.value || textInput.value === textInput.defaultValue;
    };
    textInput.onkeydown = event => {
        if (event.isComposing) return;
        if (event.key === "Enter" && !event.shiftKey) textSubmit.click();
        else if (event.key === "Escape") draw();
        else return;
        event.preventDefault();
    };
    textForm.onsubmit = event => {
        event.preventDefault();
        action(writeText);
    };

    keys.addEventListener("click", event => {
        const key = (event.target as Element).closest("button");
        if (!key || key.form) return;
        const data = key.dataset;
        action(() => {
            if (data.pitch) pitch(data.pitch, false);
            else if (data.div) rhythmKey("div", Number(data.div));
            else if (data.dot) rhythmKey("dot", Number(data.dot));
            else if (data.acc === "#" || data.acc === "b" || data.acc === "n") toggleAcc(data.acc);
            else shiftOctave(Number(data.octave ?? 0));
        });
        desk.focus({ preventScroll: true });
    });

    function choose(item: ScoreObject, extend = false) {
        if (command) {
            if (!item.target || !command.toggle(item.target)) throw new Error("请点选音符，已满时先移除一个端点");
        } else {
            select(item, "on", extend);
            if (empty(item)) return showInput();
            if (!extend && (item.name === "voice" || item.name === "voices")) properties = true;
        }
        draw();
    }

    function highlights(): VisualHighlight[] {
        if (command) {
            return command.picked.map((t, i) => ({ region: t.region, kind: "picked", order: i + 1 }));
        }
        const marks: VisualHighlight[] = [];
        if (focus && position !== "on") {
            const { x, y, w, h } = focus.bounds;
            marks.push({ kind: "caret", region: { x: position === "before" ? x - 6 : x + w + 6, y, w: 2, h } });
        } else if (!focus && !properties) {
            marks.push({ kind: "caret", region: { ...slot().region, w: 2 } });
        } else {
            for (const item of selection()) {
                if (empty(item)) continue;
                const boxes = item.target?.kind === "relation" ? item.target.regions : [item.bounds];
                for (const region of boxes) marks.push({ region, kind: "selected" });
            }
        }
        for (const hole of score.structure.holes) {
            const marker: VisualHighlight = { region: hole.bounds, kind: "empty", active: hole === focus,
                activate: () => action(() => choose(hole)) };
            if (hole === focus) marks.unshift(marker);
            else marks.push(marker);
        }
        if (!focus) return marks;
        function continuation(item: ScoreObject, title: string, x: number, y: number, icon = "+", above = false) {
            if (focus === item && position === "after") return;
            marks.push({ title, icon, above, kind: "continue", region: { x, y: y - 8, w: 16, h: 16 },
                activate: () => action(() => { after(item); showInput(); }) });
        }
        const group = objectPath(focus).reverse().find(item => item.name === "voices");
        if (group) {
            const { x, y, w, h } = group.bounds;
            for (const slot of group.slots) {
                const voice = slot.items[0];
                const last = voice?.slots[0]?.items.at(-1);
                if (!last) continue;
                const end = voice.bounds.x + voice.bounds.w + 5;
                const middle = voice.bounds.y + voice.bounds.h / 2;
                if (end < x + w) marks.push({ kind: "rail", region: { x: end, y: middle, w: x + w - end, h: 1 } });
                if ((focus === group || focus === voice) && !empty(last)) continuation(last, "续写 " + title(voice), end, middle);
            }
            if (focus === group) continuation(group, "在声部组后输入", x + w + 5, y + h + 10, "→");
        }
        if (focus === anchor && position === "on" && !empty(focus) && !isMark(focus)
            && focus.target?.kind !== "relation" && focus !== group && parent(focus)?.name !== "voices") {
            const next = nextInput(focus);
            if (!empty(next)) {
                const { x, y, w } = next.bounds;
                continuation(next, "在后方插入", x + w + 4, y - 9, "+", true);
            }
        }
        return marks;
    }

    function draw(reveal = false, relayout = false) {
        if (!active || !score) return;
        const path = element<HTMLElement>("#path");
        path.inert = !!command;
        path.replaceChildren(button("页面", selectPage));
        if (focus) {
            for (const item of objectPath(focus)) path.append("›", button(title(item), () => {
                select(item);
                properties = true;
                draw();
            }));
        }
        const pending = element<HTMLButtonElement>("#unfilled");
        const { holes } = score.structure;
        pending.textContent = "待填写 " + holes.length;
        pending.hidden = !holes.length;
        pending.disabled = !!command;
        path.scrollLeft = path.scrollWidth;
        syncKeys();
        renderPanels();
        host.onHighlightsChanged(highlights(), reveal);
        if (relayout) return;
        const item = selectedItem();
        const text = item?.ast instanceof TextNode ? item.ast : undefined;
        textInput.value = textInput.defaultValue = text?.text ?? "";
        textSubmit.textContent = text ? "修改文字" : item && empty(item) ? "填入文字" : "插入文字";
        textSubmit.disabled = true;
        desk.focus({ preventScroll: true });
    }

    function selectPage() {
        if (command) return;
        select();
        inspector.scrollTop = 0;
        properties = true;
        draw();
    }

    function bind(id: string, run: () => void) {
        element<HTMLElement>("#" + id).onclick = () => action(run);
    }

    function move(direction: -1 | 1, extend = false) {
        if (!focus) return;
        const siblings = focus.container.items;
        const adjacent = siblings[siblings.indexOf(focus) + direction];
        if (!extend && position === (direction === 1 ? "before" : "after")) select(focus);
        else if (adjacent) select(adjacent, "on", extend);
        else if (!extend && !empty(focus)) {
            if (direction === 1) after(focus);
            else select(focus, "before");
        }
        draw();
    }

    function lineBreak() {
        execute({ type: "insert-line-break", slot: slot() });
    }

    bind("pin", () => {
        const pin = element<HTMLButtonElement>("#pin");
        const pinned = inputPanel.parentElement === palette;
        if (pinned) palette.before(inputPanel);
        else {
            palette.prepend(inputPanel);
            renderPanels();
            palette.scrollTop = 0;
        }
        pin.setAttribute("aria-pressed", String(pinned));
        pin.textContent = pinned ? "取消固定" : "固定";
        pin.title = pinned ? "随符号面板滚动" : "固定在顶部，并在属性中显示";
        desk.focus({ preventScroll: true });
    });
    bind("expandKeys", () => expandKeys(!!keys.hidden));
    bind("props", () => { properties = true; draw(); });
    bind("symbols", () => { properties = false; draw(); });
    bind("padDelete", remove);
    bind("padUndo", () => historyStep(undo, redo));
    bind("padRedo", () => historyStep(redo, undo));
    bind("singleBar", () => pitch("|"));
    bind("padLineBreakBtn", lineBreak);
    bind("unfilled", () => jumpBlank());
    bind("padAutoBarBtn", () => {
        autoBar = !autoBar;
        element("#padAutoBarBtn").setAttribute("aria-pressed", String(autoBar));
    });
    bind("padReflowBars", () => execute({ type: "reflow-bars", slot: slot() }));
    palette.addEventListener("click", event => {
        const btn = (event.target as Element).closest("button");
        if (!btn || inputPanel.contains(btn) || btn.closest("#padFunctions")) return;
        const data = btn.dataset;
        action(() => {
            if (data.template) wrap(data.template);
            else if (data.symbol) addMark(data.symbol, btn.closest("#padDynamics") ? "down" : "up");
            else if (data.relationCmd) start({ def: score.definitions.get(data.relationCmd.toLowerCase())! }, true);
            else if (data.barType) execute({ type: "set-bar", barType: Number(data.barType), slot: slot() });
            else if (data.meter) {
                const [numerator, denominator] = data.meter.split("/").map(Number);
                execute({ type: "set-meter", numerator, denominator, slot: slot() });
            } else if (data.key) execute({ type: "set-key", tonality: data.key, slot: slot() });
            else if (data.tempo || data.tempoDelta) {
                const base = focus?.target?.kind === "tempo" ? focus.target.bpm : 100;
                execute({ type: "set-tempo", bpm: data.tempo ? Number(data.tempo) : base + Number(data.tempoDelta), slot: slot() });
            }
        });
    });

    document.addEventListener("keydown", e => {
        if (!active || !score || e.defaultPrevented || e.isComposing || e.altKey || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
        const { key, shiftKey } = e;
        if (e.ctrlKey || e.metaKey) {
            const letter = key.toLowerCase();
            if (letter !== "y" && letter !== "z") return;
            e.preventDefault();
            return letter === "y" || shiftKey ? historyStep(redo, undo) : historyStep(undo, redo);
        }
        if (key === "Escape") {
            if (command) command = undefined;
            else if (focus) select(parent(focus));
            draw();
            return;
        }
        if (command) {
            if (key === "Enter" && e.target === desk && command.ready) {
                e.preventDefault();
                action(() => submit(command!));
            } else if (key === "Backspace" || key === "Delete") {
                e.preventDefault();
                command.picked.pop();
                draw();
            }
            return;
        }
        if (key === "Tab" && desk === document.activeElement && focus && (parent(focus) || score.structure.holes.some(i => i !== focus))) {
            stepSlot(shiftKey);
        } else if (key === "Delete" || key === "Backspace") action(remove);
        else if (/^[0-9XxZz|-]$/.test(key)) action(() => pitch(key.toUpperCase().replace("X", "9").replace("Z", "0")));
        else if (key === "ArrowRight" || key === "ArrowLeft") action(() => move(key === "ArrowRight" ? 1 : -1, shiftKey));
        else if (key === "ArrowUp" || key === "ArrowDown") action(() => shiftOctave(key === "ArrowUp" ? 1 : -1));
        else if (key === "#" || key === "b" || key === "n") action(() => toggleAcc(key));
        else if (key === "/" || key === ".") {
            const rhythm = selectedNote()?.rhythm ?? { div, dot };
            action(() => key === "/" ? rhythmKey("div", (rhythm.div + 1) % 4) : rhythmKey("dot", 1));
        } else if (key === "Enter" && e.target === desk) {
            if (position !== "on") action(lineBreak);
            else if (focus && !empty(focus)) {
                after(focus);
                draw();
            }
        } else return;
        e.preventDefault();
    });

    let pendingSelection: Snapshot | undefined;
    return {
        get active() { return active; },
        setActive(next) {
            if (next === active) return;
            active = next;
            command = undefined;
            if (!next) {
                inspector.replaceChildren();
                picking.replaceChildren();
                host.onHighlightsChanged([], false);
                return;
            }
            const current = host.ensureCompiled();
            if (!current) return;
            if (score?.compiled !== current.compiled) this.onCompiled(current);
            else draw();
        },
        onCompiled(current) {
            if (!active) return;
            const relayout = !pendingSelection && score?.source === current.source;
            const state = pendingSelection ?? (score && !ownEdit ? snapshot() : undefined);
            pendingSelection = undefined;
            score = current;
            restore(state);
            command = undefined;
            refreshCalls();
            if (!ownEdit) draw(false, relayout);
        },
        onInvalidated(changes) {
            if (ownEdit) return;
            if (score) {
                pendingSelection ??= snapshot();
                pendingSelection.lineBreak = undefined;
                for (const point of [pendingSelection.anchor, pendingSelection.focus]) {
                    if (point) point.start = changes.mapPos(point.start, 1);
                }
            }
            undo.length = redo.length = 0;
            command = undefined;
            host.onHighlightsChanged([], false);
        },
        handlePreviewClick(x, y, tolerance, pageIndex, extend) {
            if (!active || !score) return;
            action(() => {
                page = pageIndex;
                const item = scoreObjectAt(score.structure.items, x, y, tolerance);
                if (item) choose(item, extend);
                else if (!command) selectPage();
            });
        },
        reflowLines(barsPerLine) {
            return action(() => execute({ ...host.compileOptions, type: "reflow-lines", barsPerLine, preserveCalls: true })) ?? false;
        },
        transformPitch(operation) {
            return action(() => applyPitch(operation)) ?? false;
        },
    };
}

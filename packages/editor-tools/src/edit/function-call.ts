import {
    ASTFunctionNode, DivNode, DotNode, FoldNode, GraceNode, NoteNode, ParserContext, SetNode, StackNode, VoiceNode, VoicesNode,
    applySourceEdits, parseConnections, parseGrammar, parseNoteName, parseString, primaryName,
    quoteSourceString, resolveArgDef, serializeConnections,
    type BuiltinFunction, type CallInfo, type CompileScoreResult, type ConnectionSpec, type FunctionDef, type ScoreSource,
    type SourceEdit, type SourceSpan, type SyntaxAnalysis,
} from "jpfun";
import { functionDefinitions, functionDefinitionsAt, functionNodeAt, isScoreBlock, labelSymbolAt } from "../language.js";
import { EMPTY_CONTENT } from "./empty-content.js";
import {
    callEdits, fieldDefault, fieldInput, fieldType, formatFunctionCall, functionFields, originalValue, setFieldInput,
    type FunctionField,
} from "./fields.js";
import { foldSite, foldSource, isFold } from "./fold.js";
import { endpointsOf, isDescendantOrSelf } from "./index-targets.js";
import { writtenOctave } from "./octave.js";
import { contentSpan, editSlice, guardSymbolBoundaries, mapSpanThroughEdits, wrapInsertionText } from "./spans.js";
import type { ScoreObject } from "./structure.js";
import { deleteWithOrphanCleanup, relationLabels, relationLineEdit, wrapTuplet } from "./relations.js";
import { isLabelTarget, type LabelTarget, type ScoreEditIndex, type ScoreEditResult, type ScoreEditTarget } from "./types.js";

export interface FunctionEditContext {
    source: string;
    syntax: SyntaxAnalysis;
    compiled: CompileScoreResult;
    index: ScoreEditIndex;
    insertAt: number;
    selected: ScoreEditTarget | null;
    functions?: readonly BuiltinFunction[];
    definitions?: ReadonlyMap<string, FunctionDef>;
}

export interface FunctionSite {
    def: FunctionDef;
    call?: CallInfo;
    /** 简写只在编辑期间展开，提交时替换原简写 */
    expanded?: string;
    replace?: SourceSpan;
    /** 简写展开前各层的正文范围，用于合并子项修改和清理关系 */
    layerSpans?: SourceSpan[];
    /** 连续 N: 行需要一起展开为 @voices */
    voiceGroup?: { node: VoicesNode; index: number };
}

function hasDynamicContent(node: ASTFunctionNode, call?: CallInfo) {
    return call?.dynamic || node.children?.some(child => !isDescendantOrSelf(child, node.sourceSpan));
}

export function functionSite(
    context: FunctionEditContext | Pick<FunctionEditContext, "source" | "syntax" | "functions" | "definitions">,
    target: ScoreObject | ScoreEditTarget | CallInfo | ASTFunctionNode,
): FunctionSite | undefined {
    const { source, functions } = context;
    if ("container" in target) {
        if (isFold(target.name) && target.slots.length) return foldSite(source, target, functions);
        const node = target.call ?? target.ast ?? target.target;
        return node && functionSite(context, node);
    }
    const ast = target instanceof ASTFunctionNode ? target : "ast" in target ? target.ast : undefined;
    const span = target instanceof ASTFunctionNode ? target.sourceSpan : ast?.sourceSpan ?? target.span;
    const call = "openParenSpan" in target ? target : source[span.start] !== "@" ? undefined
        : context.syntax.callsByStart.get(span.start);
    // @div(1, n=@q)/ 的 AST 已合并尾随简写，编辑实参仍只定位原调用
    const mixed = (ast instanceof DivNode || ast instanceof DotNode) && span.start < ast.content.sourceSpan.start;
    if (call && (call.span.end === span.end || mixed)) {
        const name = call.name.toLowerCase();
        const definitions = context.definitions ?? functionDefinitions;
        const def = definitions.get(name) ?? functionDefinitionsAt(source, context.syntax, span.start, definitions).get(name);
        return def && { def, call, replace: call.span };
    }
    if (!ast?.def || ("inHeader" in target && target.inHeader)) return;
    if (hasDynamicContent(ast, call)) return;
    if (ast instanceof FoldNode) {
        const fold = foldSource(ast, context.syntax);
        if (fold) return foldSite(source, fold, functions);
    }
    const site: FunctionSite = { def: ast.def, replace: span };
    if (ast instanceof NoteNode) {
        // 不带八度的字母音名继续继承 @set(note.octave)，升降号由简写自身决定
        const token = parseNoteName(source, span.start, span.end, false);
        const octave = token?.absOctave && token.octave === null ? "" : `, ${ast.octave}`;
        const force = source[span.end - 1] === "!" ? ", force=true" : "";
        site.expanded = `@n(${quoteSourceString(ast.name)}, ${quoteSourceString(ast.acc)}${octave}${force})`;
    } else if (ast instanceof DivNode || ast instanceof DotNode || ast instanceof GraceNode || ast instanceof StackNode) {
        site.layerSpans = ast.children.map(child => contentSpan(source, child));
        const args = site.layerSpans.map(({ start, end }) => `{${source.slice(start, end)}}`);
        if (ast instanceof GraceNode) args.push(`side="${ast.side}"`);
        else if (ast instanceof StackNode) args.push(`gap=${ast.gap}px`);
        else args.push(String(ast.n));
        site.expanded = `@${ast.callName}(${args.join(", ")})`;
    } else if (ast instanceof VoiceNode || ast instanceof VoicesNode) {
        // 一次定位整组展开后的 @voice，旋律和显式声部沿用原谱
        const voices = ast instanceof VoicesNode ? ast.voices : [ast];
        const text = ast.toString(source);
        const { callsByStart } = parseGrammar(text, { functions }).source;
        const outer = callsByStart.get(0);
        if (!outer?.closeParenSpan || outer.span.end !== text.length) return;
        const { maskedSource } = context.syntax;
        const edits: SourceEdit[] = [];
        site.layerSpans = [];
        for (const [i, voice] of voices.entries()) {
            const slot = ast instanceof VoicesNode ? outer.args[i]?.valueSpan : outer.span;
            const inner = slot && callsByStart.get(slot.start);
            if (!inner?.args[0] || inner.span.end !== slot.end) return;
            // @voice 的旋律和声部名之后是歌词，L(Part A): 等行名无法写成参数名
            const names = new Set<string>();
            for (const [row, lyric] of voice.lyrics.entries()) {
                const key = inner.args[row + 2]?.name;
                if ((key ?? "") !== lyric.name.toLowerCase()) return;
                if (key) {
                    if (names.has(key) || resolveArgDef(VoiceNode.def, key, -1)) return;
                    names.add(key);
                } else if (names.size) return;
            }
            const { start, end } = voice.sourceSpan;
            const header = VoiceNode.readHeader(maskedSource, start, end);
            const body = header ? { start: header.end, end: voice.content.sourceSpan.end } : voice.sourceSpan;
            site.layerSpans.push(body);
            const melody = source.slice(body.start, body.end);
            edits.push(header ? { span: inner.args[0].valueSpan, text: `{${melody.trim()}}` } : { span: slot, text: melody });
        }
        site.expanded = applySourceEdits(text, edits);
        if (ast instanceof VoiceNode && ast.parent instanceof VoicesNode) {
            site.voiceGroup = { node: ast.parent, index: ast.parent.voices.indexOf(ast) };
        }
    } else site.expanded = ast.toString(source);
    const { expanded } = site;
    const parsed = expanded.startsWith("@") && parseGrammar(expanded, { functions }).source.callsByStart.get(0);
    if (parsed && parsed.closeParenSpan && parsed.span.end === expanded.length) return { ...site, call: parsed };
}

/** 用户显式要求去糖时，才把尾随的 / 和 . 折算进调用的 n 参数 */
export function expandFunction(source: string, syntax: SyntaxAnalysis, node: ASTFunctionNode): string {
    const { start, end } = node.sourceSpan;
    if (hasDynamicContent(node, syntax.callsByStart.get(start))) return source.slice(start, end);
    const site = functionSite({ source, syntax }, node);
    if (site?.expanded) return site.expanded;
    if (!site && (node instanceof VoiceNode || node instanceof VoicesNode)) return source.slice(start, end);
    if (site?.call && (node instanceof DivNode || node instanceof DotNode)) {
        const fields = functionFields(site.def, source, site.call);
        fields.find(f => f.arg.name === "n")!.value = String(node.n);
        return formatFunctionCall(site.def, fields, source, site.call);
    }
    return node.toString(source);
}

/** 空位可从源码重新定位，重新打开文件后仍能继续填写 */
export function emptyContentSlots(source: string, syntax: ScoreSource, definitions = functionDefinitions) {
    const slots: { call: CallInfo; index: number; voice?: string; insertAt?: number }[] = [];
    let voiceNumber = 0;
    for (const call of syntax.callsByStart.values()) {
        const def = definitions.get(call.name.toLowerCase());
        if (!def || !call.closeParenSpan) continue;
        const name = primaryName(def);
        if (def.extraArgs !== "content" && !def.args.some(arg => arg.type === "content")) continue;
        const fields = functionFields(def, source, call);
        let voice: string | undefined;
        if (name === "voices") voiceNumber = 0;
        if (name === "voice") {
            voiceNumber++;
            const title = fields.find(field => field.arg.name === "name");
            voice = (title && fieldInput(title)) || String(voiceNumber);
        }
        fields.forEach(({ arg, value, original }, index) => {
            if (arg.type !== "content" || !original) return;
            if (value === EMPTY_CONTENT || value === `{${EMPTY_CONTENT}}`) slots.push({ call, index, voice });
            else if (value && /^\{\s*\}$/.test(value)) slots.push({ call, index, voice, insertAt: original.valueSpan.start + 1 });
        });
    }
    return slots;
}

/** 一份源码快照上的函数编辑。标签来自谱面目标，宿主只需呈现其余字段 */
export class FunctionDraft {
    readonly name: string;
    readonly fields: FunctionField[];
    readonly minTargets: number;
    readonly maxTargets: number;
    readonly defining: boolean;
    definitionName = "";
    private readonly labels: FunctionField[];
    private readonly original: string;
    private readonly wrapTuplet: boolean;
    private readonly initialTargets: LabelTarget[] = [];
    private pickedTargets?: LabelTarget[];
    private readonly originalLayers?: Map<FunctionField, SourceSpan>;
    private readonly removedLayers: FunctionField[] = [];

    constructor(readonly context: FunctionEditContext, readonly site: FunctionSite, quick = false) {
        const { def, call, expanded } = site;
        this.name = primaryName(def);
        this.original = expanded ?? context.source;
        this.defining = !call && this.name === "fun";
        this.wrapTuplet = quick && this.name === "tuplet";
        const fields = functionFields(def, this.original, call);
        this.labels = fields.filter(f => f.arg.type === "label");
        this.fields = fields.filter(f => f.arg.type !== "label" && !(this.wrapTuplet && f.arg.type === "content"));
        if (call && def.extraArgs === "content") {
            this.originalLayers = new Map(this.layers.map((f, i) => [f, site.layerSpans?.[i] ?? f.original!.valueSpan]));
        }
        if (this.name === "fun") {
            for (const field of this.fields) if (field.extra && !field.name) field.valueType = "raw";
        }
        if (!call) {
            for (const field of this.fields) {
                if (field.arg.default === null && fieldType(field) === "content") this.setContent(field, "");
            }
            if (def.extraArgs === "content") this.setContentCount(2);
            if (this.name === "set") this.addField();
        }
        this.minTargets = this.wrapTuplet ? 1 : def.extraArgs === "label" ? 2
            : this.labels.filter(f => f.arg.default === null).length;
        this.maxTargets = this.wrapTuplet || def.extraArgs === "label" ? Infinity : this.labels.length;
        if (!call && this.maxTargets && context.selected && isLabelTarget(context.selected)) this.pickedTargets = [context.selected];
    }

    /** 只有拾取或定位端点时才需要编译结果与谱面索引 */
    get picked(): LabelTarget[] {
        if (this.pickedTargets) return this.pickedTargets;
        const { context, site: { call } } = this;
        if (this.maxTargets && call) {
            const relation = functionNodeAt(context.compiled.ast, call.span.start);
            const targets = context.index.streamTargets.filter(isLabelTarget);
            const ends = relation ? endpointsOf(relation) : [];
            if (ends.length) {
                for (const ep of ends) {
                    const item = targets.find(t => t.ast === ep || t.labelNode?.target === ep || (t.kind === "note" && t.foldAst === ep));
                    if (item) this.initialTargets.push(item);
                }
            } else {
                for (const { original } of this.labels) {
                    if (!original) continue;
                    const symbol = labelSymbolAt(context.source, context.syntax, original.valueSpan.start);
                    const item = symbol && targets.find(t => t.labelNode?.sourceSpan.end === symbol.declaration.end);
                    if (item) this.initialTargets.push(item);
                }
            }
        }
        return this.pickedTargets = this.initialTargets.slice();
    }

    get ready() { return this.picked.length >= this.minTargets; }

    /** 按形参名或从零开始的位置查找字段。位置跳过仅命名参数，额外参数按传入顺序计数 */
    arg(key: string | number): FunctionField | undefined {
        if (typeof key === "string") {
            const name = key.toLowerCase();
            return this.fields.filter(f => (f.arg.name ?? f.name)?.toLowerCase() === name).at(-1);
        }
        const { def } = this.site;
        const arg = resolveArgDef(def, undefined, key);
        if (arg) return this.fields.find(f => f.arg === arg);
        const offset = key - def.args.filter(a => !a.namedOnly).length;
        return this.fields.filter(f => f.extra && !f.name)[offset];
    }

    /** 直接写入 jpFun 实参源码，undefined 表示省略，具名空值复位为内置默认 */
    setArg(key: string | number, value: string | undefined): void {
        const field = this.arg(key);
        if (!field) throw new RangeError(`找不到可编辑的参数 ${key}，标签请通过点选设置`);
        field.value = value;
    }

    toggle(target: ScoreEditTarget): boolean {
        if (!isLabelTarget(target) || !this.maxTargets) return false;
        const i = this.picked.findIndex(t => t.span.start === target.span.start && t.span.end === target.span.end);
        if (i >= 0) this.picked.splice(i, 1);
        else if (this.picked.length < this.maxTargets) this.picked.push(target);
        else return false;
        return true;
    }

    addField(): FunctionField {
        const type = this.site.def.extraArgs;
        if (!type || type === "label") throw new TypeError("该函数没有可添加的参数");
        const field: FunctionField = { arg: { type }, extra: true };
        if (type === "content") this.setContent(field, this.name === "stack" ? EMPTY_CONTENT : "");
        if (this.name === "fun") field.valueType = "raw";
        this.fields.push(field);
        return field;
    }

    get contentFields() {
        return this.fields.filter(field => fieldType(field) === "content");
    }

    get layers() {
        return this.fields.filter(field => field.extra && field.arg.type === "content");
    }

    /** 删除指定层，后续声部的连谱号端点随编号前移 */
    removeLayer(index: number) {
        const layers = this.layers;
        const layer = layers[index];
        if (!layer || layers.length === 1) throw new RangeError("没有可移除的层");
        if (this.name === "voices") {
            const field = this.arg("connect")!;
            const groups = this.connections(field);
            const n = index + 1;
            const next = groups.filter(g => (g.from ?? 1) !== n || (g.to ?? layers.length) !== n)
                .map(g => ({
                    ...g,
                    from: g.from && g.from > n ? g.from - 1 : g.from,
                    to: g.to && g.to >= n ? g.to - 1 : g.to,
                }));
            if (serializeConnections(next) !== serializeConnections(groups)) this.setConnections(field, next);
        }
        this.fields.splice(this.fields.indexOf(layer), 1);
    }

    /** 调整数量时暂存收起的层，本轮再加回来可恢复原内容 */
    setContentCount(count: number) {
        if (this.site.def.extraArgs !== "content" || !Number.isSafeInteger(count) || count < 1) {
            throw new RangeError("内容数量须为正整数");
        }
        const layers = this.layers;
        for (let i = layers.length - 1; i >= count; i--) {
            this.removedLayers.push(layers[i]);
            this.fields.splice(this.fields.indexOf(layers[i]), 1);
        }
        for (let i = layers.length; i < count; i++) {
            const saved = this.removedLayers.pop();
            if (saved) this.fields.push(saved);
            else this.addField();
        }
    }

    /** 只定位本声部的旋律，保留 N: 写法、歌词行和间距 */
    private voiceBody(field: FunctionField) {
        const value = field.value ?? "@voice({})";
        const original = field.original?.valueSpan;
        const { source: info } = parseGrammar(value, this.context);
        if (original && value.startsWith("N")) {
            const header = VoiceNode.readHeader(info.maskedSource, 0, value.length);
            const voice = functionNodeAt(this.context.compiled.ast, original.start);
            if (header && voice instanceof VoiceNode) {
                // 歌词尾段的长度与本轮改过的声部名、旋律无关
                const end = value.length - (original.end - voice.content.sourceSpan.end);
                let start = header.end;
                while (start < end && /\s/.test(value[start])) start++;
                return { value, info, span: { start, end }, header: header.end };
            }
        }
        const call = info.callsByStart.get(0);
        const span = call?.args[0]?.valueSpan;
        if (!call || !span || !["voice", "v"].includes(call.name.toLowerCase())) throw new Error("请选择声部函数");
        return { value, info, span, call };
    }

    /** 返回可独立制谱的内容，剥去参数最外层的花括号 */
    content(field: FunctionField): string {
        const voice = this.name === "voices" && field.value ? this.voiceBody(field) : undefined;
        const value = voice ? voice.value.slice(voice.span.start, voice.span.end) : field.value ?? "";
        if (value === EMPTY_CONTENT || value === `{${EMPTY_CONTENT}}`) return "";
        if (!value.startsWith("{")) return value;
        const braced = voice ? isScoreBlock(voice.info, voice.span.start, voice.span.end)
            : isScoreBlock(parseGrammar(value, this.context).source, 0, value.length);
        return braced ? value.slice(1, -1) : value;
    }

    /** 新建结构时将选区放入首个正文位置，其余必填位置留在谱面上 */
    prepareContent(selection: string) {
        const fields = this.contentFields;
        if (selection && fields.length) this.setContent(fields[0], selection);
        if (["voice", "voices", "fun", "if"].includes(this.name)) return;
        for (const field of fields) {
            if (field.value === "{}") this.setContent(field, EMPTY_CONTENT);
        }
    }

    setContent(field: FunctionField, source: string) {
        if (fieldType(field) !== "content") throw new TypeError("此参数不接受乐谱");
        let body = `{${source}}`;
        // 歌词、行尾注释等可能吃掉同行的 }，让它在下一行闭合
        if (source && !isScoreBlock(parseGrammar(body, this.context).source, 0, body.length)) {
            body = `{${source}${source.includes("\r\n") ? "\r\n" : "\n"}}`;
        }
        if (this.name === "voices") {
            const { value, span } = this.voiceBody(field);
            field.value = applySourceEdits(value, [{ span, text: body }]);
        } else if (!source && isFold(this.name)) {
            // 堆叠的每行需要可见宿主，空文字占一层但不占时值
            field.value = EMPTY_CONTENT;
        } else field.value = source || field.extra || field.arg.default === null ? body : undefined;
    }

    voiceName(field: FunctionField, name?: string) {
        const { value: voice, info, call, header } = this.voiceBody(field);
        if (!call) {
            if (name !== undefined) {
                field.value = (name ? `N(${quoteSourceString(name)}):` : "N:") + voice.slice(header);
                return name;
            }
            const title = parseString(info.maskedSource.slice(2, header - 2).trim());
            return typeof title === "string" ? title : "";
        }
        const def = functionDefinitions.get("voice")!;
        const fields = functionFields(def, voice, call);
        const title = fields.find(f => f.arg.name === "name")!;
        if (name !== undefined) {
            setFieldInput(title, name);
            field.value = formatFunctionCall(def, fields, voice, call);
        }
        return fieldInput(title);
    }

    private connectionSpecs(field: FunctionField) {
        let value = field.value === undefined ? fieldDefault(field.arg) : fieldInput(field);
        if (this.site.call && field.value === originalValue(this.original, field)) {
            const node = functionNodeAt(this.context.compiled.ast, this.site.call.span.start);
            if (node instanceof VoicesNode) return node.connectionSpecs;
            if (node instanceof SetNode) {
                const setting = node.args.get("voices.connect");
                if (typeof setting === "string") value = setting;
            }
        }
        return parseConnections(value ?? "", field.original?.valueSpan ?? { start: 0, end: 0 });
    }

    /** 收起声部时仅裁剪显示和提交的范围，调回原数量仍可恢复分组 */
    connections(field: FunctionField, groups = this.connectionSpecs(field)) {
        if (this.name !== "voices") return groups;
        const count = this.layers.length;
        if (!groups.some(g => (g.from ?? 1) > count || (g.to ?? 1) > count)) return groups;
        return groups.filter(g => (g.from ?? 1) <= count).map(g => g.to && g.to > count ? { ...g, to: count } : g);
    }

    setConnections(field: FunctionField, groups: readonly ConnectionSpec[]) {
        field.value = quoteSourceString(serializeConnections(groups));
    }

    /** 变长参数可带名称。没有默认值的形参直接写成位置参数 */
    setExtraName(field: FunctionField, name: string) {
        field.name = name.trim() || undefined;
        if (this.name === "fun" && field.valueType === "raw") {
            field.value = field.name;
            field.name = undefined;
        }
    }

    /** 组外关系单独删除，组内改动合入保留的层，避免与整组替换重叠 */
    private layerFields(edits: SourceEdit[]) {
        const { source } = this.context;
        const { replace, layerSpans } = this.site;
        const removed = new Map(this.originalLayers);
        for (const field of this.fields) removed.delete(field);
        if (!removed.size && !this.removedLayers.length) return this.fields;
        const cleanup = removed.size && replace ? deleteWithOrphanCleanup(this.context, [...removed.values()]) : [];
        if (replace) edits.push(...cleanup.filter(e => e.span.end <= replace.start || e.span.start >= replace.end));

        return this.fields.map(field => {
            if (this.name === "voices" && this.removedLayers.length && field.arg.name === "connect") {
                const groups = this.connectionSpecs(field);
                const visible = this.connections(field, groups);
                if (visible === groups) return field;
                const clipped = { ...field };
                this.setConnections(clipped, visible);
                return clipped;
            }
            const span = this.originalLayers?.get(field);
            if (!span) return field;
            const local = cleanup.filter(e => e.span.start >= span.start && e.span.end <= span.end);
            if (!local.length) return field;
            const value = editSlice(source, span, local);
            if (!layerSpans && field.value === source.slice(span.start, span.end)) return { ...field, value };
            // 同一草稿可能已经改过声部名，清理旋律时保留这些修改
            const old = { ...field, value: originalValue(this.original, field) };
            if (this.content(old) !== this.content(field)) return field;
            const copy = { ...field };
            this.setContent(copy, layerSpans ? value.trim() : this.content({ ...field, value }));
            return copy;
        });
    }

    /** 批量改参时可跳过单次编辑的选区定位 */
    build(locate = true): ScoreEditResult & { callText: string; callStart: number } {
        const { source } = this.context;
        const { def, call, replace, expanded, voiceGroup } = this.site;
        // 已有调用仅修改参数时，未读取的端点沿用原标签
        const picked = !locate && call && replace ? this.pickedTargets : this.picked;
        if (picked && picked.length < this.minTargets) throw new Error(`至少选择 ${this.minTargets} 个端点`);
        if (this.wrapTuplet) return wrapTuplet(source, this.picked, Number(this.fields[0].value ?? 2), this.context.syntax);

        const edits: SourceEdit[] = [];
        let at = replace?.start ?? this.context.insertAt;
        let args = def.extraArgs === "content" ? this.layerFields(edits) : this.fields;
        if (this.maxTargets && (!picked || picked.length)) {
            let labels = this.labels;
            const changed = picked && (picked.length !== this.initialTargets.length
                || picked.some((ep, i) => ep !== this.initialTargets[i]));
            if (changed) {
                const binding = relationLabels(source, this.name, picked, this.context.syntax, replace?.start);
                at = binding.insertAt;
                edits.push(...binding.edits);
                labels = binding.labels.map((value, i) => ({
                    ...(this.labels[i] ?? { arg: { type: "label" }, extra: true }), value,
                }));
            }
            // 参数声明可以交错排列标签和普通参数，额外端点排在固定参数之后
            const all = [...this.fields, ...labels];
            const fixed = new Map(all.map(field => [field.arg, field]));
            args = [...def.args.map(arg => fixed.get(arg) ?? { arg }), ...all.filter(field => field.extra)];
        }
        const changes = call && callEdits(def, args, this.original, call);
        let text = call && changes ? editSlice(this.original, call.span, changes) : formatFunctionCall(def, args);
        if (this.defining) {
            const id = this.definitionName.trim();
            const key = id.toLowerCase();
            if (!/^(?!__proto__$)[a-z_]\w*$/.test(key) || (this.context.definitions ?? functionDefinitions).has(key)
                || Object.hasOwn(ParserContext.systemVariables, key)) {
                throw new Error("请填写有效的自定义函数名");
            }
            text = `@set(${id} = ${text})`;
            at = 0;
        }
        const { source: written } = parseGrammar(text, this.context);
        const parsed = written.callsByStart.get(0);
        if (!parsed?.closeParenSpan || parsed.span.end !== text.length) throw new Error("请检查参数的引号与括号");
        if (expanded && replace && def === NoteNode.def && changes?.length) {
            text = writtenOctave(this.context.syntax, replace, expanded, args) ?? text;
        }
        if (voiceGroup) {
            const { node, index } = voiceGroup;
            const group = functionSite(this.context, node);
            if (!group) throw new Error("无法完整展开多声部，请在源码中修改");
            const outer = new FunctionDraft(this.context, group);
            const layer = outer.layers[index];
            layer.value = text;
            const result = outer.build(locate);
            // 只替换这一声部，它在组内的起点不变
            const callStart = result.callStart + layer.original!.valueSpan.start - outer.site.call!.span.start;
            return { ...result, callText: text, callStart };
        }
        // 同一位置先补端点标签，再插入关系调用
        let start = mapSpanThroughEdits({ start: at, end: at }, edits).start;
        let patches: SourceEdit[];
        if (replace && changes && !expanded) {
            // 实参有独立的词法边界，内部的 $ 不需要额外分隔空格
            patches = [...guardSymbolBoundaries(source, edits), ...changes].sort((a, b) => a.span.start - b.span.start);
        } else {
            const edit = replace ? { span: replace, text } : this.maxTargets || this.defining ? relationLineEdit(source, at, text)
                : { span: { start: at, end: at }, text: wrapInsertionText(source, at, text, this.context.syntax).fullText };
            start += edit.text.indexOf(text);
            patches = guardSymbolBoundaries(source, [...edits, edit]);
        }
        const result = { callText: text, callStart: start, edits: patches };
        if (!locate) return { ...result, nextMode: "select", nextSpan: null };
        if (this.name === "voice" || this.name === "voices") {
            const slot = emptyContentSlots(text, written).find(s => s.voice);
            if (slot?.insertAt !== undefined) {
                const pos = start + slot.insertAt;
                return { ...result, nextMode: "insert", nextSpan: { start: pos, end: pos } };
            }
        }
        const anchor = picked?.at(-1)?.span;
        const fallback = this.defining || (replace && !this.context.index.targets.some(t => t.span.start === at && t.span.end === replace.end));
        const insert = !replace && this.fields.some(field => field.arg.type === "content");
        return {
            ...result,
            nextMode: fallback || insert ? "insert" : "select",
            nextSpan: fallback ? null : anchor ? mapSpanThroughEdits(anchor, patches) : { start, end: start + text.length },
        };
    }
}

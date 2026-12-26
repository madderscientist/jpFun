import {
    ASTFunctionNode, ParserContext, SetNode, VoiceNode, VoicesNode, analyzeScoreSyntax, applySourceEdits, formatLength, isQuotedString, isSettableArg, parseLength,
    parseConnections, parseString, preprocessSource, primaryName, serializeConnections,
    quoteSourceString, readBrace, readCall, resolveArgDef,
    type CompileScoreResult, type ConnectionSpec, type SourceSpan, type SyntaxAnalysis,
    type CallArgumentInfo, type CallInfo, type FunctionArgDef, type FunctionDef, type SourceEdit,
} from "jpfun";
import { functionDefinitions, functionDefinitionsAt, functionNodeAt, labelSymbolAt } from "../language.js";
import { EMPTY_CONTENT } from "./empty-content.js";
import { foldSite, isFold } from "./fold.js";
import { endpointsOf } from "./index-targets.js";
import { guardSymbolBoundaries, mapSpanThroughEdits, wrapInsertionText } from "./spans.js";
import type { ScoreObject } from "./structure.js";
import { applyRelationCommand, deleteWithOrphanCleanup, relationInsertAt, relationLabels, relationLineEdit } from "./transform.js";
import { isLabelTarget, type LabelTarget, type ScoreEditIndex, type ScoreEditResult, type ScoreEditTarget } from "./types.js";

/** value 是 jpFun 实参源码，undefined 表示省略，空串保留显式复位 */
export interface FunctionField {
    readonly arg: FunctionArgDef;
    readonly original?: CallArgumentInfo;
    readonly extra?: boolean;
    name?: string;
    value?: string;
    /** 自定义函数实参、形参默认值和设置项的值类型 */
    valueType?: FunctionArgDef["type"];
}

/** 固定参数按声明排列，变长参数按源码排列，保留每个实参的原始位置 */
export function functionFields(def: FunctionDef, source = "", call?: CallInfo): FunctionField[] {
    const fields: FunctionField[] = def.args.map(arg => ({ arg }));
    call?.args.forEach((original, index) => {
        const name = original.nameSpan && source.slice(original.nameSpan.start, original.nameSpan.end);
        const arg = resolveArgDef(def, name, index);
        const { start, end } = original.valueSpan;
        const value = source.slice(start, end);
        if (arg) fields[def.args.indexOf(arg)] = { arg, original, value };
        else fields.push({ arg: { type: def.extraArgs ?? "raw" }, original, extra: true, name, value });
    });
    return fields;
}

/** 用原谱坐标的补丁只改写调用或其中一层 */
function editSlice(source: string, { start, end }: SourceSpan, edits: readonly SourceEdit[]) {
    return applySourceEdits(source.slice(start, end), edits.map(({ span, text }) => ({
        span: { start: span.start - start, end: span.end - start }, text,
    })));
}

/** 仅修改已有参数时原位替换，增删参数时按函数签名重排位置参数和命名参数 */
export function formatFunctionCall(def: FunctionDef, fields: readonly FunctionField[], source = "", call?: CallInfo): string {
    const supplied = fields.filter(field => field.value !== undefined);
    const sameSlot = ({ original, extra, name }: FunctionField) => {
        if (!original) return false;
        const key = original.nameSpan;
        return !extra || name === (key && source.slice(key.start, key.end));
    };
    if (call && supplied.length === call.args.length && supplied.every(sameSlot)) {
        return editSlice(source, call.span, supplied.map(field => ({ span: field.original!.valueSpan, text: field.value! })));
    }

    const positional: string[] = [], named: string[] = [];
    const hasExtras = supplied.some(field => field.extra && !field.name);
    let useNames = !call && primaryName(def) === "page";
    for (const { arg, extra, name, value, original } of fields) {
        if (extra) {
            if (value === undefined) continue;
            if (name) named.push(`${name}=${value}`);
            else positional.push(value);
        } else if (arg.namedOnly || (arg.name && !hasExtras && (useNames || original?.nameSpan))) {
            if (value !== undefined) named.push(`${arg.name}=${value}`);
            useNames ||= !arg.namedOnly;
        } else if (value !== undefined || hasExtras || !arg.name) {
            positional.push(value ?? "");
        } else useNames = true;
    }
    while (positional.at(-1) === "") positional.pop();
    return `@${call?.name ?? primaryName(def)}(${[...positional, ...named].join(", ")})`;
}

export interface FunctionEditContext {
    source: string;
    syntax: SyntaxAnalysis;
    compiled: CompileScoreResult;
    index: ScoreEditIndex;
    insertAt: number;
    selected: ScoreEditTarget | null;
    definitions?: ReadonlyMap<string, FunctionDef>;
}

export interface FunctionSite {
    def: FunctionDef;
    call?: CallInfo;
    /** 简写只在编辑期间展开，提交时替换原简写 */
    expanded?: string;
    replace?: SourceSpan;
    /** 简写展开前各层的正文范围，用于按原谱清理关系 */
    layerSpans?: SourceSpan[];
}

function voiceSpan(voice: VoiceNode, source: string) {
    const { start, end } = voice.sourceSpan;
    const header = VoiceNode.deSugarAtom(source, start, end);
    return header ? { start: header.next, end: voice.content.sourceSpan.end } : voice.sourceSpan;
}

/** 展开声部头与歌词时沿用原旋律，避免改名或调整间距把整段音符重写为长写 */
function expandedSource(ast: ASTFunctionNode, source: string): string {
    const text = ast.toString(source);
    if (!(ast instanceof VoiceNode || ast instanceof VoicesNode)) return text;
    const call = readCall(text, 0, text.length);
    if (!call) return text;
    if (ast instanceof VoicesNode) {
        return applySourceEdits(text, ast.voices.map((voice, index) => ({
            span: call.args[index].valueSpan, text: expandedSource(voice, source),
        })));
    }
    const span = voiceSpan(ast, source);
    const body = source.slice(span.start, span.end);
    if (span.start === ast.sourceSpan.start) return body;
    return applySourceEdits(text, [{ span: call.args[0].valueSpan, text: `{${body.trim()}}` }]);
}

export function functionSite(
    context: FunctionEditContext, target: ScoreObject | ScoreEditTarget | CallInfo | ASTFunctionNode,
): FunctionSite | undefined {
    const { source, syntax } = context;
    if ("container" in target) {
        if (isFold(target.name)) return foldSite(source, target);
        const node = target.call ?? target.ast ?? target.target;
        return node && functionSite(context, node);
    }
    const ast = target instanceof ASTFunctionNode ? target : "ast" in target ? target.ast : undefined;
    const span = target instanceof ASTFunctionNode ? target.sourceSpan : ast?.sourceSpan ?? target.span;
    const call = "openParenSpan" in target ? target
        : syntax.calls.find(c => c.span.start === span.start && c.span.end === span.end);
    if (call) {
        const name = call.name.toLowerCase();
        const definitions = context.definitions ?? functionDefinitions;
        const def = definitions.get(name) ?? functionDefinitionsAt(source, syntax, span.start, definitions).get(name);
        if (def) return { def, call, replace: span };
    }
    if (!ast?.def || ("inHeader" in target && target.inHeader)) return;
    const expanded = expandedSource(ast, source);
    const parsed = expanded.startsWith("@") && readCall(expanded, 0, expanded.length);
    if (parsed && parsed.closeParenSpan && parsed.span.end === expanded.length) {
        const layerSpans = ast instanceof VoicesNode ? ast.voices.map(voice => voiceSpan(voice, source)) : undefined;
        return { def: ast.def, call: parsed, expanded, replace: span, layerSpans };
    }
}

/** 空位可从源码重新定位，重新打开文件后仍能继续填写 */
export function emptyContentSlots(source: string, syntax: SyntaxAnalysis, definitions = functionDefinitions) {
    const slots: { call: CallInfo; index: number; voice?: string; insertAt?: number }[] = [];
    let voiceNumber = 0;
    for (const call of syntax.calls) {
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

/** 动态参数用值的字面类型选择控件，函数体和条件分支默认填写乐谱 */
export function fieldType(field: FunctionField) {
    if (field.valueType) return field.valueType;
    const type = field.arg.type;
    if (type !== "any" && type !== "raw") return type;
    const value = field.value;
    if (!value) {
        const fallback = field.arg.default;
        if (typeof fallback === "boolean") return "boolean";
        if (typeof fallback === "number") return "number";
        if (typeof fallback === "string") return "string";
        if (fallback && "px" in fallback) return "length";
        return type === "any" ? "content" : "string";
    }
    if (isQuotedString(value)) return "string";
    if (/^(true|false)$/.test(value)) return "boolean";
    if (Number.isFinite(Number(value))) return "number";
    if (parseLength(value)) return "length";
    return "content";
}

/** 读取控件显示值，字段保留原始源码直到用户修改 */
export function fieldInput(field: FunctionField) {
    const raw = field.value ?? "";
    if (fieldType(field) !== "string" || !isQuotedString(raw)) return raw;
    const value = parseString(raw);
    return typeof value === "string" ? value : raw;
}

export function fieldDefault(arg: FunctionArgDef) {
    const value = arg.default;
    if (value == null) return undefined;
    return typeof value === "object" && "px" in value ? formatLength(value) : String(value);
}

export function setFieldInput(field: FunctionField, input: string) {
    const type = fieldType(field);
    if (type === "label") throw new TypeError("请通过点选设置标签");
    if (type === "content") throw new TypeError("请通过内容编辑器填写乐谱");
    if (!input && !(type === "string" && (field.extra || field.arg.default === null || field.arg.default === ""))) {
        field.value = undefined;
        return;
    }
    field.value = type === "string" ? quoteSourceString(input) : input;
}

/** 设置面板的选项来自系统变量和可设置的具名参数 */
export function settingFields(definitions = functionDefinitions) {
    const options = new Map<string, FunctionArgDef>();
    for (const [name, arg] of Object.entries(ParserContext.systemVariables)) options.set(name, arg);
    for (const def of new Set(definitions.values())) {
        for (const arg of def.args) {
            if (isSettableArg(arg)) options.set(`${primaryName(def)}.${arg.name}`, arg);
        }
    }
    return options;
}

/** 一份源码快照上的函数编辑。标签来自谱面目标，宿主只需呈现其余字段 */
export class FunctionDraft {
    readonly name: string;
    readonly fields: FunctionField[];
    readonly picked: LabelTarget[] = [];
    readonly minTargets: number;
    readonly maxTargets: number;
    readonly defining: boolean;
    definitionName = "";
    private readonly labels: FunctionField[];
    private readonly original: string;
    private readonly wrapTuplet: boolean;
    private readonly initialTargets: LabelTarget[];
    private readonly originalLayers = new Map<FunctionField, SourceSpan>();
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
            this.layers.forEach((field, i) => this.originalLayers.set(field, site.layerSpans?.[i] ?? field.original!.valueSpan));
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
        if (this.maxTargets && call) {
            const relation = functionNodeAt(context.compiled.ast, call.span.start);
            const targets = context.index.streamTargets.filter(isLabelTarget);
            const ends = relation ? endpointsOf(relation) : [];
            if (ends.length) {
                for (const ep of ends) {
                    const item = targets.find(t => t.ast === ep || t.labelNode?.target === ep || (t.kind === "note" && t.foldAst === ep));
                    if (item) this.picked.push(item);
                }
            } else {
                for (const { original } of this.labels) {
                    if (!original) continue;
                    const symbol = labelSymbolAt(context.source, context.syntax, original.valueSpan.start);
                    const item = symbol && targets.find(t => t.labelNode?.sourceSpan.end === symbol.declaration.end);
                    if (item) this.picked.push(item);
                }
            }
        }
        this.initialTargets = this.picked.slice();
        if (!call && this.maxTargets && context.selected && isLabelTarget(context.selected)) this.picked.push(context.selected);
    }

    get ready() { return this.picked.length >= this.minTargets; }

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
            const field = this.fields.find(f => f.arg.name === "connect")!;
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
        const masked = preprocessSource(value).maskedSource;
        if (original && value.startsWith("N")) {
            const header = VoiceNode.deSugarAtom(masked, 0, value.length);
            const voice = functionNodeAt(this.context.compiled.ast, original.start);
            if (header && voice instanceof VoiceNode) {
                // 歌词尾段的长度与本轮改过的声部名、旋律无关
                const end = value.length - (original.end - voice.content.sourceSpan.end);
                let start = header.next;
                while (start < end && /\s/.test(value[start])) start++;
                return { value, span: { start, end }, header: header.next };
            }
        }
        const call = readCall(masked, 0, value.length);
        const span = call?.args[0]?.valueSpan;
        if (!call || !span || !["voice", "v"].includes(call.name.toLowerCase())) throw new Error("请选择声部函数");
        return { value, span, call };
    }

    /** 返回可独立制谱的内容，剥去参数最外层的花括号 */
    content(field: FunctionField): string {
        let value = field.value ?? "";
        if (this.name === "voices" && value) {
            const { span } = this.voiceBody(field);
            value = value.slice(span.start, span.end);
        }
        if (value === EMPTY_CONTENT || value === `{${EMPTY_CONTENT}}`) return "";
        return value.startsWith("{") && readBrace(preprocessSource(value).maskedSource, 0, value.length) === value.length - 1
            ? value.slice(1, -1) : value;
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
        const body = `{${source}}`;
        if (this.name === "voices") {
            const { value, span } = this.voiceBody(field);
            field.value = applySourceEdits(value, [{ span, text: body }]);
        } else if (!source && isFold(this.name)) {
            // 堆叠的每行需要可见宿主，空文字占一层但不占时值
            field.value = EMPTY_CONTENT;
        } else field.value = source || field.extra || field.arg.default === null ? body : undefined;
    }

    voiceName(field: FunctionField, name?: string) {
        const { value: voice, call, header } = this.voiceBody(field);
        if (!call) {
            if (name !== undefined) {
                field.value = (name ? `N(${quoteSourceString(name)}):` : "N:") + voice.slice(header);
                return name;
            }
            const title = parseString(voice.slice(2, header - 2).trim());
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
        const span = field.original?.valueSpan;
        let value = field.value === undefined ? fieldDefault(field.arg) : fieldInput(field);
        if (this.site.call && field.value === (span && this.original.slice(span.start, span.end))) {
            const node = functionNodeAt(this.context.compiled.ast, this.site.call.span.start);
            if (node instanceof VoicesNode) return node.connectionSpecs;
            if (node instanceof SetNode) {
                const setting = node.args.get("voices.connect")?.value;
                if (typeof setting === "string") value = setting;
            }
        }
        return parseConnections(value ?? "", span ?? { start: 0, end: 0 });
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
        const removed = [...this.originalLayers].filter(([field]) => !this.fields.includes(field)).map(([, span]) => span);
        if (!removed.length && !this.removedLayers.length) return this.fields;
        const cleanup = removed.length && replace ? deleteWithOrphanCleanup(this.context, removed) : [];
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
            const span = this.originalLayers.get(field);
            if (!span) return field;
            const local = cleanup.filter(e => e.span.start >= span.start && e.span.end <= span.end);
            if (!local.length) return field;
            const value = editSlice(source, span, local);
            if (!layerSpans && field.value === source.slice(span.start, span.end)) return { ...field, value };
            // 同一草稿可能已经改过声部名，清理旋律时保留这些修改
            const original = field.original!.valueSpan;
            const old = { ...field, value: this.original.slice(original.start, original.end) };
            if (this.content(old) !== this.content(field)) return field;
            const copy = { ...field };
            this.setContent(copy, layerSpans ? value.trim() : this.content({ ...field, value }));
            return copy;
        });
    }

    build(): ScoreEditResult & { callText: string; callStart: number } {
        const { source, syntax, index, insertAt } = this.context;
        const { def, call, replace } = this.site;
        if (!this.ready) throw new Error(`至少选择 ${this.minTargets} 个端点`);
        if (this.wrapTuplet) {
            const normal = Number(this.fields[0].value ?? 2);
            const result = applyRelationCommand(source, { kind: "tuplet", targets: this.picked, normal });
            const callText = result.edits.find(edit => edit.text.startsWith("@tuplet("))!.text;
            return { ...result, callText, callStart: result.nextSpan!.start };
        }

        const edits: SourceEdit[] = [];
        let at = replace?.start ?? insertAt;
        let args = def.extraArgs === "content" ? this.layerFields(edits) : this.fields;
        if (this.maxTargets && this.picked.length) {
            const ordered = [...this.picked].sort((a, b) => a.span.start - b.span.start);
            const last = ordered.at(-1)!;
            if (!replace) at = relationInsertAt(source, last);
            const same = call && this.picked.length === this.initialTargets.length && this.picked.every((ep, i) => ep === this.initialTargets[i]);
            let labels = this.labels;
            if (!same) {
                if (last.span.end > at) throw new Error("端点必须在调用之前");
                // 连梁和多端点连音线沿谱面顺序连接。定长关系按点选顺序对应 from、to、open 等参数
                const binding = relationLabels(source, def.extraArgs === "label" ? ordered : this.picked, at, this.name[0], syntax);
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
        let text = formatFunctionCall(def, args, this.original, call);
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
        const parsed = readCall(preprocessSource(text).maskedSource, 0, text.length);
        if (!parsed?.closeParenSpan || parsed.span.end !== text.length) throw new Error("请检查参数的引号与括号");
        // 连续 N: 必须一起展开，否则改写一个声部会拆散整组
        if (this.name === "voice" && this.site.expanded && replace) {
            const voice = functionNodeAt(this.context.compiled.ast, replace.start);
            const group = voice?.parent;
            if (voice instanceof VoiceNode && group instanceof VoicesNode) {
                const outer = new FunctionDraft(this.context, functionSite(this.context, group)!);
                const index = group.voices.indexOf(voice);
                outer.layers[index].value = text;
                const result = outer.build();
                const call = readCall(result.callText, 0, result.callText.length)!;
                const callStart = result.callStart + call.args[index].valueSpan.start;
                return { ...result, callText: text, callStart };
            }
        }
        const edit = replace ? { span: replace, text } : this.maxTargets || this.defining ? relationLineEdit(source, at, text)
            : { span: { start: at, end: at }, text: wrapInsertionText(source, at, text, syntax).fullText };
        // 同一位置先补端点标签，再插入关系调用
        const start = mapSpanThroughEdits({ start: at, end: at }, edits).start + edit.text.indexOf(text);
        edits.push(edit);
        const result = { callText: text, callStart: start, edits: guardSymbolBoundaries(source, edits) };
        if (this.name === "voice" || this.name === "voices") {
            const slot = emptyContentSlots(text, analyzeScoreSyntax(text).syntax).find(s => s.voice);
            if (slot?.insertAt !== undefined) {
                const pos = start + slot.insertAt;
                return { ...result, nextMode: "insert", nextSpan: { start: pos, end: pos } };
            }
        }
        const anchor = this.picked.at(-1)?.span;
        const fallback = this.defining || (replace && !index.targets.some(t => t.span.start === at && t.span.end === replace.end));
        const insert = !replace && this.fields.some(field => field.arg.type === "content");
        return {
            ...result,
            nextMode: fallback || insert ? "insert" : "select",
            nextSpan: fallback ? null : anchor ? mapSpanThroughEdits(anchor, edits) : { start, end: start + text.length },
        };
    }
}

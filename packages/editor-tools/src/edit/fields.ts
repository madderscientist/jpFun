import {
    ParserContext, callArgName, formatLength, isQuotedString, isSettableArg, parseLength, parseString,
    primaryName, quoteSourceString, resolveArgDef,
    type CallArgumentInfo, type CallInfo, type FunctionArgDef, type FunctionDef, type SourceEdit,
} from "jpfun";
import { functionDefinitions } from "../language.js";
import { editSlice } from "./spans.js";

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

/** 空位置继承设置，具名空值复位，原样实参保留空串 */
export function originalValue(source: string, { original, arg, extra }: FunctionField) {
    if (!original) return;
    const { start, end } = original.valueSpan;
    if (start === end && !original.nameSpan && !extra && arg.type !== "raw") return;
    return source.slice(start, end);
}

/** 固定参数按声明排列，变长参数按源码排列，保留每个实参的原始位置 */
export function functionFields(def: FunctionDef, source = "", call?: CallInfo): FunctionField[] {
    const fields: FunctionField[] = def.args.map(arg => ({ arg }));
    call?.args.forEach((original, index) => {
        const name = original.nameSpan && source.slice(original.nameSpan.start, original.nameSpan.end);
        const arg = resolveArgDef(def, name, index);
        const field: FunctionField = arg ? { arg, original }
            : { arg: { type: def.extraArgs ?? "raw" }, original, extra: true, name };
        field.value = originalValue(source, field);
        if (arg) fields[def.args.indexOf(arg)] = field;
        else fields.push(field);
    });
    return fields;
}

/** 新建调用或调整参数结构时，按函数签名重排位置参数和命名参数 */
function composeCall(def: FunctionDef, fields: readonly FunctionField[], call?: CallInfo): string {
    const positional: string[] = [], named: string[] = [];
    const hasExtras = fields.some(f => f.extra && !f.name && f.value !== undefined);
    let useNames = !call && primaryName(def) === "page";
    for (const { arg, extra, name, value, original } of fields) {
        const reset = value === "" && arg.type !== "raw" && arg.name;
        if (extra) {
            if (value === undefined) continue;
            if (name) named.push(`${name}=${value}`);
            else positional.push(value);
        } else if (reset || arg.namedOnly || (arg.name && !hasExtras && (useNames || original?.nameSpan))) {
            if (reset && hasExtras && !arg.namedOnly) positional.push("");
            if (value !== undefined) named.push(`${arg.name}=${value}`);
            useNames ||= !arg.namedOnly;
        } else if (value !== undefined || hasExtras || !arg.name) {
            positional.push(value ?? "");
        } else useNames = true;
    }
    while (positional.at(-1) === "") positional.pop();
    return `@${call?.name ?? primaryName(def)}(${[...positional, ...named].join(", ")})`;
}

/** 改值只写生效的实参，新增具名参数在末尾追加，保留其余源码和被覆盖的实参 */
export function callEdits(def: FunctionDef, fields: readonly FunctionField[], source: string, call: CallInfo): SourceEdit[] {
    const replace = () => [{ span: call.span, text: composeCall(def, fields, call) }];
    const edits: SourceEdit[] = [];
    const additions: string[] = [];
    const remaining = new Set(call.args);
    const removed = new Set<FunctionArgDef>();
    for (const { arg, original, value, extra, name } of fields) {
        if (!original) {
            if (value === undefined) continue;
            const key = extra ? name : arg.name;
            if (!key) return replace();
            additions.push(`${key}=${value}`);
            continue;
        }
        remaining.delete(original);
        const key = original.nameSpan;
        const span = original.valueSpan;
        if (value === undefined) {
            if (!key && span.start === span.end) continue;
            if (extra || arg.type === "raw") return replace();
            removed.add(arg);
            continue;
        }
        if (extra && name !== (key && source.slice(key.start, key.end))) return replace();
        let text = value;
        if (!key && arg.name && value === "" && arg.type !== "raw") {
            // 只有具名空值才复位。后续仍有位置参数时，原处留空并把复位写到末尾
            if (call.args.some(a => a.span.start > original.span.start && !a.nameSpan)) additions.push(`${arg.name}=`);
            else text = `${arg.name}=`;
        }
        if (text !== source.slice(span.start, span.end)) edits.push({ span, text });
    }
    // 只有真正移除了字段才重排，重复传入的固定参数在 fields 中本来就只占一项
    if (remaining.size && functionFields(def, source, call).some(f => f.original && remaining.has(f.original))) return replace();
    if (removed.size) {
        // 同一槽位的旧实参也要删除。右侧仍有位置参数时保留空位，避免后续实参移位
        let next: CallArgumentInfo | undefined;
        for (let i = call.args.length - 1; i >= 0; i--) {
            const item = call.args[i];
            const slot = resolveArgDef(def, callArgName(source, item), i);
            if (!slot || !removed.has(slot)) { next = item; continue; }
            let { start, end } = item.span;
            let gap = "";
            if (!next) {
                if (!i) return replace();
                const comma = call.args[i - 1].commaSpan!;
                gap = source.slice(comma.end, start);
                start = comma.start;
            } else if (next.nameSpan) {
                const comma = item.commaSpan!;
                const limit = call.args[i + 1].span.start;
                gap = source.slice(end, comma.start) + source.slice(comma.end, limit);
                end = limit;
            }
            edits.push({ span: { start, end }, text: gap.trim() ? gap : "" });
        }
    }
    if (additions.length) {
        const last = call.args.at(-1);
        const at = last?.commaSpan?.end ?? last?.span.end ?? call.openParenSpan.end;
        const prefix = !last ? "" : last.commaSpan ? " " : ", ";
        const text = prefix + additions.join(", ");
        const filling = edits.find(e => e.span.start === at);
        if (filling) filling.text += text;
        else edits.push({ span: { start: at, end: at }, text });
    }
    return edits;
}

export function formatFunctionCall(def: FunctionDef, fields: readonly FunctionField[], source = "", call?: CallInfo): string {
    return call ? editSlice(source, call.span, callEdits(def, fields, source, call)) : composeCall(def, fields);
}

/** 动态参数用值的字面类型选择控件，函数体和条件分支默认填写乐谱 */
export function fieldType(field: FunctionField) {
    if (field.valueType) return field.valueType;
    const type = field.arg.type;
    if (type !== "any" && type !== "raw") return type;
    const value = field.value;
    if (!value) {
        const fallback = field.arg.default;
        const kind = typeof fallback;
        if (kind === "boolean" || kind === "number" || kind === "string") return kind;
        if (fallback && typeof fallback === "object" && "px" in fallback) return "length";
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
    const options = new Map<string, FunctionArgDef>(Object.entries(ParserContext.systemVariables));
    for (const def of new Set(definitions.values())) {
        for (const arg of def.args) {
            if (isSettableArg(arg)) options.set(`${primaryName(def)}.${arg.name}`, arg);
        }
    }
    return options;
}

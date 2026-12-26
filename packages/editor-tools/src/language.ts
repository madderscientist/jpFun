import {
    ASTFunctionNode,
    ASTLabelNode,
    ParserContext,
    callArgName,
    defaultFunctions,
    formatLength,
    isSettableArg,
    parseLength,
    parseString,
    primaryName,
    resolveArgDef,
    resolveArgType,
    SymbolNode,
    type ASTNodeBase,
    type BuiltinFunction,
    type CallInfo,
    type FunctionArgDef,
    type FunctionDef,
    type SourceSpan,
    type SourceEdit,
    type SyntaxAnalysis,
    type SyntaxToken,
} from "jpfun";

export function definitionsFor(functions: readonly BuiltinFunction[]): ReadonlyMap<string, FunctionDef> {
    const definitions = new Map<string, FunctionDef>();
    for (const { def } of functions) {
        if (!def) continue;
        for (const name of Array.isArray(def.name) ? def.name : [def.name]) definitions.set(name.toLowerCase(), def);
    }
    return definitions;
}

export const functionDefinitions = definitionsFor(defaultFunctions);

/** 把 core 的系统变量表包装成 `FunctionArgDef`，使 `@set` 的内置选项能直接复用 `argumentDoc` 和参数补全 */
const systemVariables: ReadonlyMap<string, FunctionArgDef & { name: string }> = new Map(
    Object.entries(ParserContext.systemVariables).map(([name, variable]) => [name, {
        name,
        namedOnly: true,
        ...variable,
        // fontsize 在运行时以纯数字 px 存储，文档展示需补回单位
        default: variable.type === "length" && typeof variable.default === "number"
            ? { px: variable.default, em: 0 }
            : variable.default,
    }]),
);

const isSettable = isSettableArg;

/** 解析 `@set` 的键名：无点号查系统变量，`函数名.参数名` 按末个 `.` 查目标函数声明，并将函数别名归一到 `主名.参数名` */
function resolveSetTarget(definitions: ReadonlyMap<string, FunctionDef>, setDef: FunctionDef, rawKey: string) {
    const key = rawKey.toLowerCase();
    const dot = key.lastIndexOf(".");
    if (dot < 0) {
        const arg = systemVariables.get(key);
        return arg ? { def: setDef, arg, key } : null;
    }
    const def = definitions.get(key.slice(0, dot));
    const arg = def && resolveArgDef(def, key.slice(dot + 1), -1);
    return def && arg && isSettable(arg)
        ? { def, arg, key: `${primaryName(def)}.${arg.name}`.toLowerCase() }
        : null;
}

/**
 * 统一构造参数补全项
 * - `sortText` 使用零填充纯数字序号，既保持声明顺序，也供宿主转为 `1.`、`2.` 序号前缀
 * - 未传 `argument` 时表示 `@set` 第一阶段的函数名前缀候选，摘要回退为函数说明
 */
function parameterCandidates(
    items: readonly { label: string; definition: FunctionDef; argument?: FunctionArgDef }[],
): ScoreCompletion[] {
    const width = String(items.length).length;
    return items.map((item, index) => ({
        ...item,
        kind: "parameter",
        detail: item.argument ? item.argument.type : item.definition.description,
        sortText: String(index).padStart(width, "0"),
    }));
}

export function functionNodeAt(node: ASTNodeBase, pos: number): ASTFunctionNode | null {
    if (pos < node.sourceSpan.start || pos >= node.sourceSpan.end) return null;
    for (const child of node.children ?? []) {
        const deeper = functionNodeAt(child, pos);
        if (deeper) return deeper;
    }
    return node instanceof ASTFunctionNode && node.def ? node : null;
}

export function argumentDoc(def: FunctionDef, argument?: FunctionArgDef, position?: number): string {
    // `@set` 第一阶段的函数名前缀候选没有关联单个参数，展示整份函数文档
    if (!argument) return functionDoc(def);
    if (!argument.namedOnly && position === undefined) {
        position = 0;
        for (const item of def.args) {
            if (!item.namedOnly) position++;
            if (item === argument) break;
        }
    }
    const value = argument.default;
    const requirement = value === null ? "必填" : value === undefined ? "可选"
        : `默认 \`${typeof value === "object" && "px" in value ? formatLength(value) : JSON.stringify(value)}\``;
    const title = argument.namedOnly
        ? `**${argument.name}** · 仅命名参数`
        : `**${position}. ${argument.name ?? "位置参数"}**`;
    return `${title} · \`${argument.type}\` · ${requirement}`
        + (argument.description ? `\n\n${argument.description}` : "");
}

export function functionDoc(def: FunctionDef): string {
    const names = Array.isArray(def.name) ? def.name : [def.name];
    let position = 0;
    return [
        `**@${names[0]}** · ${def.description}`,
        names.length > 1 ? `别名：${names.slice(1).map(name => `\`@${name}\``).join("、")}` : "",
        def.details,
        def.args.length ? def.args.map(argument => argumentDoc(def, argument, argument.namedOnly ? undefined : ++position)).join("\n\n") : "无固定参数",
        def.extraArgs ? `支持额外参数${def.extraArgs !== "raw" ? `，额外位置参数类型为 \`${def.extraArgs}\`` : "，由函数解析"}` : "不接受额外参数",
    ].filter(Boolean).join("\n\n");
}

export function callAt(calls: readonly CallInfo[], pos: number): CallInfo | undefined {
    let found: CallInfo | undefined;
    for (const call of calls) {
        if (call.span.start > pos) break;
        if (pos >= call.openParenSpan.end && pos <= (call.closeParenSpan?.start ?? call.span.end)) found = call;
    }
    return found;
}

export function argumentIndexAt(call: CallInfo, pos: number): number {
    return call.args.findIndex(argument => pos <= (argument.commaSpan?.start ?? call.closeParenSpan?.start ?? call.span.end));
}

const USER_IDENT_RE = /^(?!__proto__$)[A-Za-z_]\w*$/;

function parseSimpleDefault(text: string): FunctionArgDef["default"] {
    if (text === "true" || text === "false") return text === "true";
    if (text && Number.isFinite(Number(text))) return Number(text);
    const len = parseLength(text);
    if (len) return len;
    if (text.startsWith('"') && text.endsWith('"')) {
        const s = parseString(text);
        if (typeof s === "string") return s;
    }
    return text;
}

/** 提取 `@fun` 的合法形参声明（按小写去重，排除内置名与系统变量） */
function funArgsOf(source: string, call: CallInfo, definitions: ReadonlyMap<string, FunctionDef>): FunctionArgDef[] {
    const out: FunctionArgDef[] = [];
    const seen = new Set<string>();
    for (const param of call.args.slice(1)) {
        const r = param.nameSpan ?? param.valueSpan;
        const name = source.slice(r.start, r.end), lower = name.toLowerCase();
        if (!USER_IDENT_RE.test(lower) || systemVariables.has(lower) || definitions.has(lower) || seen.has(lower)) continue;
        seen.add(lower);
        out.push({ name, type: "any", default: param.nameSpan ? parseSimpleDefault(source.slice(param.valueSpan.start, param.valueSpan.end)) : null });
    }
    return out;
}

interface UserBinding {
    label: string;
    detail: string;
    kind: "variable" | "function";
    def?: FunctionDef;
}

/** 从已着色的 `{` / `}` 标点还原大括号块范围（openStart → closeEnd，已排除字符串与注释），供作用域、内容字面量与语境判断共用 */
function braceMapOf(source: string, tokens: readonly SyntaxToken[]): Map<number, number> {
    const braces = new Map<number, number>();
    const openStack: number[] = [];
    for (const { kind, span } of tokens) {
        if (kind !== "punctuation") continue;
        if (source[span.start] === "{") openStack.push(span.start);
        else if (source[span.start] === "}" && openStack.length) braces.set(openStack.pop()!, span.end);
    }
    while (openStack.length) braces.set(openStack.pop()!, source.length);
    return braces;
}

/** 按块作用域静态收集光标处可见的用户绑定（含当前 `@fun` 形参与递归自身签名，内层自动遮蔽外层） */
function collectUserBindings(
    source: string,
    analysis: SyntaxAnalysis,
    pos: number,
    definitions: ReadonlyMap<string, FunctionDef>,
    braces = braceMapOf(source, analysis.tokens),
): Map<string, UserBinding> {
    const bindings = new Map<string, UserBinding>();
    const callByStart = new Map(analysis.calls.map(c => [c.span.start, c] as const));

    const visibleAtPos = (at: number) => {
        for (const [s, e] of braces) if (s < at && at < e && !(s < pos && pos < e)) return false;
        for (const c of analysis.calls) {
            if (c.span.start >= at) break;
            const cEnd = c.closeParenSpan?.start ?? c.span.end;
            if (c.openParenSpan.end <= at && at < cEnd
                && (!(pos >= c.openParenSpan.end && pos <= cEnd) || argumentIndexAt(c, at) !== argumentIndexAt(c, pos))) return false;
        }
        return true;
    };

    for (const call of analysis.calls) {
        if (call.span.start > pos) break;
        const callName = call.name.toLowerCase();
        if (callName === "set" && visibleAtPos(call.span.start)) {
            for (const arg of call.args) {
                if (!arg.nameSpan) continue;
                const rawName = source.slice(arg.nameSpan.start, arg.nameSpan.end), lower = rawName.toLowerCase();
                if (!USER_IDENT_RE.test(lower) || systemVariables.has(lower) || definitions.has(lower)) continue;
                const rhs = callByStart.get(arg.valueSpan.start);
                const fullFun = rhs?.name.toLowerCase() === "fun" && rhs.span.end === arg.valueSpan.end ? rhs : undefined;
                if (arg.span.end >= pos) {
                    const body = fullFun?.args[0]?.valueSpan;
                    if (!body || pos < body.start || pos > body.end) continue;
                }
                if (fullFun) {
                    const def: FunctionDef = { name: rawName, description: "自定义函数", details: "", args: funArgsOf(source, fullFun, definitions) };
                    bindings.set(lower, { label: rawName, detail: def.description, kind: "function", def });
                } else if (braces.get(arg.valueSpan.start) === arg.valueSpan.end) {
                    const def: FunctionDef = { name: rawName, description: "自定义乐谱", details: "", args: [] };
                    bindings.set(lower, { label: rawName, detail: def.description, kind: "variable", def });
                } else {
                    bindings.set(lower, { label: rawName, detail: "自定义变量", kind: "variable" });
                }
            }
        } else if (callName === "fun") {
            const body = call.args[0]?.valueSpan;
            if (!body || pos < body.start || pos > body.end) continue;
            for (const p of funArgsOf(source, call, definitions)) {
                bindings.set(p.name!.toLowerCase(), { label: p.name!, detail: "形参", kind: "variable" });
            }
        }
    }
    return bindings;
}

/** 内置函数及当前位置可调用的自定义函数、乐谱变量，键为小写调用名 */
export function functionDefinitionsAt(source: string, analysis: SyntaxAnalysis, pos: number, definitions = functionDefinitions) {
    const available = new Map(definitions);
    for (const [name, binding] of collectUserBindings(source, analysis, pos, definitions)) {
        if (binding.def) available.set(name, binding.def);
    }
    return available;
}

/** 光标位于参数表达式（而非乐谱正文或 `{…}` 内容块）内时返回 true */
function isExpressionContext(
    source: string,
    analysis: SyntaxAnalysis,
    pos: number,
    definitions: ReadonlyMap<string, FunctionDef>,
    bindings: ReadonlyMap<string, UserBinding>,
    braces: ReadonlyMap<number, number>,
): boolean {
    const call = callAt(analysis.calls, pos);
    if (!call) return false;
    const argIndex = argumentIndexAt(call, pos), arg = call.args[argIndex];
    const inValue = arg?.equalsSpan !== undefined && pos > arg.equalsSpan.start;
    const scanFrom = (inValue ? arg.equalsSpan!.end : arg?.span.start) ?? call.openParenSpan.end;
    for (const [s, e] of braces) if (s >= scanFrom && s < pos && pos < e) return false;

    const callName = call.name.toLowerCase();
    const def = definitions.get(callName) ?? bindings.get(callName)?.def;
    if (!def) return true;
    const primary = primaryName(def);
    if (primary === "set") return inValue;
    if (primary === "fun") return (argIndex <= 0 && !arg?.nameSpan) || inValue;
    const type = resolveArgType(def, inValue ? callArgName(source, arg) : undefined, argIndex < 0 ? call.args.length : argIndex);
    return type !== "content" && type !== "label";
}

export function parameterDocAt(
    source: string,
    analysis: SyntaxAnalysis,
    pos: number,
    definitions: ReadonlyMap<string, FunctionDef> = functionDefinitions,
): { pos: number; doc: string } | null {
    const call = callAt(analysis.calls, pos);
    const callName = call?.name.toLowerCase();
    const def = callName ? definitions.get(callName) ?? collectUserBindings(source, analysis, pos, definitions).get(callName)?.def : undefined;
    if (!call || !def) return null;
    const suppliedIndex = argumentIndexAt(call, pos);
    const supplied = call.args[suppliedIndex];
    const name = callArgName(source, supplied);
    const position = suppliedIndex < 0 ? call.args.length : suppliedIndex;
    if (primaryName(def) === "set") {
        // `@set` 无位置参数；未写出 `key=` 前由补全弹窗服务，不回退到“额外位置参数”提示
        const target = name ? resolveSetTarget(definitions, def, name) : null;
        if (!target) return null;
        const prefix = target.def === def ? "" : ` · \`@${primaryName(target.def)}\``;
        return { pos, doc: `\`@${call.name}\`${prefix}\n\n${argumentDoc(target.def, target.arg)}` };
    }
    const argument = resolveArgDef(def, name, position);
    if (argument) return { pos, doc: `\`@${call.name}\`\n\n${argumentDoc(def, argument)}` };
    if (!def.extraArgs) return null;
    const type = name || def.extraArgs === "raw" ? "动态类型" : def.extraArgs;
    return { pos, doc: `\`@${call.name}\`\n\n**${position + 1}. ${name || "额外位置参数"}** · \`${type}\`\n\n此参数由函数处理，具体用法见函数说明` };
}

export interface ScoreCompletion {
    label: string;
    kind: "function" | "symbol" | "parameter" | "label" | "variable";
    detail?: string;
    sortText?: string;
    definition?: FunctionDef;
    argument?: FunctionArgDef;
}

export interface ScoreCompletions {
    range: SourceSpan;
    candidates: ScoreCompletion[];
    validFor?: RegExp;
}

const FUNCTION_PREFIX = /^@[\w./|$-]*$/;

export function completionsAt(
    source: string,
    analysis: SyntaxAnalysis,
    pos: number,
    definitions: ReadonlyMap<string, FunctionDef> = functionDefinitions,
): ScoreCompletions | null {
    if (pos < 0 || pos > source.length) return null;
    // 注释与普通字符串内部不弹补全（允许 `@text(@|)` 正在输入表达式开头的情况）
    const activeToken = analysis.tokens.find(t => t.span.start < pos && pos <= t.span.end);
    if (activeToken && (activeToken.kind === "comment" || activeToken.kind === "string" && source[activeToken.span.start] !== "@")) {
        return null;
    }
    // 左括号前的调用名仍可能是标签，表达式里的符号别名（如 @$）则可能还没有完整 token
    const nameStart = activeToken?.kind === "function" || activeToken?.kind === "label" ? activeToken.span.start : pos - 2;
    let start = pos;
    if (nameStart >= 0 && FUNCTION_PREFIX.test(source.slice(nameStart, pos))) start = nameStart;
    else {
        while (start > 0 && /[\w.]/.test(source[start - 1])) start--;
        if (start > 0 && (source[start - 1] === "@" || source[start - 1] === "$")) start--;
    }
    const word = source.slice(start, pos);
    const range = { start, end: pos };
    // `$` 补全只列内置符号表；SymbolNode.with 派生的符号表不在其中
    if (word.startsWith("$")) {
        return { range, candidates: Object.values(SymbolNode.table).map(symbol => ({
            label: `$${symbol.name}`, kind: "symbol", detail: symbol.description,
        })), validFor: /^\$[\w./-]*$/ };
    }
    if (word.startsWith("@")) {
        const braces = braceMapOf(source, analysis.tokens);
        const bindings = collectUserBindings(source, analysis, pos, definitions, braces);
        const inExpr = isExpressionContext(source, analysis, pos, definitions, bindings, braces);
        const candidates: ScoreCompletion[] = [];
        for (const item of bindings.values()) {
            if (!inExpr && !item.def) continue;
            const kind = inExpr ? item.kind : "function";
            candidates.push({ label: `@${item.label}`, kind, detail: item.detail, definition: kind === "function" ? item.def : undefined });
        }
        if (inExpr) {
            for (const arg of systemVariables.values()) candidates.push({ label: `@${arg.name}`, kind: "variable", detail: arg.description });
        }
        for (const [name, definition] of definitions) {
            candidates.push({ label: `@${name}`, kind: "function", detail: definition.description, definition });
        }
        return { range, candidates, validFor: FUNCTION_PREFIX };
    }
    const { tokens, calls } = analysis;
    const call = callAt(calls, pos);
    const callName = call?.name.toLowerCase();
    const def = callName ? definitions.get(callName) ?? collectUserBindings(source, analysis, pos, definitions).get(callName)?.def : undefined;
    if (!call || !def) return null;
    const argIndex = argumentIndexAt(call, pos);
    const arg = call.args[argIndex];
    const inValue = arg?.equalsSpan !== undefined && pos > arg.equalsSpan.start;
    const position = argIndex < 0 ? call.args.length : argIndex;
    const parameterStart = (position > 0 ? call.args[position - 1].commaSpan?.end : undefined) ?? call.openParenSpan.end;
    if (primaryName(def) === "set") {
        if (inValue || !/^\s*$/.test(source.slice(parameterStart, range.start))) return null;
        // 已用参数统一归一到 `主名.参数名`，使 `n.color` 与 `note.color` 互相排斥
        const used = new Set(call.args.flatMap(item => {
            const key = item !== arg ? callArgName(source, item) : undefined;
            return key ? [resolveSetTarget(definitions, def, key)?.key ?? key] : [];
        }));
        const available = (targetDef: FunctionDef) => {
            const fn = primaryName(targetDef).toLowerCase();
            return targetDef.args.filter((a): a is FunctionArgDef & { name: string } =>
                isSettable(a) && !used.has(`${fn}.${a.name.toLowerCase()}`));
        };
        const dot = word.lastIndexOf(".");
        // 第二阶段（点号后）：按末个 `.` 支持主名、别名或带点扩展函数名，替换起点挪到点号后以保留已写的函数前缀
        if (dot >= 0) {
            const targetDef = definitions.get(word.slice(0, dot).toLowerCase());
            const candidates = targetDef ? parameterCandidates(
                available(targetDef).map(argument => ({ label: argument.name, definition: targetDef, argument })),
            ) : [];
            return candidates.length ? { range: { start: start + dot + 1, end: pos }, candidates, validFor: /^[\w-]*$/ } : null;
        }
        // 第一阶段（点号前）：列出系统变量与仍有未设参数的函数主名；validFor 不含 `.` 以便输入点号时重算进入第二阶段
        const candidates = parameterCandidates([
            ...[...systemVariables.values()]
                .filter(argument => !used.has(argument.name))
                .map(argument => ({ label: argument.name, definition: def, argument })),
            ...[...new Set(definitions.values())]
                .filter(targetDef => available(targetDef).length > 0)
                .map(definition => ({ label: primaryName(definition), definition })),
        ]);
        return candidates.length ? { range, candidates, validFor: /^[\w-]*$/ } : null;
    }
    const type = resolveArgType(def, inValue ? callArgName(source, arg) : undefined, position);
    if (type === "content") {
        const atParameterName = !inValue
            && /^\s*$/.test(source.slice(parameterStart, range.start))
            && (!arg || arg.nameSpan !== undefined || pos >= arg.span.end)
            && !tokens.some(token => token.kind === "atom" && token.span.start === range.start && token.span.end === pos);
        if (!atParameterName) return null;
    }
    const used = new Set(call.args.filter(item => item !== arg).map(item => callArgName(source, item)));
    const candidates: ScoreCompletion[] = inValue ? [] : parameterCandidates(
        def.args.filter((argument): argument is FunctionArgDef & { name: string } =>
            Boolean(argument.name) && !used.has(argument.name!.toLowerCase())
            && (type !== "content" || Boolean(argument.namedOnly) && argument.name!.toLowerCase().startsWith(word.toLowerCase())),
        ).map(argument => ({ label: argument.name, definition: def, argument })),
    );
    if (type === "label" && (inValue || !arg?.nameSpan)) {
        const declared = tokens.filter(token => token.kind === "label" && isLabelDeclaration(source, token));
        for (const name of new Set(declared.map(token => labelName(source, token)))) {
            if (name[0] !== "@") candidates.push({ label: name, kind: "label" });
        }
    }
    return candidates.length ? { range, candidates, validFor: type === "content" ? undefined : /^[\w.-]*$/ } : null;
}

export function parameterCompletionEdit(
    analysis: SyntaxAnalysis,
    range: SourceSpan,
    name: string,
    definitions: ReadonlyMap<string, FunctionDef> = functionDefinitions,
): SourceEdit {
    const call = callAt(analysis.calls, range.end);
    const arg = call && call.args[argumentIndexAt(call, range.end)];
    const existing = arg?.nameSpan;
    const def = call && definitions.get(call.name.toLowerCase());
    if (def && primaryName(def) === "set") {
        // `range.start > arg.span.start` 表示当前替换的是点号后的第二阶段参数名，保留点号左侧前缀与已有 `=值`
        if (arg && range.start > arg.span.start) {
            return { span: { start: range.start, end: existing?.end ?? arg.span.end }, text: name + (existing ? "" : "=") };
        }
        // 第一阶段若选中的不是系统变量，则是函数名前缀，补 `.` 进入下一阶段
        if (!systemVariables.has(name.toLowerCase())) {
            return { span: existing ?? range, text: `${name}.` };
        }
    }
    return { span: existing ?? range, text: name + (existing ? "" : "=") };
}

function isLabelDeclaration(source: string, token: SyntaxToken): boolean {
    return source[token.span.start] === "@";
}

function labelNameRange(source: string, token: SyntaxToken): SourceSpan {
    return { start: token.span.start + (isLabelDeclaration(source, token) ? 1 : 0), end: token.span.end };
}

function labelName(source: string, token: SyntaxToken): string {
    const range = labelNameRange(source, token);
    return source.slice(range.start, range.end);
}

function labelTokenAt(analysis: SyntaxAnalysis, pos: number): SyntaxToken | undefined {
    return analysis.tokens.find(token => token.kind === "label" && pos >= token.span.start && pos <= token.span.end);
}

function declarationFor(source: string, analysis: SyntaxAnalysis, reference: SyntaxToken): SyntaxToken | null {
    const call = callAt(analysis.calls, reference.span.start);
    if (!call) return null;
    const name = labelName(source, reference);
    let found: SyntaxToken | null = null;
    for (const token of analysis.tokens) {
        if (token.span.start >= call.span.start) break;
        if (token.kind === "label" && isLabelDeclaration(source, token) && labelName(source, token) === name) found = token;
    }
    return found;
}

function labelTargetSpan(node: ASTNodeBase, declaration: SourceSpan): SourceSpan | null {
    if (node instanceof ASTLabelNode && node.sourceSpan.start === declaration.start) return node.target.sourceSpan;
    for (const child of node.children ?? []) {
        const found = labelTargetSpan(child, declaration);
        if (found) return found;
    }
    return null;
}

export function labelJumpAt(
    source: string,
    analysis: SyntaxAnalysis,
    pos: number,
    ast: ASTNodeBase | null = null,
): { reference: SourceSpan; target: SourceSpan } | null {
    const reference = labelTokenAt(analysis, pos);
    if (!reference || isLabelDeclaration(source, reference)) return null;
    const declaration = declarationFor(source, analysis, reference);
    if (!declaration) return null;
    const target = (ast && labelTargetSpan(ast, declaration.span)) ?? declaration.span;
    return { reference: reference.span, target };
}

export interface LabelSymbol {
    name: string;
    declaration: SourceSpan;
    references: SourceSpan[];
}

export function labelSymbolAt(source: string, analysis: SyntaxAnalysis, pos: number): LabelSymbol | null {
    const token = labelTokenAt(analysis, pos);
    if (!token) return null;
    const declaration = isLabelDeclaration(source, token) ? token : declarationFor(source, analysis, token);
    if (!declaration) return null;
    const name = labelName(source, declaration);
    const references = analysis.tokens.filter(other => other.kind === "label"
        && !isLabelDeclaration(source, other) && labelName(source, other) === name
        && declarationFor(source, analysis, other) === declaration).map(other => labelNameRange(source, other));
    return { name, declaration: labelNameRange(source, declaration), references };
}
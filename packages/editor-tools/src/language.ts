import {
    ASTFunctionNode,
    ASTLabelNode,
    ParserContext,
    defaultFunctions,
    formatLength,
    isSettableArg,
    parseLength,
    parseString,
    primaryName,
    resolveArgDef,
    SymbolNode,
    type ASTNodeBase,
    type BuiltinFunction,
    type CallInfo,
    type FunctionArgDef,
    type FunctionDef,
    type ScoreSource,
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

/** 解析 `@set` 的键名：无点号查系统变量，`函数名.参数名` 按末个 `.` 查目标函数声明，并将函数别名归一到 `主名.参数名` */
function resolveSetTarget(definitions: ReadonlyMap<string, FunctionDef>, setDef: FunctionDef, key: string) {
    const dot = key.lastIndexOf(".");
    if (dot < 0) {
        const arg = systemVariables.get(key);
        return arg ? { def: setDef, arg, key } : null;
    }
    const def = definitions.get(key.slice(0, dot));
    const arg = def && resolveArgDef(def, key.slice(dot + 1), -1);
    return def && arg && isSettableArg(arg)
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

/** 从乐谱块内也能定位到外层实参，例如 @box({1 2}) 中的 2 */
export function argumentAt(source: ScoreSource, pos: number) {
    let context = source.contextAt(pos);
    while (context?.type === "brace") context = context.parent;
    return context;
}

/** 区间是否恰好是一个完整的乐谱块，例如 {1 2} 是，{1} {2} 不是 */
export function isScoreBlock(source: ScoreSource, start: number, end: number) {
    if (source.rawSource[start] !== "{") return false;
    const block = source.contextAt(start + 1);
    return block?.type === "brace" && block.closed && block.start === start + 1 && block.end === end - 1;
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
        const name = source.slice(r.start, r.end), lower = param.name ?? name.toLowerCase();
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

/** 按块作用域静态收集光标处可见的用户绑定（含当前 `@fun` 形参与递归自身签名，内层自动遮蔽外层） */
function collectUserBindings(
    source: string,
    analysis: SyntaxAnalysis,
    pos: number,
    definitions: ReadonlyMap<string, FunctionDef>,
): Map<string, UserBinding> {
    const bindings = new Map<string, UserBinding>();

    for (const call of analysis.calls) {
        if (call.span.start > pos) break;
        const callName = call.name.toLowerCase();
        if (callName === "set") {
            // 声明在光标之前，只需确认还没有离开声明所在的实参或乐谱块
            if ((analysis.contextAt(call.span.start)?.end ?? Infinity) < pos) continue;
            for (const arg of call.args) {
                const lower = arg.name;
                if (!lower || !arg.nameSpan || !USER_IDENT_RE.test(lower) || systemVariables.has(lower) || definitions.has(lower)) continue;
                const rawName = source.slice(arg.nameSpan.start, arg.nameSpan.end);
                const rhs = analysis.callsByStart.get(arg.valueSpan.start);
                const fullFun = rhs?.name.toLowerCase() === "fun" && rhs.span.end === arg.valueSpan.end ? rhs : undefined;
                if (arg.span.end >= pos) {
                    const body = fullFun?.args[0]?.valueSpan;
                    if (!body || pos < body.start || pos > body.end) continue;
                }
                if (fullFun) {
                    const def: FunctionDef = { name: rawName, description: "自定义函数", details: "", args: funArgsOf(source, fullFun, definitions) };
                    bindings.set(lower, { label: rawName, detail: def.description, kind: "function", def });
                } else if (isScoreBlock(analysis, arg.valueSpan.start, arg.valueSpan.end)) {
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

/** 只在可写表达式的位置补全变量 */
function isExpressionContext(analysis: SyntaxAnalysis, pos: number): boolean {
    const context = analysis.contextAt(pos);
    if (!context || context.type === "brace" || context.type === "content" || context.type === "label" || context.type === "identifier") return false;
    const { call, index } = context;
    const equals = call.args[index]?.equalsSpan;
    return equals ? pos >= equals.end : call.name.toLowerCase() !== "set";
}

export function parameterDocAt(
    source: string,
    analysis: SyntaxAnalysis,
    pos: number,
    definitions: ReadonlyMap<string, FunctionDef> = functionDefinitions,
): { pos: number; doc: string } | null {
    const context = argumentAt(analysis, pos);
    if (!context) return null;
    const { call, index: position } = context;
    const callName = call.name.toLowerCase();
    const def = definitions.get(callName) ?? collectUserBindings(source, analysis, pos, definitions).get(callName)?.def;
    if (!def) return null;
    const name = call.args[position]?.name;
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
        const bindings = collectUserBindings(source, analysis, pos, definitions);
        const inExpr = isExpressionContext(analysis, pos);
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
    const context = argumentAt(analysis, pos);
    if (!context) return null;
    const { call, index: position, start: parameterStart, type } = context;
    const callName = call.name.toLowerCase();
    const def = definitions.get(callName) ?? collectUserBindings(source, analysis, pos, definitions).get(callName)?.def;
    if (!def) return null;
    const arg = call.args[position];
    const inValue = arg?.equalsSpan !== undefined && pos > arg.equalsSpan.start;
    const isSet = primaryName(def) === "set";
    if ((isSet || type === "content") && (inValue || !/^\s*$/.test(source.slice(parameterStart, start)))) return null;
    if (!isSet && type === "content") {
        if (arg && !arg.nameSpan && pos < arg.span.end) return null;
        if (activeToken?.kind === "atom" && activeToken.span.start === start && activeToken.span.end === pos) return null;
    }
    // @set 的已用参数归一到 `主名.参数名`，使 `n.color` 与 `note.color` 互相排斥
    const used = new Set<string>();
    for (const item of call.args) {
        if (item === arg || !item.name) continue;
        const target = isSet && resolveSetTarget(definitions, def, item.name);
        used.add(target ? target.key : item.name);
    }
    if (isSet) {
        const available = (targetDef: FunctionDef) => {
            const fn = primaryName(targetDef).toLowerCase();
            return (arg: FunctionArgDef): arg is FunctionArgDef & { name: string } =>
                isSettableArg(arg) && !used.has(`${fn}.${arg.name.toLowerCase()}`);
        };
        const dot = word.lastIndexOf(".");
        // 第二阶段（点号后）：按末个 `.` 支持主名、别名或带点扩展函数名，替换起点挪到点号后以保留已写的函数前缀
        if (dot >= 0) {
            const targetDef = definitions.get(word.slice(0, dot).toLowerCase());
            const candidates = targetDef ? parameterCandidates(
                targetDef.args.filter(available(targetDef)).map(argument => ({ label: argument.name, definition: targetDef, argument })),
            ) : [];
            return candidates.length ? { range: { start: start + dot + 1, end: pos }, candidates, validFor: /^[\w-]*$/ } : null;
        }
        // 第一阶段（点号前）：列出系统变量与仍有未设参数的函数主名；validFor 不含 `.` 以便输入点号时重算进入第二阶段
        const candidates = parameterCandidates([
            ...[...systemVariables.values()]
                .filter(argument => !used.has(argument.name))
                .map(argument => ({ label: argument.name, definition: def, argument })),
            ...[...new Set(definitions.values())]
                .filter(targetDef => targetDef.args.some(available(targetDef)))
                .map(definition => ({ label: primaryName(definition), definition })),
        ]);
        return candidates.length ? { range, candidates, validFor: /^[\w-]*$/ } : null;
    }
    const candidates: ScoreCompletion[] = inValue ? [] : parameterCandidates(
        def.args.filter((argument): argument is FunctionArgDef & { name: string } =>
            Boolean(argument.name) && !used.has(argument.name!.toLowerCase())
            && (type !== "content" || Boolean(argument.namedOnly) && argument.name!.toLowerCase().startsWith(word.toLowerCase())),
        ).map(argument => ({ label: argument.name, definition: def, argument })),
    );
    if (type === "label" && (inValue || !arg?.nameSpan)) {
        const declared = analysis.tokens.filter(token => token.kind === "label" && isLabelDeclaration(source, token));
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
    const context = argumentAt(analysis, range.end);
    const arg = context?.call.args[context.index];
    const existing = arg?.nameSpan;
    const def = context && definitions.get(context.call.name.toLowerCase());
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

function labelName(source: string, token: SyntaxToken): string {
    return source.slice(token.span.start + (isLabelDeclaration(source, token) ? 1 : 0), token.span.end);
}

function labelAt(source: string, analysis: SyntaxAnalysis, pos: number) {
    const token = analysis.tokens.find(t => t.kind === "label" && pos >= t.span.start && pos <= t.span.end);
    if (!token) return null;
    const name = labelName(source, token);
    if (isLabelDeclaration(source, token)) return { name, declaration: token.span };
    const call = argumentAt(analysis, token.span.start)?.call;
    if (!call) return null;
    let declaration: SourceSpan | null = null;
    for (const other of analysis.tokens) {
        if (other.span.start >= call.span.start) break;
        if (other.kind === "label" && isLabelDeclaration(source, other) && labelName(source, other) === name) declaration = other.span;
    }
    return declaration && { name, declaration, reference: token.span };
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
    const label = labelAt(source, analysis, pos);
    if (!label?.reference) return null;
    const { reference, declaration } = label;
    return { reference, target: (ast && labelTargetSpan(ast, declaration)) ?? declaration };
}

export interface LabelSymbol {
    name: string;
    declaration: SourceSpan;
    references: SourceSpan[];
}

export function labelSymbolAt(source: string, analysis: SyntaxAnalysis, pos: number): LabelSymbol | null {
    const label = labelAt(source, analysis, pos);
    if (!label) return null;
    const { name, declaration } = label;
    const references: SourceSpan[] = [];
    // 引用按调用起点绑定，同一次调用里新声明的同名标签只影响后续调用
    let next = Infinity;
    for (const token of analysis.tokens) {
        if (token.kind !== "label" || token.span.start <= declaration.start || labelName(source, token) !== name) continue;
        if (isLabelDeclaration(source, token)) next = Math.min(next, token.span.start);
        else {
            const call = argumentAt(analysis, token.span.start)?.call;
            if (call && declaration.start < call.span.start && call.span.start <= next) references.push({ ...token.span });
        }
    }
    return { name, declaration: { start: declaration.start + 1, end: declaration.end }, references };
}

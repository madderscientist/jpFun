import type { deSugarAtomFunction, LengthValue, SourceSpan } from "./types.js";
import { Diagnostic, isStackOverflow } from "../diagnostic.js";
import { DEFAULT_TEXT_FONT, JIANPU_NUMBER_FONT } from "../render/text.js";
import type { GrammarBraceNode, GrammarCallNode, GrammarCallNodeRaw, GrammarLabelNode, GrammarNode, CallArgumentInfo, CallInfo } from "./grammarType.js";
import { isNonLineWhitespace } from "./preprocess.js";
import { callArgName, checkCall, readCall, trimRange } from "./parse-utils/call-utils.js";
import { findClosingQuote, isQuotedString, parseString } from "./parse-utils/string-utils.js";
import { readBrace } from "./parse-utils/brace-utils.js";
import { readLabel } from "./parse-utils/label-utils.js";
import { parseLength } from "./parse-utils/length-utils.js";
import { invoke, evalArg, getVariable } from "./evalExpr.js";
import { type ArgsDef, ASTBraceNode, type ASTFunctionNode, type ASTNodeBase, type BuiltinFunction, type ContentValue, type FunctionArgDef, type FunctionArgs, ASTLabelNode, type ParamValueMap, type paramType, type paramValue, ASTTextNode, resolveArgDef, resolveArgType, type Value } from "../functions/ASTtypes.js";

/** string、content 参数中触发求值的 `@标识符` 前缀（可带 `.段`） */
export const VAR_REF_PREFIX_RE = /^@[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/;

export const DEFAULT_FONT_SIZE = 18;
export const DEFAULT_NUMBER_WEIGHT = 700;
const MAX_STEPS = 100000;

// 解析上下文
export class ParserContext {
    /** 系统变量，供 `@set` 读取；只读常量，每个文档的取值在 variables 里 */
    static readonly systemVariables: Readonly<Record<string, Readonly<{ type: Exclude<paramType, "raw">; default: Value; description: string }>>> = Object.freeze({
        fontsize: Object.freeze({
            type: "length",
            default: DEFAULT_FONT_SIZE,
            description: "基准字号，也是 `em` 长度的换算基准"
        }),
        font: Object.freeze({
            type: "string",
            default: DEFAULT_TEXT_FONT,
            description: "普通文字字体"
        }),
        numberfont: Object.freeze({
            type: "string",
            default: JIANPU_NUMBER_FONT,
            description: "音符及同类谱面数字字体"
        }),
        numberweight: Object.freeze({
            type: "number",
            default: DEFAULT_NUMBER_WEIGHT,
            description: "主谱面数字字重，仅控制 `note`、`meter`、`rest`"
        }),
        strict: Object.freeze({
            type: "boolean",
            default: false,
            description: "开启严格的语法检查"
        })
    });

    /**
     * 根解析器为 0，内容参数和大括号子解析器依次加一
     * 分组只存在于 AST 路径，导致语法糖并不会和函数调用一样开辟新的层级，因此只有 0（顶层）是可信的，非零的具体数值不可依赖
     */
    readonly scopeDepth: number;
    /** 全局共享状态：执行预算步数（见 enter） */
    private readonly shared: { steps: number };
    /** 所在函数调用的形参名（含外层），创建内容值时记下它们的值；见 evalExpr.ts */
    params?: string[];

    /** 源代码 */
    readonly source: string;
    /** 解析过程中产生的诊断信息，包含错误和警告 */
    diagnostics: Diagnostic[];
    /** 变量表，存储 `@set` 定义的变量和形参，供解析过程中查询和修改，具有局部作用域；内容变量存未展开的内容值 */
    variables: Record<string, any>;
    /** 函数定义查找表 */
    functions: Map<string, BuiltinFunction>;

    /** 第一轮原子去糖：将文本转为函数调用，或 sugar 标记；第二轮由 sugar 节点自带的 relation 处理 */
    deSugarAtomFns: deSugarAtomFunction[];

    /** .labelable() 返回的承载节点；null 是边界标记，标签绑定不能越过它 */
    labelableNodes: (ASTFunctionNode | null)[];
    /** 本层开始时 labelableNodes 的长度：本层的标签只能绑定其后登记的承载者 */
    private readonly labelFloor: number;

    nodes: ASTNodeBase[]; // 解析结果
    /** 等待右操作数的中缀语法糖，见 deferRightOperand */
    private readonly pendingRight: { left: ASTNodeBase[]; combine: (right?: ASTNodeBase) => ASTNodeBase; chain?: unknown }[] = [];

    constructor(ctx: ParserContext | {
        source: string;
        diagnostics?: Diagnostic[];
        variables?: Record<string, any>;
        functions?: Map<string, BuiltinFunction>;
        labelableNodes?: (ASTFunctionNode | null)[];
        toConsume?: ASTNodeBase[];
    }) {
        if (ctx instanceof ParserContext) {
            // 构建子上下文
            this.scopeDepth = ctx.scopeDepth + 1;
            this.shared = ctx.shared;
            this.params = ctx.params;
            this.source = ctx.source;
            this.diagnostics = ctx.diagnostics; // 诊断信息全局共享
            this.variables = { ...ctx.variables };  // 继承但不修改父上下文的变量
            this.functions = ctx.functions; // 函数定义全局共享
            this.deSugarAtomFns = ctx.deSugarAtomFns; // 去糖方法全局共享
            this.labelableNodes = ctx.labelableNodes;   // 标签是全局属性
            this.labelFloor = ctx.labelableNodes.length;
            this.nodes = [];    // 待消费节点不共享，每个上下文单独维护
        } else {
            this.scopeDepth = 0;
            this.shared = { steps: 0 };
            this.source = ctx.source;
            this.diagnostics = ctx.diagnostics ?? [];
            this.variables = Object.fromEntries(Object.entries(ParserContext.systemVariables).map(([name, definition]) => [name, definition.default]));
            Object.assign(this.variables, ctx.variables);
            this.functions = ctx.functions ?? new Map();
            this.labelableNodes = ctx.labelableNodes ?? [];
            this.labelFloor = 0;
            this.nodes = ctx.toConsume ?? [];
            this.deSugarAtomFns = ParserContext.getDeSugarFns(this.functions.values());
        }
    }

    static getDeSugarFns(classes: Iterable<BuiltinFunction>): deSugarAtomFunction[] {
        // 按函数去重：一个类有多个别名
        const fns = new Set<deSugarAtomFunction>();
        for (const fn of classes) if (fn.deSugarAtom) fns.add(fn.deSugarAtom);
        return [...fns];
    }

    pushNode(node: ASTNodeBase) {
        this.nodes.push(node);
        // 未实现的对标签透明不入表，null 入表成为边界
        const target = (node as ASTFunctionNode).labelable?.();
        if (target !== undefined) this.labelableNodes.push(target);
    }

    // 统一管理系统变量、函数默认参数与自定义变量；函数参数（含点号）传 undefined 时删除局部覆盖
    setVariable(name: string, value: Value | undefined) {
        if (Object.hasOwn(ParserContext.systemVariables, name)) {
            if (name === "fontsize" && value) value = this.length2px(value as LengthValue);
            if (value === undefined || value === "" || (typeof value === "number" && !(value > 0 && Number.isFinite(value)))) value = ParserContext.systemVariables[name].default;
        } else if (value === undefined && name.includes(".")) {
            delete this.variables[name];
            return;
        }
        this.variables[name] = value;
    }

    registerFunctions(functionClasses: readonly BuiltinFunction[]) {
        const map = this.functions;
        for (const funcClass of functionClasses) {
            const def = funcClass.def;
            if (!def) continue; // 没有定义的函数不注册
            const names = Array.isArray(def.name) ? def.name : [def.name];
            for (const name of names) {
                if (map.has(name.toLowerCase())) {
                    throw new Error(`Duplicate function name detected: ${name}`);
                }
                map.set(name.toLowerCase(), funcClass);
            }
        }
        this.deSugarAtomFns = ParserContext.getDeSugarFns(this.functions.values());
    }

    //====== 解析相关 ======//
    /**
     * 扫描 GrammarNode 并构造 AST，用于最终渲染
     * 编辑器语法视图不构造 AST，见 syntax.ts 的 collectSyntax
     * 乐谱嵌套（`{…}`、content 参数、内容值）都经过这里：嵌套深度只受调用栈限制，栈耗尽时由仍有余量的最内层转为诊断
     */
    parse(start: number = 0, end: number = this.source.length) {
        try {
            this.makeNodes(this.parseGrammar(start, end));
        } catch (e) {
            throw isStackOverflow(e) ? Diagnostic.error.ExpansionTooDeep({ start, end }) : e;
        }
        return this.nodes;
    }

    /**
     * 向前寻找最后一个非文本节点下标；
     * 若末尾是标签，则将“被标注节点..标签”原位打包为 ASTBraceNode
     */
    findLastOperandIndex(): number {
        let left = this.nodes.length - 1;
        while (left >= 0 && this.nodes[left] instanceof ASTTextNode) left--;
        if (left < 0) return -1;
        const node = this.nodes[left];
        if (node instanceof ASTLabelNode) {
            let tgt: ASTNodeBase = node.target;
            while (tgt.parent) tgt = tgt.parent;
            const j = this.nodes.lastIndexOf(tgt, left - 1);
            if (j < 0) return -1;
            this.nodes.splice(j, left - j + 1, new ASTBraceNode(
                { start: tgt.sourceSpan.start, end: node.sourceSpan.end },
                this.nodes.slice(j, left + 1),
                null,
            ));
            return j;
        } return left;
    }

    /**
     * 摘出末尾最后一个操作数（含其后置标签）
     * 传入 chain 时，若该操作数恰是同一 chain 挂起合成的唯一右操作数，先合成再返回：同类中缀由此左结合
     */
    takeLeftOperand(chain?: unknown): ASTNodeBase | null {
        const index = this.findLastOperandIndex();
        if (index < 0) return null;
        const node = this.nodes[index];
        this.nodes.length = index;
        const top = this.pendingRight.at(-1);
        if (chain === undefined || top?.chain !== chain || this.nodes.some(n => !(n instanceof ASTTextNode))) return node;
        this.pendingRight.pop();
        this.nodes = top.left;
        return top.combine(node);
    }

    /**
     * 中缀语法糖的右操作数是本层剩余部分的首个非文本节点，要等本层解析完才能确定。
     * 这里只挂起：已有节点留作左侧，后续节点解析到新数组，由 makeNodes 收尾时交给 combine；没有右操作数时 combine 收到 undefined
     * 默认右结合；登记 chain 后，下一个同 chain 的中缀可经 takeLeftOperand 提前合成本帧。提前合成的结果不会进入 nodes，combine 不应有登记之类的副作用
     */
    deferRightOperand(combine: (right?: ASTNodeBase) => ASTNodeBase, chain?: unknown) {
        this.pendingRight.push({ left: this.nodes, combine, chain });
        this.nodes = [];
    }

    /**
     * 第二轮去糖 & 函数节点创建
     * 有副作用 会修改 nodes 和 labelableNodes 等上下文属性
     */
    makeNodes(nodes: (GrammarNode | number)[]) {
        const base = this.pendingRight.length;  // 只收尾本次登记的合成，同一上下文可重入
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            if (typeof node === "number") {
                this.pushText(node, node + 1);
                continue;
            }
            switch (node.kind) {
                case "call":
                    this.pushNode(this.parseCallNode(node));
                    break;
                case "brace":
                    // 大括号节点直接转换为 ASTBraceNode
                    const subParser = new ParserContext(this);
                    this.nodes.push(new ASTBraceNode(node.span, subParser.parse(node.span.start + 1, node.span.end - 1), null));
                    break;
                case "label":
                    // 透明节点不入表，所以表尾就是绑定终点：null 是边界，已被占用的承载者同样到此为止
                    // 本层开头也是边界；外层的后缀标签仍可落到刚结束的内层，如 `{2 3}@m`
                    const tgt = this.labelableNodes.length > this.labelFloor ? this.labelableNodes.at(-1) : null;
                    // label 参数中以 @ 开头的文本预留给表达式（目前 label 参数不求值），所以标签名不能以 @ 开头
                    if (node.label[0] === "@") {
                        this.diagnostics.push(Diagnostic.warning.InvalidLabelName(node.label, node.span));
                    } else if (!tgt) {
                        this.diagnostics.push(Diagnostic.warning.LabelWithoutTarget(node.label, node.span));
                    } else if (tgt.label !== void 0) {
                        this.diagnostics.push(Diagnostic.warning.TargetAlreadyLabeled(node.label, tgt.label, node.span));
                    } else {
                        tgt.label = node.label;
                        // 同时创建一个LabelNode 供编辑器等工具使用
                        this.nodes.push(new ASTLabelNode(node.span, node.label, tgt));
                    } break;
                case "sugar":
                    const next = node.relation(this, nodes, i);
                    if (next === null) this.pushText(node.span.start, node.span.end);  // 发出者放弃，保留为文本
                    else i = next - 1; // 循环会+1
                    break;
            }
        }
        // 由内向外合成，最外层的左侧就是原输出数组；各层剩余节点倒序暂存、最后接回，整体线性
        const tail: ASTNodeBase[] = [];
        while (this.pendingRight.length > base) {
            const { left, combine } = this.pendingRight.pop()!;
            const right = this.nodes;
            let i = 0;
            while (right[i] instanceof ASTTextNode) i++;
            left.push(combine(right[i]));
            for (let k = right.length - 1; k > i; k--) tail.push(right[k]);
            this.nodes = left;
        }
        while (tail.length) this.nodes.push(tail.pop()!);
    }

    /** 追加文本，与紧邻的上一个文本节点合并；新建区间对象，避免改写语法节点的 span */
    private pushText(start: number, end: number) {
        const prev = this.nodes.at(-1);
        if (prev instanceof ASTTextNode && prev.sourceSpan.end === start) prev.sourceSpan.end = end;
        else this.nodes.push(new ASTTextNode({ start, end }, null));
    }

    /**
     * 识别核心语法: 大括号/函数调用/标签，其余尝试语法糖，失败的字符以索引的形式存在于返回值中，供第二轮识别终止符或合并为 TextNode
     * 即使是关系型的语法糖，这一阶段也要将依赖的字符提取为 GrammarSugarNode，供下一阶段处理
     * 必须将第一阶段语法糖识别放到grammar解析中，比如 `@fn()`，引号若作为语法糖会导致后面的 `@` 无效
     * observe 在每个节点识别后、校验前收到该节点及当前上下文；返回 true 即接管该节点：其语法错误只记录诊断不抛出（保留 partial call），
     * 供编辑器在输入途中继续工作。不传或返回 false 时照常抛出。observe 不得改变“识别出什么结构”，否则两条路径会认不同的语言
     */
    parseGrammar(p: number, end: number, observe?: (node: GrammarNode, ctx: ParserContext) => boolean): (GrammarNode | number)[] {
        const nodes: (GrammarNode | number)[] = [];
        /** 返回观察者是否接管该节点 */
        const emit = (node: GrammarNode) => {
            nodes.push(node);
            return observe?.(node, this) ?? false;
        };
        outer: while ((p = skipSpaces(this.source, p, end)) < end) {
            const ch = this.source[p];
            if (ch === "@") {
                const call = readCall(this.source, p, end);
                if (call) {
                    // 先交给观察者再校验：抛错时编辑器仍拿得到已识别的结构
                    const tolerant = emit(Object.assign(call, {
                        kind: "call",
                        typed: false
                    } as const) as GrammarCallNodeRaw);
                    checkCall(call, tolerant ? this.diagnostics : undefined);
                    p = call.span.end;
                    continue;
                }
                // 认为是 label
                const labelResult = readLabel(this.source, p, end);
                if (labelResult) {
                    emit({
                        kind: "label",
                        span: { start: p, end: labelResult.next },
                        label: labelResult.label
                    } as GrammarLabelNode);
                    p = labelResult.next;
                    continue;
                }
                // 既不是调用也不是标签，继续当普通文本处理 比如只有一个@
            }
            if (ch === "{") {
                // 找到结尾
                let braceEnd = readBrace(this.source, p, end);
                // 大括号不匹配 报警 但继续解析 相当于补了一个右大括号
                if (braceEnd < 0) {
                    this.diagnostics.push(
                        Diagnostic.warning.UnmatchedBrace({ start: p, end })
                    );
                    braceEnd = end;
                }
                emit({
                    kind: "brace",
                    span: { start: p, end: braceEnd + 1 }
                } as GrammarBraceNode);
                p = braceEnd + 1;
                continue;
            }
            // 在当前位置尝试所有原子去糖函数 匹配到就立即停止
            for (const fn of this.deSugarAtomFns) {
                const r = fn(this.source, p, end, this.scopeDepth);
                if (r) {
                    emit(r.node); // 一般是 kind="sugar" 的特殊node
                    p = r.next;
                    continue outer;
                }
            } nodes.push(p++);   // 单字符的位置
        } return nodes;
    }

    /**
     * 将内容值或原文区间实例化为正式乐谱 AST 节点：在新的子上下文中解析原文
     * 只有内容值的展开经过 enter（计入预算、代入形参）；content 参数的原文是普通乐谱，与 `{…}` 一样不计预算
     * unwrap 为 true 时（节点函数的 content 参数），单节点直接解包，其余包成位于展开处的大括号
     */
    expandContent(value: ContentValue | SourceSpan, at: SourceSpan, required = true, unwrap = false): ASTNodeBase | null {
        const from = this.labelableNodes.length;
        try {
            const sub = "kind" in value ? this.enter(at, value.params) : new ParserContext(this);
            sub.parse(value.start, value.end);
            return unwrap && sub.nodes.length === 1
                ? sub.nodes[0]
                : new ASTBraceNode({ start: at.start, end: at.end }, sub.nodes, null);
        } catch (e) {
            return this.skipArg(e, required, from);
        }
    }

    /** 进入一次调用或展开：新建子上下文，计入预算，按需写入形参（同时记下形参名供 quote 快照）；深度不设上限，只受调用栈限制 */
    enter(span: SourceSpan, params?: Record<string, Value>): ParserContext {
        if (++this.shared.steps > MAX_STEPS) throw Diagnostic.error.BudgetExceeded(MAX_STEPS, span);
        const sub = new ParserContext(this);
        const names = params ? Object.keys(params) : [];
        if (names.length) {
            Object.assign(sub.variables, params);
            sub.params = (sub.params ?? []).concat(names);
        }
        return sub;
    }

    /** 将源码区间打包为惰性内容值，并附带当前形参快照 */
    quote(span: SourceSpan): ContentValue {
        const content: ContentValue = { kind: "content", start: span.start, end: span.end };
        if (this.params) content.params = Object.fromEntries(this.params.map(name => [name, this.variables[name]]));
        return content;
    }

    /**
     * 可选参数出错时记录诊断并跳过（当前参数退回默认值，不再叠加包装警告）；必填参数、严格模式、内部错误和超出执行预算时继续抛出
     * 跳过时把标签承载者截断到 from，撤销参数内登记的；参数内的标签不越过本层开头，调用前的节点无需恢复
     */
    skipArg(e: unknown, required: boolean, from = this.labelableNodes.length): null {
        if (required || this.variables.strict || !(e instanceof Diagnostic)
            || e.code === "E_EXPANSION_TOO_DEEP" || e.code === "E_BUDGET_EXCEEDED") throw e;
        this.labelableNodes.length = from;
        this.diagnostics.push(e);
        return null;
    }

    parseCallNode(callNode: GrammarCallNode): ASTNodeBase {
        return invoke(this, callNode, true);
    }

    /**
     * 按参数声明匹配实参并求值，分为两步：
     * 1. 按槽位去重（同槽位后写覆写前写，并将槽位移到表尾，以胜出实参自身的源码顺序求值）；未声明且无 `extraArgs` 的实参报警告并忽略；`raw` 参数原样保留 `CallArgumentInfo`；其余类型的纯空白实参不覆盖已有值。
     * 2. 锁定调用前的 `labelCutoff`（避免同调用内展开的 content 污染 label 参数），仅对每个槽位的胜出实参求值并按其原始键（命名或位置索引）写入，被覆盖的实参不求值也不展开；可选实参失败时退回默认值，不复活被覆盖的实参。
     * @returns 参数表；null 表示该调用已作废（诊断已记录、参数内登记的标签已回滚），调用方应丢弃节点，改用对标签透明的占位节点
     */
    resolveArgs(def: ArgsDef, call: CallInfo): FunctionArgs | null {
        const args: FunctionArgs = new Map();
        const slots = new Map<string | number, { key: string | number; arg?: CallArgumentInfo; type: paramType; argDef?: FunctionArgDef }>();
        for (let i = 0; i < call.args.length; i++) {
            const arg = call.args[i];
            const name = callArgName(this.source, arg);
            const argDef = resolveArgDef(def, name, i);
            const type = resolveArgType(def, name, i, argDef);
            const key = name ?? i;
            if (type === void 0) {
                if (name) this.diagnostics.push(Diagnostic.warning.UnknownArg(call.name, this.source.slice(arg.nameSpan!.start, arg.nameSpan!.end), arg.span));
                else { // 多余的位置参数连续出现在命名参数之前，合并为一条警告
                    let last = i;
                    while (last + 1 < call.args.length && !call.args[last + 1].nameSpan) last++;
                    this.diagnostics.push(Diagnostic.warning.TooManyPosArgs(
                        call.name, def.args.filter(a => !a.namedOnly).length,
                        last + 1, { start: arg.valueSpan.start, end: call.args[last].valueSpan.end })
                    );
                    i = last;
                }
                continue;
            }
            const empty = type !== "raw" && arg.valueSpan.start >= arg.valueSpan.end;
            if (empty && !name) continue;
            const slotKey = argDef?.name?.toLowerCase() ?? key;
            // 移到表尾：按胜出实参自身的源码顺序求值与展开
            slots.delete(slotKey);
            slots.set(slotKey, { key, arg: empty ? undefined : arg, type, argDef });
        }
        const labelCutoff = this.labelableNodes.length;
        let unresolvedLabel = false;
        for (const { key, arg, type, argDef } of slots.values()) {
            if (!arg) { args.set(key, undefined); continue; }
            const required = argDef?.default === null;
            const value = type === "raw" ? arg : this.parseArgWithType(arg.valueSpan, type, labelCutoff, required);
            if (value !== null) args.set(key, value);
            else if (type === "label" && (!argDef || required)) unresolvedLabel = true;
        }
        if (unresolvedLabel) {
            this.labelableNodes.length = labelCutoff;
            return null;
        }
        return args;
    }

    /**
     * 根据参数类型解析参数值：先按该类型的字面量解析，不是字面量时交给 evalArg 求值
     * labelCutoff 是标签查找的上界（labelableNodes 的下标），省略时查全部已登记的承载者
     * required 的参数解析失败或类型不符时直接抛出内部错误：返回 null 只会换来掩盖真因的缺参错误
     */
    parseArgWithType<T extends Exclude<paramType, "raw">>(span: SourceSpan, type: T, labelCutoff?: number, required?: boolean): ParamValueMap[T] | null;
    parseArgWithType(span: SourceSpan, type: Exclude<paramType, "raw">, labelCutoff?: number, required = false): Exclude<paramValue, CallArgumentInfo> | null {
        const r = trimRange(this.source, span.start, span.end);
        if (r.start >= r.end) return null; // 纯空白参数视为未提供
        const text = this.source.slice(r.start, r.end);
        switch (type) {
            case "number": {
                const num = Number(text);
                if (Number.isFinite(num)) return num;
                break;
            }
            case "boolean":
                if (text === "true" || text === "false") return text === "true";   // 严格小写
                break;
            case "length": {
                const length = parseLength(text);
                if (length) return length;
                break;
            }
            case "string": {
                // 以成对引号开头且后面还有内容，或以 @名字 开头（有后续或变量已定义）时求值；孤立引号、未定义变量与裸内置名仍是文字
                if (text[0] === '"') {
                    const close = findClosingQuote(this.source, r.start, r.end);
                    if (close < 0 || close === r.end - 1) return this.parseText(r);
                    break;
                }
                const name = VAR_REF_PREFIX_RE.exec(text)?.[0];
                if (!name || name.length === text.length && getVariable(this, name.slice(1)) === undefined) return this.parseText(r);
                break;
            }
            case "content":
                // content 参数是乐谱中的位置：原文就地展开为节点，不进入表达式；乐谱变量写 @m() 放入（见 ParamValueMap.content）
                return this.expandContent(r, r, required, true);
            case "label":
                // 从后向前查找以支持标签覆盖
                for (let i = (labelCutoff ?? this.labelableNodes.length) - 1; i >= 0; i--) {
                    const node = this.labelableNodes[i];
                    if (!node) continue;    // 边界标记不参与按名查找
                    if (node.label == text) return node;   // 标签需要严格匹配
                }
                if (this.variables.strict) throw Diagnostic.error.UnknownLabel(text, r);
                this.diagnostics.push(Diagnostic.warning.UnknownLabel(text, r));
                return null;
        }
        // 无字面量快路径（any / function）或不是该类型的字面量：按表达式求值
        return evalArg(this, r, type, required);
    }

    /** 文字字面量，不求值：去掉成对的引号并解码转义，非法转义时警告并保留原文；纯空白返回 null */
    parseText(span: SourceSpan): string | null {
        const r = trimRange(this.source, span.start, span.end);
        if (r.start >= r.end) return null;
        const text = this.source.slice(r.start, r.end);
        const s = parseString(text);
        if (!(s instanceof Diagnostic)) return s;
        s.span.start += r.start;
        s.span.end += r.start;
        this.diagnostics.push(s);
        return isQuotedString(text) ? text.slice(1, -1) : text;
    }

    length2px(length: LengthValue): number {
        return length.px + length.em * this.variables.fontsize;
    }
}

// 换行转义已经在预处理解决了，这里不用再跳过了
export function skipSpaces(s: string, i: number, end: number): number {
    while (i < end && isNonLineWhitespace(s.charCodeAt(i))) i++;
    return i;
}
/** 反向跳过非换行空白，越界返回 -1 */
export function skipSpacesBack(s: string, i: number, start: number = 0): number {
    while (i >= start && isNonLineWhitespace(s.charCodeAt(i))) i--;
    return i;
}
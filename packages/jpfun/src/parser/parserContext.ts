import type { LengthValue, SourceSpan } from "./types.js";
import { Diagnostic, ErrorDiagnostic, isStackOverflow } from "../diagnostic.js";
import { DEFAULT_TEXT_FONT, JIANPU_NUMBER_FONT } from "../render/text.js";
import type { Grammar, GrammarCallNode, GrammarCallNodeRaw, GrammarItem } from "./grammarType.js";
import { invoke, evalArg, warnExtraArg } from "./evalExpr.js";
import {
    type ArgsDef, ASTBraceNode, type ASTFunctionNode, type ASTNodeBase, type BuiltinFunction, type ContentValue,
    type FunctionArgs, ASTLabelNode, type paramType, type paramValue, ASTTextNode, resolveArgDef, resolveArgType, type Value,
} from "../functions/ASTtypes.js";

export const DEFAULT_FONT_SIZE = 18;
export const DEFAULT_NUMBER_WEIGHT = 700;
const MAX_STEPS = 100000;

/** 第二轮解析上下文，负责在当前作用域中求值、处理关系语法糖并构造 AST */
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

    /** 全局共享状态：执行预算步数（见 enter） */
    private readonly shared: { steps: number };
    /** 所在函数调用的形参名（含外层），创建内容值时记下它们的值；见 evalExpr.ts */
    params?: string[];

    /** 与原文等长的源码，注释和续行符已用空格遮盖，所有 span 仍指向原文 */
    readonly source: string;
    /** 解析过程中产生的诊断信息，包含错误和警告 */
    readonly diagnostics: Diagnostic[];
    /** 变量表，存储 `@set` 定义的变量和形参，具有局部作用域。内容变量存未展开的内容值 */
    variables: Record<string, any>;
    /** 函数定义查找表，与第一轮语法解析共用 */
    readonly functions: ReadonlyMap<string, BuiltinFunction>;

    /** .labelable() 返回的承载节点；null 是边界标记，标签绑定不能越过它 */
    labelableNodes: (ASTFunctionNode | null)[];
    /** 本层开始时 labelableNodes 的长度：本层的标签只能绑定其后登记的承载者 */
    private readonly labelFloor: number;

    /** 本层已构造的 AST 节点，每个上下文单独维护 */
    nodes: ASTNodeBase[] = [];
    /** 等待右操作数的中缀语法糖，见 deferRightOperand */
    private readonly pendingRight: { left: ASTNodeBase[]; combine: (right?: ASTNodeBase) => ASTNodeBase; chain?: unknown }[] = [];

    /** 从 Grammar 创建根上下文，或从父上下文继承当前设置。传入的变量只在本层及其子作用域生效 */
    constructor(ctx: Grammar | ParserContext, variables?: Record<string, any>, diagnostics?: Diagnostic[]) {
        this.functions = ctx.functions;
        if (ctx instanceof ParserContext) {
            this.source = ctx.source;
            this.shared = ctx.shared;
            this.params = ctx.params;
            this.diagnostics = ctx.diagnostics; // 同一次解析共用诊断和执行预算
            this.variables = { ...ctx.variables };  // 继承但不修改父上下文的变量
            this.labelableNodes = ctx.labelableNodes;   // 标签可以跨作用域按名查找
        } else {
            this.source = ctx.source.maskedSource;
            this.shared = { steps: 0 };
            this.diagnostics = diagnostics ?? [];
            this.variables = Object.fromEntries(Object.entries(ParserContext.systemVariables).map(([name, definition]) => [name, definition.default]));
            this.labelableNodes = [];
        }
        this.labelFloor = this.labelableNodes.length;
        if (variables) Object.assign(this.variables, variables);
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

    /** 使用语法节点或表达式时记录警告，遇到错误交给外层决定是否恢复 */
    report(diagnostics: readonly Diagnostic[]) {
        for (const diagnostic of diagnostics) {
            if (diagnostic instanceof ErrorDiagnostic) throw diagnostic;
            this.diagnostics.push(diagnostic);
        }
    }

    /**
     * 遍历本层语法记录，执行函数调用、绑定标签并完成第二轮去糖
     * 每次展开都构造新的 AST，修改本层的 nodes 和各层共享的 labelableNodes
     * 编辑器的语法视图直接遍历同一份语法记录，见 syntax.ts 的 collectSyntax
     */
    makeNodes(nodes: readonly GrammarItem[]) {
        const base = this.pendingRight.length;  // 只收尾本次登记的合成，同一上下文可重入
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            if (typeof node === "number") {
                this.pushText(node, node + 1);
                continue;
            }
            if (node.kind === "error") throw node.diagnostic;
            if (node.diagnostics) this.report(node.diagnostics);
            switch (node.kind) {
                case "call":
                    this.pushNode(this.parseCallNode(node));
                    break;
                case "brace":
                    // 大括号节点直接转换为 ASTBraceNode，块内的设置限于子作用域
                    this.nodes.push(new ASTBraceNode(node.span, this.makeChildren(node.children)));
                    break;
                case "label":
                    // 透明节点不入表，所以表尾就是绑定终点：null 是边界，已被占用的承载者同样到此为止
                    // 本层开头也是边界；外层的后缀标签仍可落到刚结束的内层，如 `{2 3}@m`
                    const tgt = this.labelableNodes.length > this.labelFloor ? this.labelableNodes.at(-1) : null;
                    // 以 @ 开头的名字预留给表达式，所以标签名不能以 @ 开头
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
        if (this.pendingRight.length === base) return this.nodes;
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
        return this.nodes;
    }

    /** 在子作用域构造节点，局部设置只影响这段乐谱 */
    makeChildren(nodes: readonly GrammarItem[]): ASTNodeBase[] {
        return nodes.length ? new ParserContext(this).makeNodes(nodes) : [];
    }

    /** 追加文本，与紧邻的上一个文本节点合并；新建区间对象，避免改写语法节点的 span */
    private pushText(start: number, end: number) {
        const prev = this.nodes.at(-1);
        if (prev instanceof ASTTextNode && prev.sourceSpan.end === start) prev.sourceSpan.end = end;
        else this.nodes.push(new ASTTextNode({ start, end }, null));
    }

    /**
     * 将 content 实参或乐谱值展开为 AST 节点，在新的子上下文中复用已读好的语法记录
     * 只有乐谱值的展开经过 enter，计入预算并代入形参快照。直接写在 content 里的乐谱与 `{…}` 一样不计预算
     * 节点函数的 content 参数传入 unwrap=true，单节点直接解包，其余情况在展开处 at 包成 ASTBraceNode
     * 例如 `@box(1)` 收到一个音符，`@box(1 2)` 收到包含两个音符的 ASTBraceNode
     */
    expandContent(value: ContentValue | readonly GrammarItem[], at: SourceSpan, required = true, unwrap = false): ASTNodeBase | null {
        const from = this.labelableNodes.length;
        try {
            const children = "kind" in value
                ? this.enter(at, value.params).makeNodes(value.nodes)
                : this.makeChildren(value);
            return unwrap && children.length === 1
                ? children[0]
                : new ASTBraceNode(at, children);
        } catch (e) {
            return this.skipArg(isStackOverflow(e) ? Diagnostic.error.ExpansionTooDeep(at) : e, required, from);
        }
    }

    /** 进入一次调用或展开：新建子上下文，计入预算，按需写入形参（同时记下形参名供 quote 快照）；深度不设上限，只受调用栈限制 */
    enter(span: SourceSpan, params?: Record<string, Value>): ParserContext {
        if (++this.shared.steps > MAX_STEPS) throw Diagnostic.error.BudgetExceeded(MAX_STEPS, span);
        const sub = new ParserContext(this, params);
        const names = params ? Object.keys(params) : [];
        if (names.length) {
            // 同名形参只需快照一次，值取当前作用域中最后的绑定
            sub.params = this.params ? [...new Set(this.params.concat(names))] : names;
        }
        return sub;
    }

    /** 将源码区间和语法记录打包为惰性内容值，附带当前形参快照。其余变量在每次展开时读取 */
    quote(span: SourceSpan, nodes: readonly GrammarItem[]): ContentValue {
        const content: ContentValue = { kind: "content", start: span.start, end: span.end, nodes };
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
     * 按参数声明匹配实参并求值，分为两步
     * 1. 按槽位去重，同一槽位后写的覆盖先写的。未声明且无 `extraArgs` 的实参报警告并忽略
     *    `raw` 参数原样保留 `GrammarArgument`。其余类型跳过空的位置参数，具名空值仍参与覆盖
     * 2. 锁定调用前的 `labelCutoff`，避免同一次调用中展开的 content 影响 label 参数
     *    只按胜出实参的源码顺序求值与展开，用原来的参数名或位置索引写入结果
     *    例如 `@div(1, @bad(), n=2)` 会跳过 `@bad()`。可选参数求值失败时回退到默认值，不复活被覆盖的实参
     * @returns 参数表。null 表示本次调用因标签缺失而作废，参数内登记的标签已回滚，调用方改用对标签透明的占位节点
     */
    resolveArgs(def: ArgsDef, call: GrammarCallNodeRaw): FunctionArgs | null {
        const args = new Map<string | number, paramValue | undefined>();
        if (!call.args.length) return args;
        const slots = new Map<string | number, { index: number; type: paramType; required: boolean }>();
        for (let i = 0; i < call.args.length; i++) {
            const arg = call.args[i];
            const { info } = arg;
            // 通过变量调用时，到这里才知道目标函数的参数声明
            const declaration = call.info.dynamic ? resolveArgDef(def, info.name, i) : arg.declaration;
            const type = resolveArgType(def, info.name, declaration);
            if (!type) {
                i = warnExtraArg(this, call.info, i);
                continue;
            }
            if (type !== "raw" && !arg.content && !arg.expr && !info.name) continue;
            const slot = declaration?.name?.toLowerCase() ?? info.name ?? i;
            // 覆盖时移到表尾，按胜出实参自身的源码顺序求值与展开
            slots.delete(slot);
            slots.set(slot, { index: i, type, required: declaration?.default === null || type === "label" && !declaration });
        }
        const labelCutoff = this.labelableNodes.length;
        let unresolvedLabel = false;
        for (const { index, type, required } of slots.values()) {
            const arg = call.args[index];
            const span = arg.info.valueSpan;
            let value: paramValue | null | undefined;
            if (type === "raw") value = arg;
            else if (arg.content) value = this.expandContent(arg.content, span, required, true);
            else if (arg.expr) {
                value = evalArg(this, arg.expr, type === "label" ? "string" : type, required);
                if (value === null) continue;
                if (type === "content") value = this.expandContent(value as ContentValue, span, required, true);
                else if (type === "label") {
                    // 从调用前的最后一个节点往回找，同名标签取最近的一个
                    const label = value as string;
                    let i = labelCutoff - 1;
                    while (i >= 0 && this.labelableNodes[i]?.label !== label) i--;
                    if (i < 0) {
                        if (this.variables.strict) throw Diagnostic.error.UnknownLabel(label, span);
                        this.diagnostics.push(Diagnostic.warning.UnknownLabel(label, span));
                        unresolvedLabel ||= required;
                        continue;
                    }
                    value = this.labelableNodes[i];
                }
            }
            // 具名空值写入 undefined，跳过 @set 并恢复声明的默认值
            if (value !== null) args.set(arg.info.name ?? index, value);
        }
        if (unresolvedLabel) {
            this.labelableNodes.length = labelCutoff;
            return null;
        }
        return args;
    }

    length2px(length: LengthValue): number {
        return length.px + length.em * this.variables.fontsize;
    }
}

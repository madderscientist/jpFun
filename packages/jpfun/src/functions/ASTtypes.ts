import type { SourceSpan, LengthValue, deSugarAtomFunction } from "../parser/types.js";
import type { GrammarArgument, GrammarCallNode, GrammarCallNodeRaw } from "../parser/grammarType.js";
import type { ParserContext } from "../parser/parserContext.js";
import type { Callable, ContentValue, Value, ValueMap, ValueType } from "../parser/evalExpr.js";
import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../diagnostic.js";
import type { Fraction } from "../fraction.js";
import type { TimeFlowModel } from "../lowering/types.js";
import type { TemporalNodeBase } from "./temporal.js";
import type { LoweringContext } from "../lowering/loweringContext.js";
import type { Track } from "../lowering/track.js";
import type { LayoutDecorationHandler } from "../layout/types.js";

export type { SourceSpan, ParserContext, LengthValue, Callable, ContentValue, Value, ValueMap, ValueType };

/** 参数声明与求值结果的映射 */
export interface ParamValueMap extends Omit<ValueMap, "content"> {
    /**
     * content 参数是乐谱中的位置，解析时就地展开为节点，不产生 ContentValue：
     * 只有节点函数声明 content 参数，用户函数与值函数的形参都是 any（`{…}` 在表达式中才是 ContentValue）
     */
    content: ASTNodeBase;
    label: ASTFunctionNode;      // 按名查找到的已标注节点
    any: Value;                  // 按表达式求值，类型由表达式自身决定，不做目标类型限制
    raw: GrammarArgument;        // 由函数自行决定何时使用实参
}
export type paramType = keyof ParamValueMap;
/** 解析后的实参值：值、节点（content、label 参数）或 raw 原始参数 */
export type paramValue = ParamValueMap[paramType];

/** 固化到 Temporal.addon 的函数语义统一使用 `@主函数名` */
export function functionAddonKey<const Name extends string>(name: Name): `@${Name}` {
    return `@${name}`;
}

export class ASTNodeBase {
    // 空数组表示应该有 null表示自己就是叶子 和 timeFlowMode 的默认实现对应
    get children(): ASTNodeBase[] | null { return null; }

    constructor(
        public sourceSpan: Readonly<SourceSpan>,  // 共享语法区间，扩展时整体替换
        public parent: ASTNodeBase | null = null,
    ) {}

    /** 扩展时才创建新区间，避免改写共享的语法节点 span */
    growSpan(span: SourceSpan) {
        const { start, end } = this.sourceSpan;
        if (span.start < start || span.end > end) {
            this.sourceSpan = { start: Math.min(start, span.start), end: Math.max(end, span.end) };
        }
    }

    /**
     * 进入当前层级的回调
     * @param ctx 当前的 lowering 上下文
     * @param track 当前事件所在的纵向音轨
     * @returns 当前节点产生的事件
     */
    loweringEnter(
        _ctx: LoweringContext,
        _track: Track,
    ): Iterable<TemporalNodeBase> {
        return [];
    }

    /**
     * 时间求解模式
     * loweringEnter 返回的事件已规范化并加入索引后调用，决定子节点的展开方式。
     * 需要本轮事件时通过 ctx.getTemporalNodes 查询
     * @returns 返回 null 表示不由通用递归器展开子元素；默认将 children 按 sequence 依次展开
     */
    timeFlowModel(_ctx: LoweringContext): TimeFlowModel | null {
        const children = this.children;
        return children ? { mode: "sequence", children } : null;
    }

    /**
     * 离开当前层级的回调 同 loweringEnter
     *
     * timeOffset 是 children 展开后的当前时间游标。
     * 只有在同步重写本节点已经产生的 Temporal.t/T 时才可原地修改它，避免事件时间与后继事件起点不一致。
     */
    loweringExit(
        _ctx: LoweringContext,
        _track: Track,
        _timeOffset: Fraction,
    ): Iterable<TemporalNodeBase> {
        return [];
    }

    // 去糖后文本输出
    toString(source: string): string {
        return source.slice(this.sourceSpan.start, this.sourceSpan.end);
    }
}

export class ASTTextNode extends ASTNodeBase {
    // pushText 创建的独立区间可原地合并相邻字符
    declare sourceSpan: SourceSpan;
}

// label节点只负责语义标记，不参与渲染和其他逻辑
// 绑定也在解析后完成 和本节点无关
// 主要用途是高亮等编辑器功能
export class ASTLabelNode extends ASTNodeBase {
    label: string;
    /** 被标注的节点。parent 是树结构、会被容器改写，不能用来表达这层关系 */
    readonly target: ASTNodeBase;

    constructor(sourceSpan: SourceSpan, label: string, target: ASTNodeBase, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        this.label = label;
        this.target = target;
    }

    override toString(_: string) {
        return `@${this.label} `;
    }
}

// 表示`{}`
// span.start 是 `{` 的位置; (span.end-1) 是 `}` 的位置
// 判断是否是创建的节点：
export class ASTBraceNode extends ASTNodeBase {
    content: ASTNodeBase[];
    get children() { return this.content; }

    constructor(sourceSpan: SourceSpan, content: ASTNodeBase[], parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        this.content = content;
        this.content.forEach(item => item.parent = this);
    }

    override toString(source: string) {
        return `{${this.content.map(item => item.toString(source)).join("")}}`;
    }
}

export interface FunctionArgDef {
    name?: string;  // 参数名 (可选，位置参数可以没有)
    /** 仅接受命名传参，不占用位置参数序号 */
    namedOnly?: boolean;
    description?: string;
    type: paramType;// 参数类型
    /** 参数默认值：`null` 表示必填（缺参报错），省略或 `undefined` 表示可选且由函数动态决定 */
    default?: Value | null;
}

/** 实参匹配只看参数声明：内置函数的定义、用户函数的值（FunctionValue）都满足 */
export interface ArgsDef {
    args: FunctionArgDef[];     // 参数定义列表
    /** 额外位置参数的类型；允许额外参数时，额外命名参数按 raw 交给函数 */
    extraArgs?: paramType;
}

export interface FunctionDef extends ArgsDef {
    name: string | string[]; // 函数名或别名列表
    description: string; // 函数描述
    details: string; // 使用示例和其他介绍
}

/** 按名称或位置查找参数，位置查找跳过仅命名参数 */
export function resolveArgDef(def: ArgsDef, name: string | undefined, index: number): FunctionArgDef | undefined {
    if (name) {
        const key = name.toLowerCase();
        return def.args.find(arg => arg.name?.toLowerCase() === key);
    }
    for (const arg of def.args) {
        if (!arg.namedOnly && index-- === 0) return arg;
    }
    return undefined;
}

/** 传入参数位置或已有的声明查找结果；额外命名参数原样传递 */
export function resolveArgType(def: ArgsDef, name: string | undefined, arg: number | FunctionArgDef | undefined): paramType | undefined {
    const declaration = typeof arg === "number" ? resolveArgDef(def, name, arg) : arg;
    return declaration?.type ?? (def.extraArgs && name ? "raw" : def.extraArgs);
}

/** 别名里的第一个是主名；`@set` 的 key 和 `getArgValue` 的前缀必须用同一个 */
export function primaryName(def: FunctionDef): string {
    return Array.isArray(def.name) ? def.name[0] : def.name;
}

/** 可由 `@set` 写入默认值的具名参数：排除内容块、标签与原始参数 */
export function isSettableArg(arg: FunctionArgDef): arg is FunctionArgDef & { name: string } {
    return Boolean(arg.name) && arg.type !== "content" && arg.type !== "label" && arg.type !== "raw";
}

/**
 * `函数.参数`（小写）指向的设置：返回主名形式的变量名与参数声明，`@set` 写入与 `@函数.参数` 读取共用
 * 不是设置时为 undefined：没有这个函数或参数，或是内容、标签、原始参数（不能作默认值）
 */
export function resolveSetting(functions: ReadonlyMap<string, BuiltinFunction>, name: string): [string, FunctionArgDef] | undefined {
    const dot = name.lastIndexOf(".");
    const def = dot > 0 ? functions.get(name.slice(0, dot))?.def : undefined;
    if (!def) return undefined;
    const argName = name.slice(dot + 1), arg = resolveArgDef(def, argName, -1);
    if (!arg || !isSettableArg(arg)) return undefined;
    return [`${primaryName(def)}.${argName}`.toLowerCase(), arg];
}

/**
 * 按声明顺序取实参：名字、位置（编号独立于仅命名参数）、`函数.参数` 的设置、声明的默认值依次回落，必填参数缺少时报错；
 * 实参表里显式写入 `undefined`（如具名空值 `arg=`）时跳过 `@set`，直接取声明的默认值
 * 节点函数的 getArgValue 与用户函数的调用共用；fn 是设置的前缀，也用于报错
 */
export function argValues(def: ArgsDef, args: FunctionArgs, ctx: ParserContext, fn: string, span: SourceSpan): (paramValue | undefined)[] {
    const out: (paramValue | undefined)[] = new Array(def.args.length);
    let prefix: string | undefined;
    for (let i = 0, position = 0, left = args.size; i < def.args.length; i++) {
        const argDef = def.args[i];
        const index = argDef.namedOnly ? undefined : position++;
        const name = argDef.name?.toLowerCase();
        let supplied: paramValue | undefined;
        if (left > 0 && name && args.has(name)) { supplied = args.get(name); left--; }
        else if (left > 0 && index !== undefined && args.has(index)) { supplied = args.get(index); left--; }
        else if (name && isSettableArg(argDef)) supplied = ctx.variables[(prefix ??= `${fn.toLowerCase()}.`) + name];
        const value = supplied ?? argDef.default;
        if (value === null) throw Diagnostic.error.MissingArg(fn, index ?? argDef.name!, span, argDef.name);  // 仅命名参数必有名字
        out[i] = value as paramValue | undefined;
    }
    return out;
}

// 构造器只读实参，raw 保留 GrammarArgument，content 已展开为 ASTNodeBase，具名空值用 undefined 恢复内置默认
export type FunctionArgs = ReadonlyMap<string | number, paramValue | undefined>; // 参数值映射，key可以是位置索引（0,1,2...）或命名参数名

// 所有函数节点的基类，提供通用的参数提取方法和标签功能
// 不构造节点的调用（未知名字、乐谱中被忽略的值）实例化本类作占位，def 为 undefined
export class ASTFunctionNode extends ASTNodeBase {
    /**
     * 不实现 = 对标签透明，绑定继续向前找；返回 null = 边界，绑定到此为止；返回节点 = 标签承载者
     */
    labelable?(): ASTFunctionNode | null;
    label?: string; // 可选的标签名，只对 labelable() 选中的节点有效; 或者是label节点

    // 获取函数定义 对于未知函数，不定义def
    static def?: FunctionDef;
    get def(): FunctionDef | undefined {
        return (this.constructor as typeof ASTFunctionNode).def;
    }   // 默认让实例返回静态属性def 后面的类应该只重写static def
    // 实例访问: new ().def 或 new ().constructor.def
    // 静态访问: 类名.def 或 类名.prototype.def

    get callName(): string {
        return this.def ? primaryName(this.def) : "";
    }

    // 原子去糖，默认没有，子类只需要定义 static deSugarAtom 即可；需要关系去糖时在产出的 sugar 节点上挂 relation
    declare static deSugarAtom?: deSugarAtomFunction;

    getArgValue(args: FunctionArgs, ctx: ParserContext): (paramValue | undefined)[] {
        const def = this.def;
        return def ? argValues(def, args, ctx, primaryName(def), this.sourceSpan) : [];
    }

    /** 默认要求正长度，允许隐藏的记号可接受零值 */
    positiveLength(ctx: ParserContext, value: LengthValue, name = "size", allowZero = false): number {
        const px = ctx.length2px(value);
        if (Number.isFinite(px) && (allowZero ? px >= 0 : px > 0)) return px;
        const msg = allowZero ? '@{fn} 的参数 "{arg}" 必须是非负长度' : '@{fn} 的参数 "{arg}" 必须是正长度';
        const params = { fn: this.callName, arg: name };
        if (ctx.variables.strict) throw new ErrorDiagnostic("E_INVALID_SIZE", msg, this.sourceSpan, params);
        ctx.diagnostics.push(new WarningDiagnostic("W_INVALID_SIZE", `${msg}，已回退为默认值`, this.sourceSpan, params));
        return ctx.length2px(resolveArgDef(this.def!, name, -1)!.default as LengthValue);
    }

    override toString(source: string): string {
        const name = this.callName;
        if (!name) return super.toString(source);
        return `@${name} `;
    }

    /**
     * 装饰函数可选的排版声明
     * layout 引擎按 key 收集，不需要识别具体函数类
     * addon 中的 `@key` 标志会使用该装饰
     */
    static layoutDecorationHandler?: LayoutDecorationHandler;

    /**
     * 把调用保存为乐谱值，放置时才求值实参。动态调用只固定这次的目标，实参仍可引用同名变量
     */
    static evaluate(ctx: ParserContext, call: GrammarCallNodeRaw): Value {
        return ctx.quote(call.span, [call.target ? call : { ...call, target: this }]);
    }

    /** 乐谱语境调用：按声明解析参数并将 content 槽位展开为节点后再构造；已类型化的语法糖直接传入 args */
    static parse(ctx: ParserContext, call: GrammarCallNode): ASTNodeBase {
        const Ctor = this as unknown as ASTFunctionClass;
        if (call.typed) return new Ctor(call.span, call.args, ctx, null);
        const args = ctx.resolveArgs(Ctor.def!, call);
        if (!args) return new ASTFunctionNode(call.span, null);
        const node = new Ctor(call.span, args, ctx, null, call);
        // 动态实参可能展开自其他位置，调用区间不能扩展到变量定义处
        if (call.info.dynamic) node.sourceSpan = call.span;
        return node;
    }

    /**
     * 在子树里找标签承载者
     * 未实现 labelable = 透明，继续下潜；实现了就采信它的返回值，null 即拒绝，不再往里找。
     * 拒绝时别退回去遍历 children —— grace 的 labelable() 内部已经走过整棵子树
     * 只有函数节点声明 labelable，别的节点读到的必是 undefined，所以无需 instanceof
     */
    static findLabelable(node: ASTNodeBase): ASTFunctionNode | null {
        const self = node as ASTFunctionNode;
        if (self.labelable) return self.labelable();
        for (const child of node.children ?? []) {
            const target = ASTFunctionNode.findLabelable(child);
            if (target) return target;
        }
        return null;
    }
}

/**
 * 内置函数统一契约（位于 ASTFunctionNode 之上的抽象，继承 Callable）：
 * 节点函数类与值函数（如 `@fun`、`@if`）同表登记，共用 def 与 evaluate（表达式语境）；
 * 节点函数提供 parse，接收乐谱中的显式调用或语法糖组好的参数。值函数通过显式调用求值，乐谱中只展开内容值
 */
export interface BuiltinFunction extends Callable {
    def?: FunctionDef;
    /** 指定 raw 参数的写法，默认按表达式读取。例如 @set(font=...) 的值按 string 读取 */
    rawArgSyntax?(key: string | number, functions: ReadonlyMap<string, BuiltinFunction>): paramType | "identifier";
    parse?(ctx: ParserContext, call: GrammarCallNode): ASTNodeBase;
    deSugarAtom?: deSugarAtomFunction;
    layoutDecorationHandler?: LayoutDecorationHandler;
}

ASTFunctionNode satisfies BuiltinFunction;

// 有实际含义的函数类的构造都应该长这样
export interface ASTFunctionClass extends BuiltinFunction {
    new (
        sourceSpan: Readonly<SourceSpan>,
        args: FunctionArgs,
        ctx: ParserContext,
        parent: ASTNodeBase | null,
        call?: GrammarCallNodeRaw,
    ): ASTFunctionNode;
    readonly prototype: ASTFunctionNode;
    parse(ctx: ParserContext, call: GrammarCallNode): ASTNodeBase;
}

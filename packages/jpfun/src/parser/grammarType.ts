import type { SourceSpan, deSugarRelationFunction } from "./types.js";
import type { BuiltinFunction, FunctionArgDef, FunctionArgs, paramType } from "../functions/ASTtypes.js";
import type { Expr } from "./evalExpr.js";
import type { Diagnostic } from "../diagnostic.js";

/** 同一份语法可以用于高亮，也可以在不同变量环境下反复构造 AST */
export interface Grammar {
    readonly source: ScoreSource;
    readonly nodes: readonly GrammarItem[];
    readonly functions: ReadonlyMap<string, BuiltinFunction>;
}

export type GrammarNode =
    | { readonly kind: "error"; readonly diagnostic: Diagnostic; readonly span: Readonly<SourceSpan> }
    | GrammarBraceNode
    | GrammarLabelNode
    | GrammarCallNode
    | GrammarSugarNode;

/** 未被识别的单个字符保留原文下标 */
export type GrammarItem = GrammarNode | number;

export interface GrammarNodeBase {
    readonly span: Readonly<SourceSpan>;
    /** 高亮时收集，编译时只在使用此节点时报告 */
    readonly diagnostics?: readonly Diagnostic[];
}

/** 语法糖可按源码顺序给出不重叠的子区间，缺省为 operator */
type SugarSyntax = SyntaxTokenKind | readonly SyntaxToken[];

export interface GrammarBraceNode extends GrammarNodeBase {
    readonly kind: "brace";
    /** 未闭合时 span.end 为实际读取上限 */
    readonly closed: boolean;
    readonly children: readonly GrammarItem[];
}

export interface GrammarLabelNode extends GrammarNodeBase {
    readonly kind: "label";
    readonly label: string;
}

export interface GrammarCallNodeRaw extends GrammarNodeBase {
    readonly kind: "call";
    readonly typed: false;
    readonly info: CallInfo;
    /** 注册函数在读调用时确定，变量转发的节点函数在成为内容值时确定 */
    readonly target?: BuiltinFunction;
    readonly args: readonly GrammarArgument[];
}   // 只有正规函数调用写法才会生成 GrammarCallNodeRaw

/** 显式实参保存静态匹配结果和读好的内容或表达式，空参数只保留位置 */
export interface GrammarArgument {
    readonly info: CallArgumentInfo;
    readonly declaration?: FunctionArgDef;
    readonly expr?: Expr;
    readonly content?: readonly GrammarItem[];
}

export interface GrammarCallNodeTyped extends GrammarNodeBase {
    readonly kind: "call";
    readonly name: string;
    readonly typed: true;
    readonly args: FunctionArgs;
    readonly syntaxKind?: SugarSyntax;
}

export type GrammarCallNode = GrammarCallNodeRaw | GrammarCallNodeTyped;

/**
 * 语法糖节点，由发出它的 deSugarAtom 同时给出数据和第二轮的处理函数
 */
export interface GrammarSugarNode extends GrammarNodeBase {
    readonly kind: "sugar";
    readonly data?: unknown;
    readonly relation: deSugarRelationFunction;
    readonly syntaxKind?: SugarSyntax;
}

/**
 * 调用的具体源码结构。除语义名称外保留括号、参数名、等号、逗号和值的 span，
 * AST 参数解析与编辑器高亮/补全共同使用这一份数据
 */
export interface CallInfo {
    /** 调用名（不包含 `@` 前缀），例如 `note`、`set` */
    readonly name: string;
    /** 调用目标由变量提供，所有实参均按表达式书写 */
    readonly dynamic: boolean;
    /** 整个调用表达式在源码中的范围 */
    readonly span: Readonly<SourceSpan>;
    /** 调用名在源码中的范围，包含 `@` 前缀 */
    readonly nameSpan: Readonly<SourceSpan>;
    /** 左括号 `(` 在源码中的范围 */
    readonly openParenSpan: Readonly<SourceSpan>;
    /** 右括号 `)` 在源码中的范围；调用未闭合时不存在 */
    readonly closeParenSpan?: Readonly<SourceSpan>;
    /** 按源码顺序排列的调用参数 */
    readonly args: readonly CallArgumentInfo[];
}

export interface CallArgumentInfo {
    /** 命名参数的小写名称，位置参数无此值 */
    readonly name?: string;
    /** 整个调用参数在源码中的范围 */
    readonly span: Readonly<SourceSpan>;
    /** 值的范围 */
    readonly valueSpan: Readonly<SourceSpan>;
    /** 命名参数 name 的范围 */
    readonly nameSpan?: Readonly<SourceSpan>;
    /** 命名参数 等号 的范围 */
    readonly equalsSpan?: Readonly<SourceSpan>;
    /** 尾随逗号的范围 */
    readonly commaSpan?: Readonly<SourceSpan>;
}

/** 编辑器展示所需的词法角色；不参与 AST 或 lowering 语义 */
export type SyntaxTokenKind =
    | "comment"      // 注释
    | "string"       // 字符串字面量
    | "function"     // 函数调用名
    | "variable"     // 表达式中的 @变量 引用
    | "label"        // 标签
    | "property"     // 命名参数名
    | "number"       // 数字字面量
    | "boolean"      // 布尔字面量
    | "length"       // 带单位的长度值
    | "atom"         // 独立成元素的原子语法糖，例如音符
    | "operator"     // 操作符形式的语法糖或表达式运算符
    | "punctuation"; // 括号、逗号、等号 等标点

/** 指向原始源码的非重叠着色区间 */
export interface SyntaxToken {
    readonly kind: SyntaxTokenKind;
    readonly span: Readonly<SourceSpan>;
}

/** 实参或乐谱块的内部区间。光标在两端时仍在本层，parent 指向外层 */
export type SourceContext = Readonly<SourceSpan> & { readonly parent?: SourceContext } & (
    | { readonly type: "brace"; readonly closed: boolean }
    /** type 为解析时采用的参数类型，空调用和尾逗号之后也有可填写的参数位置 */
    | { readonly type: paramType | "identifier"; readonly call: CallInfo; readonly index: number }
);

/** 源码索引，位置均指向原文 */
export interface ScoreSource {
    readonly rawSource: string;
    readonly maskedSource: string;
    readonly lineStarts: readonly number[];
    readonly commentSpans: readonly Readonly<SourceSpan>[];
    /** 按原文顺序收录所有显式调用，包括未执行的分支 */
    readonly callsByStart: ReadonlyMap<number, CallInfo>;
    /** 光标所在的最内层实参或乐谱块，顶层返回 undefined */
    contextAt(pos: number): SourceContext | undefined;
}

/**
 * 面向编辑器的源码视图
 * tokens 用于着色，calls 保留调用与参数边界供补全定位；两者都引用原始源码 offset
 * tokens 按起点升序且互不重叠；calls 按起点严格递增，外层调用在内层之前
 */
export interface SyntaxAnalysis extends ScoreSource {
    tokens: SyntaxToken[];
    calls: CallInfo[];
}

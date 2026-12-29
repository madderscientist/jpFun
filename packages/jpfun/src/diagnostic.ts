import type { SourceSpan } from "./parser/types.js";

export interface LineColRange {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
}

export type DiagnosticParams = Readonly<Record<string, string>>;

/** 描述源码中的一个问题，可在高亮和多次编译之间共享 */
export abstract class Diagnostic {
    /** 诊断代码 */
    readonly code: string;
    /** 诊断消息，描述问题的具体信息 */
    readonly message: string;
    /** 诊断位置，指示问题在源代码中的位置 */
    readonly span: Readonly<SourceSpan>;
    /** 诊断消息中的结构化参数（构造时复制并字符串化，不修改或持有原对象） */
    readonly params?: DiagnosticParams;

    // 多语言支持：仅需要替换此函数
    static format(code: string, message: string, params?: DiagnosticParams): string {
        return params
            ? message.replace(/\{(\w+)\}/g, (match, k: string) => Object.hasOwn(params, k) ? params[k] : match)
            : message;
    }

    constructor(
        code: string,
        message: string,
        span: SourceSpan,
        params?: Record<string, string | number | { toString(): string }>,
    ) {
        this.code = code;
        this.span = Object.freeze({ start: span.start, end: span.end });
        if (params) {
            const dict: Record<string, string> = {};
            for (const key of Object.keys(params)) dict[key] = String(params[key]);
            this.params = Object.freeze(dict);
        }
        this.message = Diagnostic.format(code, message, this.params);
        // 插件的派生类还要初始化自己的字段
        if (new.target === ErrorDiagnostic || new.target === WarningDiagnostic) Object.freeze(this);
    }

    toString(): string { return `${this.code}: ${this.message}`; }

    toLineCol(lineStarts: ArrayLike<number>): LineColRange {
        const start = Diagnostic.offsetToLineCol(this.span.start, lineStarts);
        const end = Diagnostic.offsetToLineCol(this.span.end, lineStarts);
        return {
            startLine: start.line,
            startColumn: start.column,
            endLine: end.line,
            endColumn: end.column,
        };
    }

    static offsetToLineCol(offset: number, lineStarts: ArrayLike<number>): { line: number; column: number } {
        const count = lineStarts.length;
        if (count === 0) return { line: 1, column: Math.max(0, offset) + 1 };
        let target = offset;
        if (target < 0) target = 0;

        let lo = 0;
        let hi = count - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (lineStarts[mid] <= target) lo = mid + 1;
            else hi = mid - 1;
        }
        const lineIndex = Math.max(0, hi);
        const lineStart = lineStarts[lineIndex] ?? 0;
        return {
            line: lineIndex + 1,
            column: target - lineStart + 1,
        };
    }

    declare static readonly error: typeof errors;
    declare static readonly warning: typeof warnings;
}

/** 位置参数从 1 起数并附上名字；仅命名参数只写名字 */
const formatArg = (arg: string | number, name?: string) => typeof arg === "string"
    ? `参数 "${arg}"` : `第 ${arg + 1} 个参数${name ? `（${name}）` : ""}`;
const briefRef = (ref: string) => {
    const s = ref.replace(/\s+/g, " ");
    return s.length > 30 ? `${s.slice(0, 29)}…` : s;
};

// 两个基类区分 Warning 和 Error
export class ErrorDiagnostic extends Diagnostic {}
export class WarningDiagnostic extends Diagnostic {}

/** 编译中断时保留本轮诊断，最后一条是触发中断的 cause */
export class CompilationError extends Error {
    declare readonly cause: Diagnostic;
    readonly diagnostics: readonly Diagnostic[];

    constructor(previous: readonly Diagnostic[], cause: Diagnostic) {
        super(cause.message, { cause });
        this.name = cause.code;
        this.diagnostics = Object.freeze([...previous, cause]);
    }

    /** 只包装中断编译的诊断。提供 span 时将栈溢出定位到该区间 */
    static capture<T>(diagnostics: readonly Diagnostic[], run: () => T, span?: SourceSpan): T {
        try { return run(); } catch (e) {
            const cause = span && isStackOverflow(e) ? Diagnostic.error.ExpansionTooDeep(span) : e;
            if (cause instanceof Diagnostic) throw new CompilationError(diagnostics, cause);
            throw e;
        }
    }
}

/** 宿主调用栈耗尽：V8 与 JavaScriptCore 抛 RangeError（Maximum call stack size exceeded），SpiderMonkey 抛 InternalError（too much recursion） */
export function isStackOverflow(e: unknown): boolean {
    return e instanceof Error && (e.name === "RangeError" && e.message.includes("Maximum call stack size exceeded")
        || e.name === "InternalError" && e.message.includes("too much recursion"));
}

const errors = {
    MissingArg: (functionName: string, argumentName: string | number, span: SourceSpan, name?: string) =>
        new ErrorDiagnostic(
            "E_MISSING_REQUIRED_ARG",
            "@{fn} 缺少必需的{arg}", span,
            { fn: functionName, arg: formatArg(argumentName, name) }
        ),
    PosAfterNamedArg: (functionName: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_POSARG_AFTER_KWARG",
            "@{fn} 的位置参数出现在命名参数之后，这是不允许的", span,
            { fn: functionName }
        ),
    EmptyContent: (functionName: string, argumentName: string | number, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_EMPTY_CONTENT",
            "@{fn} 的{arg}内容为空（或无可用内容）；请提供有效内容", span,
            { fn: functionName, arg: formatArg(argumentName) }
        ),
    UnterminatedCall: (functionName: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_UNTERMINATED_CALL",
            "函数调用未闭合：@{fn}(...)", span,
            { fn: functionName }
        ),
    UnknownFunction: (functionName: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_UNKNOWN_FUNCTION",
            "未知函数：@{fn}，请检查拼写", span,
            { fn: functionName }
        ),
    NotAFunction: (name: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_NOT_A_FUNCTION",
            "@{name} 不是函数，不能调用；读取请在参数中写 @{name}", span,
            { name }
        ),
    ValueType: (ref: string, actual: string, expected: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_VALUE_TYPE",
            "{ref} 的类型是 {actual}，此处需要 {expected}", span,
            { ref: briefRef(ref), actual, expected }
        ),
    UnknownLabel: (labelName: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_UNKNOWN_LABEL",
            '未知标签："{label}"', span,
            { label: labelName }
        ),
    ExpansionTooDeep: (span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_EXPANSION_TOO_DEEP",
            "嵌套过深，调用栈已耗尽，可能是递归没有终止", span,
        ),
    BudgetExceeded: (max: number, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_BUDGET_EXCEEDED",
            "调用函数与展开乐谱共超过 {max} 步，可能是递归没有终止", span,
            { max }
        ),
    FunParam: (name: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_FUN_PARAM",
            '形参名 "{name}" 无效：须以字母或下划线开头，只含字母、数字和下划线，且不能与内置函数、系统变量或其他形参同名', span,
            { name: briefRef(name) }
        ),
    ExprSyntax: (token: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_EXPR_SYNTAX",
            '"{token}" 处语法无效：可能缺少运算符、文字未加引号，或内部引号未写 \\"', span,
            { token }
        ),
    ExprIncomplete: (span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_EXPR_INCOMPLETE",
            "表达式不完整：缺少操作数，或括号、引号未闭合", span
        ),
    UndefinedName: (name: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_UNDEFINED_NAME",
            "@{name} 未定义；变量请先 @set，文字请加引号", span,
            { name }
        ),
    OperandType: (op: string, types: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_OPERAND_TYPE",
            "{op} 不能用于 {types}", span,
            { op, types }
        ),
    InvalidResult: (span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_INVALID_RESULT",
            "运算结果不是有限数（除以零或溢出）", span
        ),
    InvalidLength: (value: string, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_INVALID_LENGTH",
            '无效的长度值："{value}"；单位仅支持 px 和 em', span,
            { value }
        ),
    BreakInsideEvent: (span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_BREAK_INSIDE_EVENT",
            "换行或换页切断了一个仍在持续的事件；请把长音写成多个事件，或调整换行、换页的位置", span
        ),
    PageOverflow: (required: number, available: number, span: SourceSpan) =>
        new ErrorDiagnostic(
            "E_PAGE_OVERFLOW",
            "谱面行需要 {required}px 高度，但页面内容区只有 {available}px", span,
            { required, available }
        ),
};

const warnings = {
    InvalidUnicodeEscape: (span: SourceSpan) =>
        new WarningDiagnostic(
            "W_STRING_INVALID_UNICODE_ESCAPE",
            "无效的 Unicode 转义：请使用 \\uXXXX（四位十六进制数字）；将保留该字符串原文", span
        ),
    UnknownFunction: (functionName: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_UNKNOWN_FUNCTION",
            "未知函数：@{fn}，将被忽略", span,
            { fn: functionName }
        ),
    NotAFunction: (name: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_NOT_A_FUNCTION",
            "@{name} 不是函数，将被忽略；读取请在参数中写 @{name}", span,
            { name }
        ),
    TooManyPosArgs: (functionName: string, expected: number, actual: number, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_TOO_MANY_POS_ARGS",
            "@{fn} 接收了过多的位置参数，期望不超过 {expected} 个，但得到了 {actual} 个", span,
            { fn: functionName, expected, actual }
        ),
    UnknownArg: (functionName: string, argumentName: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_UNKNOWN_ARG",
            '@{fn} 没有名为 "{arg}" 的参数；该参数将被忽略', span,
            { fn: functionName, arg: argumentName }
        ),
    UnusedValue: (type: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_UNUSED_VALUE",
            "调用得到 {type} 类型的值，乐谱中只能放 content；该值将被忽略", span,
            { type }
        ),
    UnmatchedBrace: (span: SourceSpan) =>
        new WarningDiagnostic(
            "W_UNMATCHED_BRACE",
            "未匹配的大括号：缺少右大括号 '}'；将尝试自动修复", span
        ),
    InvalidLabelName: (labelName: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_INVALID_LABEL_NAME",
            '标签名 "{label}" 不能以 "@" 开头；标签将被忽略', span,
            { label: labelName }
        ),
    LabelWithoutTarget: (labelName: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_LABEL_WITHOUT_TARGET",
            '标签 "{label}" 没有可绑定的目标；标签将被忽略', span,
            { label: labelName }
        ),
    TargetAlreadyLabeled: (newLabel: string, oldLabel: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_TARGET_ALREADY_LABELED",
            '目标已标注为 "{oldLabel}"，"{newLabel}" 将被忽略', span,
            { oldLabel, newLabel }
        ),
    UnknownLabel: (labelName: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_UNKNOWN_LABEL",
            '未知标签："{label}"，该调用将被忽略', span,
            { label: labelName }
        ),
    UnresolvedEndpoint: (functionName: string, span: SourceSpan) =>
        new WarningDiagnostic(
            "W_UNRESOLVED_ENDPOINT",
            "@{fn} 有端点找不到对应的谱面对象；该关系将被忽略", span,
            { fn: functionName }
        ),
    ZeroTimeTrack: (span: SourceSpan, trackOrder: number) =>
        new WarningDiagnostic(
            "W_ZERO_TIME_TRACK",
            "第 {track} 个子轨道的时长为 0", span,
            { track: trackOrder }
        ),
};

// 工厂表是全局常量：表与绑定都不可改写
Object.defineProperties(Diagnostic, {
    error: { value: Object.freeze(errors), enumerable: true },
    warning: { value: Object.freeze(warnings), enumerable: true },
});

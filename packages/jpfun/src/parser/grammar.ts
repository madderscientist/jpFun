import { Diagnostic, isStackOverflow } from "../diagnostic.js";
import { type BuiltinFunction, resolveArgDef, resolveArgType } from "../functions/ASTtypes.js";
import type {
    CallArgumentInfo, CallInfo, Grammar, GrammarArgument, GrammarBraceNode, GrammarCallNodeRaw, GrammarItem,
    GrammarNode, ScoreSource, SourceContext,
} from "./grammarType.js";
import { NAME, readExpr, stringLiteral, wordEnd, type Expr } from "./evalExpr.js";
import type { deSugarAtomFunction, SourceSpan } from "./types.js";

/** 判断字符是否为行内空白 */
export function isNonLineWhitespace(code: number) {
    if (code < 128) return code === 32 || code === 9 || code === 11 || code === 12;
    return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
        || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/** 在已遮盖注释和续行的源码中向前跳过行内空白，保留换行 */
export function skipSpaces(s: string, i: number, end: number): number {
    while (i < end && isNonLineWhitespace(s.charCodeAt(i))) i++;
    return i;
}

/** 反向跳过行内空白，越过区间起点时返回 start - 1 */
export function skipSpacesBack(s: string, i: number, start = 0): number {
    while (i >= start && isNonLineWhitespace(s.charCodeAt(i))) i--;
    return i;
}

type Mask = SourceSpan & { comment?: SourceSpan };

/** 沿父层向外找到仍包含 pos 的最内层，光标恰好在区间末尾时仍属于该层 */
function enclosing(context: SourceContext | undefined, pos: number) {
    while (context && context.end < pos) context = context.parent;
    return context;
}

/** 查找紧跟函数名的左括号，例如 @-x(1) 是调用，@gap-(@d) 是减法 */
export function findCallOpen(source: string, start = 0, end = source.length, nameEnd?: number) {
    const from = start + 1;
    if (from >= end || source[start] !== "@") return -1;
    const open = nameEnd ?? wordEnd(source, from, end, NAME);
    return open > from && open < end && source[open] === "(" ? open : -1;
}

/** 文字实参以双引号或 @名字 开头时读表达式，例如 @2x 是引用，@ 2x 是裸文字 */
export function startsStringExpr(source: string, start = 0, end = source.length) {
    return start < end && (source[start] === '"' || source[start] === "@" && start + 1 < end && /[\w./$|-]/.test(source[start + 1]));
}

// 参数名可含点号和中文，例如 @set(note.color=#fff) 和 @voice(1, 主唱="啦")
const ARG_KEY = /[^\s"@%(),:{}=!<>\\]+/y;

/** 一份源码共用同一套函数声明和语法糖，语法识别只依赖原文和注册表 */
export class GrammarParser {
    readonly functions: ReadonlyMap<string, BuiltinFunction>;
    private readonly atoms: readonly deSugarAtomFunction[];
    /** 在进入实参或乐谱块时登记，语法糖放弃匹配时连同掩码一起撤回 */
    private readonly records: (Mask | SourceContext & { parent?: SourceContext })[] = [];
    /** 缓存连续反斜杠的区间 [start, stop)，next 指向其后跳过行内空白的位置 */
    private slashRun?: { start: number; stop: number; next: number; limit: number };

    /** 本层可以读取的源码上限 */
    limit: number;
    inBrace = false;
    inArg = false;
    /** 当前谱层已识别的记号，语法糖可以据此判断前文 */
    nodes?: readonly GrammarItem[];

    constructor(readonly source: string, functions: readonly BuiltinFunction[] = []) {
        this.limit = source.length;
        const names = this.functions = new Map<string, BuiltinFunction>();
        // 主名与别名都进查找表，多个函数共用的语法糖只试一次
        const atoms = new Set<deSugarAtomFunction>();
        for (const fn of functions) {
            const name = fn.def?.name;
            if (name === undefined) continue;
            for (const alias of typeof name === "string" ? [name] : name) {
                if (!alias || wordEnd(alias, 0, alias.length, NAME) !== alias.length) throw new TypeError("Invalid function name: " + alias);
                const key = alias.toLowerCase();
                if (names.has(key)) throw new Error("Duplicate function name detected: " + alias);
                names.set(key, fn);
            }
            if (fn.deSugarAtom) atoms.add(fn.deSugarAtom);
        }
        this.atoms = [...atoms];
    }

    /** 读取整份乐谱。源码索引只保留原文位置，调用的实参子树由语法节点持有 */
    parse(): Grammar {
        this.records.length = 0;
        const nodes: GrammarItem[] = [];
        // readScore 生成语法树的同时，把实参、乐谱块和掩码记入 records，方便试读失败时一起撤回
        try {
            this.readScore(nodes, 0, this.source.length, false, false);
        } catch (e) {
            if (!isStackOverflow(e)) throw e;
            // 栈溢出时外层区间还没读完，丢弃不完整的语法树和对应的记录
            const span = { start: 0, end: this.source.length };
            this.records.length = 0;
            nodes.length = 0;
            nodes.push({ kind: "error", span, diagnostic: Diagnostic.error.ExpansionTooDeep(span) });
        }

        // 此时所有区间的终点都已确定，按读取顺序建立源码索引
        const chunks: string[] = [], commentSpans: SourceSpan[] = [];
        const callsByStart = new Map<number, CallInfo>();
        const contexts: SourceContext[] = [];
        let from = 0;
        for (const record of this.records) {
            if ("type" in record) {
                // 实参和乐谱块按起点递增，上一层若已结束，就沿 parent 向外找到包含当前起点的父层
                const prev = contexts.at(-1);
                if (prev && record.start <= prev.start) throw new RangeError("Out-of-order syntax sugar reads");
                record.parent = enclosing(prev, record.start);
                contexts.push(record);
                // 同一调用的实参共用 call，只收录一次。即使是 @f() 也会登记第 0 个位置
                if (record.type !== "brace" && record.index === 0) callsByStart.set(record.call.span.start, record.call);
            } else {
                // 从上次停下的 from 复制原文到 start，再用等长空格遮住 [start, end)，保留原文下标
                const { start, end, comment } = record;
                if (start < from) throw new RangeError("Overlapping source masks");
                chunks.push(this.source.slice(from, start), " ".repeat(end - start));
                if (comment) commentSpans.push(comment); // 高亮只取注释本身，排除续行符和换行
                from = end;
            }
        }
        const rawSource = this.source;
        const maskedSource = from ? chunks.join("") + rawSource.slice(from) : rawSource;
        // 诊断按原文行号定位，续行中被遮住的换行也要计入
        const lineStarts = [0];
        const newline = /\r\n?|\n/g;
        while (newline.test(rawSource)) lineStarts.push(newline.lastIndex);
        const source: ScoreSource = {
            rawSource, maskedSource, lineStarts, commentSpans, callsByStart,
            contextAt(pos) {
                // 二分查找第一个起点在光标右侧的区间，前一个就是光标处最后进入的层
                let lo = 0, hi = contexts.length;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (contexts[mid].start <= pos) lo = mid + 1;
                    else hi = mid;
                }
                // 光标可能已离开这一层，例如 @box(@n(1) 2) 中的 2 要从 @n 回到 @box
                return enclosing(contexts[lo - 1], pos);
            },
        };
        this.records.length = 0;
        return { source, nodes, functions: this.functions };
    }

    /** 判断当前谱层是否结束。裸 content 让出逗号和右括号，花括号内只让出右花括号 */
    isEnd(p: number) {
        const ch = this.source[p];
        return p >= this.limit || this.inBrace && ch === "}" || this.inArg && (ch === "," || ch === ")");
    }

    /**
     * 读取一层乐谱，返回留给外层的第一个字符位置
     * 例如 @box((1)2) 的第二个左括号交给语法糖，第一个右括号结束 box
     */
    private readScore(nodes: GrammarItem[], p: number, limit: number, inBrace: boolean, inArg: boolean) {
        // 递归时临时切换到当前层，让语法糖读到同层的前文和边界，退出时在 finally 中恢复外层
        const { source, nodes: outer, limit: outerLimit, inBrace: outerBrace, inArg: outerArg } = this;
        this.nodes = nodes;
        this.limit = limit;
        this.inBrace = inBrace;
        this.inArg = inArg;
        try {
            for (;;) {
                p = this.skipSpaces(p, limit, true);
                if (this.isEnd(p)) return p; // 分隔符留给外层的 readCall 或 readBrace
                const ch = source[p];
                let node: GrammarNode | null = null;
                if (ch === "@") {
                    node = this.readCall(p);
                    if (!node) {    // 不是调用则尝试识别为标签
                        const label = this.readToken(p + 1, "(){},\\");
                        if (label) node = { kind: "label", span: { start: p, end: p + 1 + label.length }, label };
                    }
                } else if (ch === "{") node = this.readBrace(p);
                if (!node) node = this.readAtom(p);
                if (!node) {
                    // 未匹配的字符只记下标，第二轮可据此识别换行或合并相邻文字
                    nodes.push(p++);
                    continue;
                }
                if (node.span.start !== p || node.span.end <= p || node.span.end > limit)
                    throw new RangeError("Invalid syntax sugar span");
                nodes.push(node);
                p = node.span.end;
            }
        } finally {
            this.nodes = outer;
            this.limit = outerLimit;
            this.inBrace = outerBrace;
            this.inArg = outerArg;
        }
    }

    /** 语法糖的用户输入错误留到当前层被使用时报告，插件自身的异常直接抛出 */
    private readAtom(p: number): GrammarNode | null {
        const from = this.records.length;
        try {
            for (const match of this.atoms) {
                const node = match(this, p);
                if (node) return node;
                // 下一个钩子从同一位置试读，不能留下上一个钩子读过的区间
                if (this.records.length > from) this.records.length = from;
            }
            return null;
        } catch (e) {
            if (!(e instanceof Diagnostic)) throw e;
            this.records.length = from;
            return { kind: "error", diagnostic: e, span: { start: p, end: p + 1 } };
        }
    }

    /** 读取乐谱块。缺少右花括号时，乐谱中允许恢复，表达式中的乐谱值则不完整 */
    readBrace(start: number, end = this.limit, asValue = false): GrammarBraceNode {
        end = Math.min(end, this.limit);
        const context = { start: start + 1, end, type: "brace" as const, parent: undefined, closed: false };
        this.records.push(context);
        const children: GrammarItem[] = [];
        // 进入块后暂停外层实参的分隔规则，例如 @box({1, 2}) 中的逗号属于乐谱
        context.end = this.readScore(children, start + 1, end, true, false);
        context.closed = context.end < end;
        const { closed } = context;
        // 光标查询用括号内的区间，语法节点的 span 还要包含括号本身
        const span = { start, end: closed ? context.end + 1 : context.end };
        const diagnostics = closed ? undefined : [asValue
            ? Diagnostic.error.ExprIncomplete({ start, end: start + 1 })
            : Diagnostic.warning.UnmatchedBrace(span)];
        return { kind: "brace", span, closed, children, diagnostics };
    }

    /**
     * 按声明逐个读取实参，嵌套调用独立读取自己的实参
     * 例如 @up(1,2) 读两段乐谱，@text({123) 读到的文字是 {123
     */
    readCall(start: number, end = this.limit, nameEnd?: number): GrammarCallNodeRaw | null {
        end = Math.min(end, this.limit);
        const { source } = this;
        const open = findCallOpen(source, start, end, nameEnd);
        if (open < 0) return null;

        const callName = source.slice(start + 1, open);
        const fn = this.functions.get(callName.toLowerCase());
        const span = { start, end };
        // infos 供编辑器定位实参，args 复用同一份 info 并持有求值所需的子树
        const infos: CallArgumentInfo[] = [];
        const call = {
            name: callName, dynamic: !fn, span, args: infos,
            nameSpan: { start, end: open },
            openParenSpan: { start: open, end: open + 1 },
            closeParenSpan: undefined as SourceSpan | undefined,
        };
        const args: GrammarArgument[] = [];
        let named = false, diagnostics: Diagnostic[] | undefined;
        let p = open + 1;
        for (;;) {
            const offset = p, index = args.length;
            p = this.skipWhitespace(p, end, true);
            // 只有参数开头的 name= 指定参数名，比较运算中的等号留给表达式
            let name: string | undefined, nameSpan: SourceSpan | undefined, equalsSpan: SourceSpan | undefined;
            ARG_KEY.lastIndex = p;
            if (ARG_KEY.test(source) && ARG_KEY.lastIndex < end) {
                const to = ARG_KEY.lastIndex;
                // 先探到等号，确认是命名参数后才登记这段空白里的注释和续行
                const eq = this.skipWhitespace(to, end);
                if (eq < end && source[eq] === "=" && (eq + 1 === end || source[eq + 1] !== "=")) {
                    name = source.slice(p, to).toLowerCase();
                    nameSpan = { start: p, end: to };
                    equalsSpan = { start: eq, end: eq + 1 };
                    this.skipWhitespace(to, eq, true);
                    p = this.skipWhitespace(eq + 1, end, true);
                }
            }

            // 按形参类型选择读法，raw 由函数指定，尚未确定目标的调用按表达式读取实参
            const def = fn?.def;
            const declaration = def && resolveArgDef(def, name, index);
            const type = def && resolveArgType(def, name, declaration);
            const syntax = (type === "raw" ? fn?.rawArgSyntax?.(name ?? index, this.functions) : type) ?? "any";
            // 先登记外层实参，读完嵌套内容再回填终点。空调用和尾逗号后也保留可填写的位置
            const slot = { start: offset, end: p, type: syntax, parent: undefined, call, index };
            this.records.push(slot);

            const from = p, ch = p < end ? source[p] : "";
            let content: GrammarItem[] | undefined, expr: Expr | undefined;
            let to = p;
            if (!ch || ch === "," || ch === ")" || this.inBrace && ch === "}") {
                // @f() 没有实参，@f(, 2) 的空位和 @f(x=) 的空值都要保留
                if (!name && ch !== ",") break;
            } else if (syntax === "content") {
                content = [];
                p = this.readScore(content, p, end, this.inBrace, true);
                // p 停在分隔符处，正文只取到最后一个非空白记号，改参时保留尾部换行
                let last = content.at(-1);
                while (typeof last === "number" && /\s/.test(source[last])) {
                    content.pop();
                    last = content.at(-1);
                }
                if (last !== undefined) to = typeof last === "number" ? last + 1 : last.span.end;
            } else if (syntax === "label" || syntax === "identifier" || syntax === "string" && !startsStringExpr(source, p, end)) {
                const text = this.readText(p, end, "argument");
                p = text.end;
                expr = syntax === "string" ? stringLiteral(text.text, text.span, false, text.offsets)
                    : { kind: "literal", value: text.text, syntaxKind: syntax === "label" ? "label" : "property", span: text.span };
            } else {
                ({ expr, stop: p } = readExpr(this, p, end));
                if (syntax === "length" && expr.kind === "literal" && typeof expr.value === "number")
                    expr = { ...expr, value: { px: expr.value, em: 0 } };
            }
            slot.end = p;

            // slot 包含两端空白，valueSpan 只圈出可替换的值，具名空值的插入点紧跟等号
            let valueSpan = expr?.span ?? { start: from, end: to };
            if (equalsSpan && valueSpan.start === valueSpan.end) valueSpan = { start: equalsSpan.end, end: equalsSpan.end };
            const info = {
                span: nameSpan ? { start: nameSpan.start, end: valueSpan.end } : valueSpan,
                valueSpan, name, nameSpan, equalsSpan,
                commaSpan: p < end && source[p] === "," ? { start: p, end: p + 1 } : undefined,
            };
            args.push({ declaration, info, expr, content });
            infos.push(info);
            if (name) named = true;
            else if (named && (info.commaSpan || p < end && source[p] === ")")) {
                (diagnostics ??= []).push(Diagnostic.error.PosAfterNamedArg(callName, info.span));
            }
            if (!info.commaSpan) break;
            p++;
        }
        if (p < end && source[p] === ")") {
            call.closeParenSpan = { start: p, end: p + 1 };
            p++;
        }
        span.end = p;
        if (!call.closeParenSpan) (diagnostics ??= []).unshift(Diagnostic.error.UnterminatedCall(callName, span));
        return { kind: "call", typed: false, span, info: call, target: fn, args, diagnostics };
    }

    /** 读取连续的裸记号。例如 $tr+++% 后面的注释留给外层 */
    readToken(start: number, delimiters = "", end = this.limit) {
        let p = start;
        for (; p < end; p++) {
            const ch = this.source[p];
            if (/[\s%]/.test(ch) || this.isEnd(p) || delimiters.includes(ch)) break;
            if (ch === "\\" && this.lineMask(p, end)) break;
        }
        return this.source.slice(start, p);
    }

    /** 判断是否到达逻辑行末，括号和逗号仍属行内文字 */
    isLineEnd(p: number) {
        return p >= this.limit || /[\r\n%]/.test(this.source[p]);
    }

    /** 跳过实参或表达式里的空白，包含普通换行 */
    skipWhitespace(p: number, end = this.limit, consume = false) {
        while ((p = this.skipSpaces(p, end, consume)) < end && (this.source[p] === "\r" || this.source[p] === "\n")) p++;
        return p;
    }

    /**
     * 跳过行内空白、注释和续行，普通换行留给行语法。默认用于前瞻，确定消费时再登记掩码
     * 例如 1 %x 后保留换行，1\ %x 会连到下一行
     */
    skipSpaces(p: number, end = this.limit, consume = false) {
        const s = this.source;
        end = Math.min(this.limit, end);
        while (p < end) {
            if (isNonLineWhitespace(s.charCodeAt(p))) { p++; continue; }
            let mask: Mask | undefined;
            if (s[p] === "%" || s[p] === "\\") mask = this.lineMask(p, end);
            // CRLF 只遮住 CR，留一个 LF 给行语法糖
            else if (s[p] === "\r" && p + 1 < this.limit && s[p + 1] === "\n") mask = { start: p, end: p + 1 };
            if (!mask) break;
            if (consume) this.records.push(mask);
            p = mask.end;
        } return p;
    }

    /**
     * 读取 % 注释或行尾反斜杠的掩码。只有纯注释行和续行连同换行一起跳过
     * 例如 `1\ %x\n2` 中，掩码从反斜杠延伸到换行符，注释区间只包含 `%x`
     */
    private lineMask(start: number, end: number): Mask | undefined {
        const { source, limit } = this;
        let p = start, join = true;
        if (source[start] === "%") {
            // 纯注释行整行跳过，行尾注释要留下换行来结束前面的正文
            const prev = skipSpacesBack(source, start - 1);
            join = prev < 0 || /[\r\n]/.test(source[prev]);
        } else {
            // 整串只检查一次行尾。每对保留第二根交给语法糖，落单的最后一根连接下一行
            let run = this.slashRun;
            if (!run || start < run.start || start >= run.stop || limit !== run.limit) {
                let from = start, stop = start + 1;
                while (from > 0 && source[from - 1] === "\\") from--;
                while (stop < limit && source[stop] === "\\") stop++;
                run = this.slashRun = { start: from, stop, next: skipSpaces(source, stop, limit), limit };
            }
            if ((start - run.start) % 2 || run.next < limit && !/[%\r\n]/.test(source[run.next])) return;
            if (start + 1 < run.stop) return { start, end: start + 1 };
            p = Math.min(run.next, end);
        }
        let comment: SourceSpan | undefined;
        if (p < end && source[p] === "%") {
            const at = p;
            while (p < end && source[p] !== "\r" && source[p] !== "\n") p++;
            comment = { start: at, end: p };
        }
        if (join && p < end) p += source[p] === "\r" && p + 1 < end && source[p + 1] === "\n" ? 2 : 1;
        return { start, end: p, comment };
    }

    /**
     * 读取裸文字，省略 `mode` 时读到指定的 `end`，例如 `N(主唱):` 中的声部名
     * - `argument` 读到实参末尾，例如 `@text(标题, size=2em)` 的第一个实参读出 `标题`
     * - `line` 读到逻辑行末，用于裸谱头和歌词，例如 `H.title: A, B` 读出 `A, B`
     */
    readText(start: number, end: number, mode?: "argument" | "line") {
        const { source } = this;
        // text 保存已拼好的文字，[part, p) 是当前尚未拼入的连续原文
        let p = start, part = start, text = "";
        let offsets: number[] | undefined;
        for (; p < end; p++) {
            const ch = source[p];
            if (mode === "line" && (ch === "\r" || ch === "\n")) break;
            if (mode === "argument" && (ch === "," || ch === ")" || this.inBrace && ch === "}")) break;
            if (ch === "%" || ch === "\\") {
                const to = skipSpacesBack(source, p - 1, part) + 1;
                // 行尾注释留给外层，续行途中遇到的纯注释行则跳过，继续拼接下一行
                if (mode === "line" && ch === "%" && (part === start || to > part)) break;
                const mask = this.lineMask(p, end);
                if (mask) {
                    this.records.push(mask);
                    // 跨过掩码后才需要 offsets，offsets[i] 记录 text[i] 在原文中的位置
                    offsets ??= [];
                    for (let i = part; i < to; i++) offsets.push(i);
                    text += source.slice(part, to);
                    part = mask.end;
                    p = part - 1;
                }
            }
        }
        text = (text + source.slice(part, p)).trimEnd();
        if (offsets) {
            for (let i = part; offsets.length < text.length; i++) offsets.push(i);
            offsets.length = text.length;
        }
        // 返回的 end 包含已跳过的空白和掩码，span.end 只到最后一个保留的字符之后
        const to = offsets?.length ? offsets[offsets.length - 1] + 1 : start + text.length;
        return { end: p, span: { start, end: to }, text, offsets };
    }
}

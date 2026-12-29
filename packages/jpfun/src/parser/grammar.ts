import { Diagnostic, isStackOverflow } from "../diagnostic.js";
import { type BuiltinFunction, resolveArgDef, resolveArgType } from "../functions/ASTtypes.js";
import type {
    CallArgumentInfo, CallInfo, Grammar, GrammarArgument, GrammarBraceNode, GrammarCallNodeRaw, GrammarItem,
    GrammarNode, ScoreSource, SourceContext,
} from "./grammarType.js";
import { readExpr, stringLiteral, wordEnd, type Expr } from "./evalExpr.js";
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

/** 回到仍包含光标的层，例如 @box(@n(1) 2) 中的 2 已经离开了 @n */
function enclosing(context: SourceContext | undefined, pos: number) {
    while (context && context.end < pos) context = context.parent;
    return context;
}

/** 区间是否恰好是一个完整的乐谱块，例如 {1 2} 是，{1} {2} 不是 */
export function isScoreBlock(source: ScoreSource, start: number, end: number) {
    if (source.rawSource[start] !== "{") return false;
    const block = source.contextAt(start + 1);
    return block?.type === "brace" && block.closed && block.start === start + 1 && block.end === end - 1;
}

// 参数名可含点号和中文，例如 @set(note.color=#fff) 和 @voice(1, 主唱="啦")
const ARG_KEY = /[^\s"@%(),:{}=!<>\\]+/y;

/** 一份源码共用同一套函数声明和语法糖，语法识别只依赖原文和注册表 */
export class GrammarParser {
    readonly functions: ReadonlyMap<string, BuiltinFunction>;
    private readonly atoms: readonly deSugarAtomFunction[];
    /** 在进入实参或乐谱块时登记，语法糖放弃匹配时连同掩码一起撤回 */
    private readonly records: (Mask | SourceContext & { parent?: SourceContext })[] = [];
    private slashRun?: { start: number; stop: number; next: number; limit: number };

    /** 本层可以读取的源码上限 */
    limit: number;
    inBrace = false;
    inArg = false;
    /** 当前谱层已识别的记号，语法糖可以据此判断前文 */
    nodes?: readonly GrammarItem[];

    constructor(readonly source: string, functions: readonly BuiltinFunction[] = []) {
        this.limit = source.length;
        const names = new Map<string, BuiltinFunction>();
        // 主名与别名都进查找表，多个函数共用的语法糖只试一次
        const atoms = new Set<deSugarAtomFunction>();
        for (const fn of functions) {
            const name = fn.def?.name;
            if (!name) continue;
            for (const alias of typeof name === "string" ? [name] : name) {
                const key = alias.toLowerCase();
                if (names.has(key)) throw new Error("Duplicate function name detected: " + alias);
                names.set(key, fn);
            }
            if (fn.deSugarAtom) atoms.add(fn.deSugarAtom);
        }
        this.functions = names;
        this.atoms = [...atoms];
    }

    /** 读取整份乐谱。源码索引只保留原文位置，调用的实参子树由语法节点持有 */
    parse(): Grammar {
        this.records.length = 0;
        const nodes: GrammarItem[] = [];
        try {
            this.readScore(nodes, 0, this.source.length, false, false);
        } catch (e) {
            if (!isStackOverflow(e)) throw e;
            const span = { start: 0, end: this.source.length };
            this.records.length = 0;
            nodes.length = 0;
            nodes.push({ kind: "error", span, diagnostic: Diagnostic.error.ExpansionTooDeep(span) });
        }
        const chunks: string[] = [], commentSpans: SourceSpan[] = [];
        const callsByStart = new Map<number, CallInfo>();
        const contexts: SourceContext[] = [];
        let from = 0;
        for (const record of this.records) {
            if ("type" in record) {
                const prev = contexts.at(-1);
                if (prev && record.start <= prev.start) throw new RangeError("Out-of-order syntax sugar reads");
                record.parent = enclosing(prev, record.start);
                contexts.push(record);
                if (record.type !== "brace" && record.index === 0) callsByStart.set(record.call.span.start, record.call);
            } else {
                const { start, end, comment } = record;
                if (start < from) throw new RangeError("Overlapping source masks");
                chunks.push(this.source.slice(from, start), " ".repeat(end - start));
                if (comment) commentSpans.push(comment);
                from = end;
            }
        }
        const rawSource = this.source;
        const maskedSource = from ? chunks.join("") + rawSource.slice(from) : rawSource;
        const lineStarts = [0];
        const newline = /\r\n?|\n/g;
        while (newline.test(rawSource)) lineStarts.push(newline.lastIndex);
        const source: ScoreSource = {
            rawSource, maskedSource, lineStarts, commentSpans, callsByStart,
            // 二分查找光标前最后进入的一层，再跳过已结束的内层
            contextAt(pos) {
                let lo = 0, hi = contexts.length;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (contexts[mid].start <= pos) lo = mid + 1;
                    else hi = mid;
                }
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
        const { source, nodes: outer, limit: outerLimit, inBrace: outerBrace, inArg: outerArg } = this;
        this.nodes = nodes;
        this.limit = limit;
        this.inBrace = inBrace;
        this.inArg = inArg;
        try {
            for (;;) {
                p = this.skipSpaces(p, limit, true);
                if (this.isEnd(p)) return p;
                const ch = source[p];
                let node: GrammarNode | null = null;
                if (ch === "@") {
                    node = this.readCall(p);
                    if (!node) {
                        const label = this.readToken(p + 1, "(){},\\");
                        if (label) node = { kind: "label", span: { start: p, end: p + 1 + label.length }, label };
                    }
                } else if (ch === "{") node = this.readBrace(p);
                if (!node) node = this.readAtom(p);
                if (!node) {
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
        context.end = this.readScore(children, start + 1, end, true, false);
        context.closed = context.end < end;
        const { closed } = context;
        const span = { start, end: closed ? context.end + 1 : context.end };
        const diagnostics = closed ? undefined : [asValue
            ? Diagnostic.error.ExprIncomplete({ start, end: start + 1 })
            : Diagnostic.warning.UnmatchedBrace(span)];
        return { kind: "brace", span, closed, children, diagnostics };
    }

    /** 查找紧跟函数名的左括号。符号别名单独读取，例如 @-(1) 是调用，@gap-(@d) 是减法 */
    private findCallOpen(start: number, end: number) {
        const { source } = this;
        const from = start + 1;
        if (from >= end || source[start] !== "@") return -1;
        let open = wordEnd(source, from, end);
        if (open === from) {
            while (open < end && "/$|-".includes(source[open])) open++;
        }
        return open > from && open < end && source[open] === "(" ? open : -1;
    }

    /**
     * 按声明逐个读取实参，嵌套调用独立读取自己的实参
     * 例如 @up(1,2) 读两段乐谱，@text({1,2}) 读一段文字
     */
    readCall(start: number, end = this.limit): GrammarCallNodeRaw | null {
        end = Math.min(end, this.limit);
        const { source } = this;
        const open = this.findCallOpen(start, end);
        if (open < 0) return null;

        const callName = source.slice(start + 1, open);
        const fn = this.functions.get(callName.toLowerCase());
        const span = { start, end };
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
                const eq = this.skipWhitespace(to, end);
                if (eq < end && source[eq] === "=" && (eq + 1 === end || source[eq + 1] !== "=")) {
                    name = source.slice(p, to).toLowerCase();
                    nameSpan = { start: p, end: to };
                    equalsSpan = { start: eq, end: eq + 1 };
                    this.skipWhitespace(to, eq, true);
                    p = this.skipWhitespace(eq + 1, end, true);
                }
            }

            // 实参上下文包含两端空白。空调用和尾逗号后也保留可填写的位置
            const def = fn?.def;
            const declaration = def && resolveArgDef(def, name, index);
            const type = def && resolveArgType(def, name, declaration);
            const syntax = (type === "raw" ? fn?.rawArgSyntax?.(name ?? index, this.functions) : type) ?? "any";
            const slot = { start: offset, end: p, type: syntax, parent: undefined, call, index };
            this.records.push(slot);

            const from = p, ch = p < end ? source[p] : "";
            let content: GrammarItem[] | undefined, expr: Expr | undefined;
            let to = p;
            // 字符串以引号、变量或调用开头时读表达式，例如 @1 是裸文字，@1(C4) 是调用
            const stringExpr = syntax === "string" && (ch === '"' || ch === "@" && p + 1 < end
                && (/[A-Za-z_]/.test(source[p + 1]) || this.findCallOpen(p, end) >= 0));
            if (!ch || ch === "," || ch === ")" || this.inBrace && ch === "}") {
                if (!name && ch !== ",") break;
            } else if (syntax === "content") {
                content = [];
                p = this.readScore(content, p, end, this.inBrace, true);
                let last = content.at(-1);
                while (typeof last === "number" && /\s/.test(source[last])) {
                    content.pop();
                    last = content.at(-1);
                }
                if (last !== undefined) to = typeof last === "number" ? last + 1 : last.span.end;
            } else if (syntax === "label" || syntax === "identifier" || syntax === "string" && !stringExpr) {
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

    /** 判断是否到达逻辑行末，例如 L: "la" 之后可以是注释或当前层结束符 */
    isLineEnd(p: number) {
        return this.isEnd(p) || /[\r\n%]/.test(this.source[p]);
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

    /** 读取一行裸文字，逐行去掉尾随空白再拼接续行，例如 H.title: 和 L: 的正文 */
    readLine(start: number, groupBraces = false) {
        return this.readText(start, this.limit, groupBraces ? "lyric" : "line");
    }

    /**
     * 读取裸文字。文字实参的成对括号保留内部逗号，例如 rgb(10,20,30) 和 {1,2}
     * 谱头和歌词在逻辑行末结束，歌词分组内的右花括号留给歌词
     */
    readText(start: number, end: number, mode: "argument" | "line" | "lyric" | "name" = "name") {
        const { source } = this;
        const line = mode === "line" || mode === "lyric";
        const groupBraces = mode === "lyric" || mode === "argument";
        const argument = mode === "argument" || line && this.inArg;
        let p = start, part = start, text = "";
        let offsets: number[] | undefined;
        const closers: string[] = [];
        for (; p < end; p++) {
            const ch = source[p];
            if (line && (ch === "\r" || ch === "\n")) break;
            if (ch === "%" || ch === "\\") {
                const to = skipSpacesBack(source, p - 1, part) + 1;
                if (line && ch === "%" && (part === start || to > part)) break;
                const mask = this.lineMask(p, end);
                if (mask) {
                    this.records.push(mask);
                    // 只为跨过注释、续行的文字记录原文坐标，保留普通换行
                    offsets ??= [];
                    for (let i = part; i < to; i++) offsets.push(i);
                    text += source.slice(part, to);
                    part = mask.end;
                    p = part - 1;
                } else if (groupBraces && p + 1 < end && /[{}]/.test(source[p + 1])) {
                    // 每对反斜杠先解码成一根，歌词再用落单的一根转义分组括号
                    const slashes = p - this.slashRun!.start + 1;
                    if (Math.ceil(slashes / 2) % 2) p++;
                } continue;
            }
            if (ch === "{" && groupBraces) closers.push("}");
            else if (argument && ch === "(") closers.push(")");
            else if (ch === closers.at(-1)) closers.pop();
            else if (mode !== "name" && this.inBrace && ch === "}" || argument && !closers.length && (ch === ")" || ch === ",")) break;
        }
        text = (text + source.slice(part, p)).trimEnd();
        if (offsets) {
            for (let i = part; offsets.length < text.length; i++) offsets.push(i);
            offsets.length = text.length;
        }
        const to = offsets?.length ? offsets[offsets.length - 1] + 1 : start + text.length;
        return { end: p, span: { start, end: to }, text, offsets };
    }
}

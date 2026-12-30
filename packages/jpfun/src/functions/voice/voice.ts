import { ASTBraceNode, type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, ASTTextNode, type FunctionArgs, type SourceSpan, type LengthValue } from "../ASTtypes.js";
import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { isLayoutAttachment, type LayoutAttachment, type LayoutHost, type LayoutPrepareContext } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringGroup } from "../../lowering/types.js";
import type { GrammarParser } from "../../parser/grammar.js";
import type { GrammarArgument, GrammarCallNodeRaw, GrammarItem, GrammarSugarNode } from "../../parser/grammarType.js";
import { evalArg, type Expr, stringLiteral } from "../../parser/evalExpr.js";
import { findClosingQuote, isQuotedString, quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import type { ParserContext } from "../../parser/parserContext.js";
import { paintRichLine, prepareRichLine, type PreparedRichLine } from "../../render/text.js";
import type { Painter, TextStyle } from "../../render/types.js";
import { MERGE_KEY_VOICE, sizeOf, TemporalNodeBase } from "../temporal.js";
import { lyricLabels, type LyricSlot, parseLyric, serializeLyric, VoiceLyricsAttachment } from "./lyrics.js";
import { VoicesNode } from "./voices.js";

/** 无大括号时标签右侧的空隙，相对声部字号 */
const NAME_GAP_RATIO = 0.6;

export function voiceNameStyle(size: number, fontFamily: string): TextStyle {
    return {
        fontFamily,
        fontSize: size * 0.85,
        fill: "#000",
        textAlign: "right",
    };
}

/**
 * 歌词参数里每个 UTF-16 字符对应的源码位置（末位多一个终点），供词元逐字回指源码
 * 表达式求值得到的歌词（如 @h、"1"+"3"）与原文不对应，无法逐字映射，改为返回整个参数区间
 */
function lyricSourceMap(source: string, lyric: string, expr: Expr & { kind: "literal" }) {
    const { start, end } = expr.span;
    const quoted = !expr.offsets && isQuotedString(source, start, end);
    const base = expr.offsets ? 0 : start + Number(quoted);
    const raw = expr.offsets ? expr.offsets.map(i => source[i]).join("") : source.slice(base, end - Number(quoted));
    const offsets: number[] = [];
    let c = 0;
    if (lyric !== raw) {
        raw.replace(/\\(u[0-9a-fA-F]{4}|["\\])/g, (m, _, i: number) => {
            while (c <= i) offsets.push(base + c++);
            c = i + m.length;
            return "";
        });
    }
    while (c <= raw.length) offsets.push(base + c++);
    return offsets;
}

interface VoiceLyricsGroup extends LoweringGroup {
    readonly nameHost: VoiceNameTemporal;
    readonly nodes: TemporalNodeBase[];
    readonly frames: LayoutAttachment[];
}

export class VoiceNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["voice", "v"],
        description: "声部",
        details: `\
~~~jpfun
@voice({1 2 3}, 钢琴, 男=ha ha ha, 女=la la la)
~~~
- **额外参数**：每项为一行歌词；命名参数同时给出歌词行名，位置参数表示无行名。省略声部名但仍需歌词时，保留空位，如 \`@voice({1 2 3}, , ha ha ha)\`。

歌词可用引号包裹；调用 \`@voice\` 时歌词是普通文字参数，可以写表达式，若含逗号或以 \`@英文词\` 开头（会被当作变量）须加引号，如 \`"@Hold me"\`。英文用空格或连字符 \`-\` 分词，用 \`@\` 留空；\`{你好}\` 合为一个音符槽，末尾加 \`@\`（如 \`{a@@}\`）可左对齐并覆盖多个音符槽。名称与歌词均支持 \`*斜体*\`、\`**粗体**\`、\`_下划线_\`、\`^上标^\`（可跨多个音符，如 \`*春眠不觉晓*\`）。

**简写**：\`N\` 声明音符行，\`L\` 声明歌词行，括号内的名称可省略：
~~~jpfun
N(钢琴): 1 2 3
L(男): ha ha ha
L: la la la
~~~
换行结束当前行，行末加 \`\\\` 可续行；\`L:\` 中可直接使用逗号。`,
        extraArgs: "string" as const,
        args: [
            {
                type: "content" as const,
                description: "声部的音符内容",
                default: null,
            },
            {
                name: "name",
                description: "显示在左侧的声部名称，空值隐藏名称",
                type: "string" as const,
                default: "",
            },
            {
                name: "lyricGap",
                namedOnly: true,
                type: "length" as const,
                default: { px: 0, em: 0.4 },
                description: "旋律下沿到首行歌词的额外间距，首行基线另加歌词字体的基线高度；可为负值",
            },
            {
                name: "lyricRowGap",
                namedOnly: true,
                type: "length" as const,
                default: { px: 0, em: 0.25 },
                description: "相邻歌词行的额外间距，行推进量为歌词字号加该值；可为负值",
            },
            // 之后的位置参数和未声明的命名参数都当作歌词参数
        ],
    };

    /** 命名歌词与位置歌词使用相同的文字写法 */
    static rawArgSyntax() { return "string" as const; }

    /** 读取声部、歌词或分组的前缀，编辑器只需用掩码源码定位正文起点 */
    static readHeader(source: string, start: number, end: number, parser?: GrammarParser) {
        const marker = source[start], open = source[start + 1];
        if (marker === "V") {
            if (open !== "{" && open !== "[") return null;
        } else {
            if (marker !== "N" && marker !== "L") return null;
            if (open === ":" && start + 1 < end) return { end: start + 2 };
            if (open !== "(") return null;
        }
        const close = open === "(" ? ")" : open === "{" ? "}" : "]";
        let depth = 1, first = true, quotedEnd = -1;
        for (let p = start + 2; p < end; p++) {
            const ch = source[p];
            if (marker === "V" && (ch === "\n" || ch === "\r")) return null;
            if (parser && (ch === "%" || ch === "\\" || ch === "\r")) {
                const next = parser.skipSpaces(p, end);
                if (next > p) {
                    p = next - 1;
                    continue;
                }
            }
            if (first) {
                if (/\s/.test(ch)) continue;
                first = false;
                if (ch === '"') {
                    quotedEnd = findClosingQuote(source, p, end);
                    if (quotedEnd < 0) return null;
                    p = quotedEnd;
                    continue;
                }
            }
            if (ch === open) depth++;
            else if (ch === close && --depth === 0) {
                if (p + 1 >= end || source[p + 1] !== ":") return null;
                if (!parser) return { end: p + 2 };
                // 前缀完整后才消费名称中的注释和续行
                const from = parser.skipWhitespace(start + 2, p, true);
                if (quotedEnd >= 0 && parser.skipWhitespace(quotedEnd + 1, p) === p) {
                    const span = { start: from, end: quotedEnd + 1 };
                    parser.skipWhitespace(span.end, p, true);
                    return { end: p + 2, name: stringLiteral(source.slice(from, span.end), span, true) };
                }
                const text = parser.readText(from, p);
                return { end: p + 2, name: stringLiteral(text.text, text.span, false, text.offsets) };
            }
        }
        return null;
    }

    static override deSugarAtom(parser: GrammarParser, start: number): GrammarSugarNode | null {
        const { source, limit: end } = parser;
        if (source[start] !== "N" && source[start] !== "L") return null;
        const header = VoiceNode.readHeader(source, start, end, parser);
        if (!header) return null;
        const { end: pos } = header;
        const name = header.name?.value ?? "", diagnostics = header.name?.diagnostics;
        if (source[start] === "N") {
            // 等到第二轮寻找该层级的终止符 \n 来确定内容范围
            return {
                kind: "sugar",
                data: { name },
                diagnostics,
                span: { start, end: pos },
                relation: VoiceNode.deSugarLine,
            };
        }
        const from = parser.skipSpaces(pos, end, true);
        if (from >= end) return null;
        // 仅当整条逻辑行是一个引号字符串时剥去引号
        const close = source[from] === '"' ? findClosingQuote(source, from, end) : -1;
        const quoted = close >= 0 && parser.isLineEnd(parser.skipSpaces(close + 1, end));
        const line = quoted ? undefined : parser.readText(from, end, "line");
        const span = line?.span ?? { start: from, end: close + 1 };
        const lyric = stringLiteral(line?.text ?? source.slice(from, span.end), span, quoted, line?.offsets);
        return {
            kind: "sugar",
            data: { lyric, name },
            diagnostics: diagnostics?.concat(lyric.diagnostics ?? []) ?? lyric.diagnostics,
            span: { start, end: line?.end ?? span.end },
            syntaxKind: [
                { kind: "operator", span: { start, end: pos } },
                { kind: "string", span },
            ],
            relation: VoiceNode.deSugarLine,
        };
    }

    /** `N:` / `L:` 的关系去糖；V 声明分组时直接调用并传入 members 收集成员 */
    static deSugarLine(ctx: ParserContext, nodes: readonly GrammarItem[], at: number, members?: VoiceNode[]) {
        const n = nodes[at++] as GrammarSugarNode;
        const { name, lyric } = n.data as { name: string; lyric?: ReturnType<typeof stringLiteral> };
        // 非严格模式跳过夹在声明之间的文本。L 可以跨行找声部，N 遇到换行就另起一组
        let previousIndex = ctx.nodes.length - 1;
        while (ctx.nodes[previousIndex] instanceof ASTTextNode) {
            const span = ctx.nodes[previousIndex].sourceSpan;
            if (ctx.variables.strict) {
                if (!lyric) break;
                throw new ErrorDiagnostic(
                    "E_LYRICS_WITHOUT_VOICE_NOTES",
                    `strict 模式下，语法糖 'L:' 或 'L(name)' 必须跟在 @voice 的音符之后，但在其前面发现了未知文本`,
                    span,
                );
            }
            if (!lyric && ctx.source.slice(span.start, span.end).includes("\n")) break;
            previousIndex--;
        }
        const previous = ctx.nodes[previousIndex];
        if (lyric) {
            const voice = previous instanceof VoicesNode ? previous.voices.at(-1) : previous;
            if (!(voice instanceof VoiceNode)) {
                throw new ErrorDiagnostic(
                    "E_LYRICS_WITHOUT_VOICE_NOTES",
                    `语法糖 'L:' 或 'L(name):' 必须跟在 @voice（或 N:）之后，但没有找到符合要求的 voice；请检查语法或直接使用 @voice 函数`,
                    n.span,
                );
            }
            voice.addLyric(name, lyric.value, lyric, ctx);
            ctx.nodes.length = previousIndex + 1;
            // 消费后面可能的换行符 只消费一个
            if (at < nodes.length && typeof nodes[at] === "number" && ctx.source[nodes[at] as number] === "\n") at++;
            return at;
        }
        // 当前层的换行或 N/L/V 声明结束音符内容，不能把下一组吞进声部
        let breakAt = at;
        let endWithBr = 0;
        for (; breakAt < nodes.length; breakAt++) {
            const n = nodes[breakAt];
            if (typeof n === "number") {
                if (ctx.source[n] === "\n") {
                    // 换行符应该被 N: 消费
                    endWithBr = 1;
                    break;
                }
            } else if (n.kind === "sugar"
                && (n.relation === VoiceNode.deSugarLine || n.relation === VoicesNode.deSugarGroup)) break;
        }
        // 解析后面的内容 得到 VoiceNode
        const children = ctx.makeChildren(nodes.slice(at, breakAt));
        breakAt += endWithBr;
        if (!children.length) throw Diagnostic.error.EmptyContent("voice", 0, n.span);
        const span: SourceSpan = { start: n.span.start, end: children.at(-1)!.sourceSpan.end };
        const content = children.length === 1 && children[0] instanceof ASTBraceNode ? children[0] : new ASTBraceNode(span, children);
        const argMap = new Map<string | number, ASTBraceNode | string>([[0, content], ["name", name]]);
        const newVoice = new VoiceNode(span, argMap, ctx, null);

        // V 声明直接收集成员，最后统一组装，避免创建临时 voices
        if (members) {
            ctx.pushNode(newVoice);
            members.push(newVoice);
            return breakAt;
        }

        // 连续的声部合并，显式 @voices 自成一组
        if (previous instanceof VoiceNode || previous instanceof VoicesNode && previous.createdBySugar) {
            const voices = previous instanceof VoicesNode ? previous
                : new VoicesNode(previous.sourceSpan, new Map([[0, previous]]), ctx);
            voices.createdBySugar = true;
            voices.addVoice(newVoice);
            ctx.nodes[previousIndex] = voices;
            const textBetween = ctx.nodes[previousIndex + 1];
            if (textBetween) {
                ctx.nodes.length = previousIndex + 1;
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_VOICES_TEXT_BETWEEN",
                    `两个 @voice 之间有未知文本。当前处于非 strict 模式，会忽略该内容、合并为一个 @voices`,
                    textBetween.sourceSpan,
                ));
            }
        } else ctx.pushNode(newVoice);
        return breakAt;
    }

    content: ASTBraceNode;   // 声部内容
    name: string;   // 声部名称
    size: number;   // 声部的字体大小
    readonly font: string;
    readonly lyricGap: number;  // 旋律下沿到首行歌词的额外间距
    readonly lyricRowGap: number;   // 相邻歌词行的额外间距
    lyrics: {
        name: string;
        tokens: LyricSlot[];   // 分词后的歌词内容
    }[];
    /** 与 lyrics 逐行对应的词元源码区间，随歌词一并解析得出；没有源码的行为 undefined */
    private readonly lyricSpans: (readonly (SourceSpan | undefined)[] | undefined)[] = [];
    override get children() { return [this.content]; }

    lyricTokenSpan(row: number, index: number): SourceSpan | undefined {
        return this.lyricSpans[row]?.[index];
    }

    /**
     * voice 的音符内容仍按普通 sequence 进入全局时间列
     * 此处按需建立歌词作用域，并在内容前创建声部名对象
     */
    override loweringEnter(ctx: LoweringContext) {
        // 无名声部也要产出一个（不可见的）名称事件，才能保证同一个 voices 块内
        // 每个成员的列结构完全一致，从而把所有声部名归并到同一列
        const parent = this.parent;
        // 多声部时同时在名称右侧预留大括号的横向空间
        const nameHost = new VoiceNameTemporal(this, parent instanceof VoicesNode && parent.voices.length > 1 ? parent : 0);
        if (this.lyrics.length > 0) {
            const group: VoiceLyricsGroup = {
                nameHost,
                nodes: [],
                frames: [],
                // 歌词只配给本声部所在轨：@stack 分支与嵌套 @voices 不抢占歌词槽
                onTemporal(node) {
                    if (node !== nameHost && node.visual && node.track === nameHost.track) group.nodes.push(node);
                },
                onAttachment(attachment) {
                    if (isLayoutAttachment(attachment) && attachment.layer === "background") group.frames.push(attachment);
                },
            };
            ctx.beginLoweringGroup(this, group);
        }
        return [nameHost];
    }

    override loweringExit(ctx: LoweringContext) {
        if (this.lyrics.length > 0) {
            const { nameHost, nodes, frames } = ctx.endLoweringGroup<VoiceLyricsGroup>(this);
            if (nodes.length) {
                const own = frames.filter(frame => frame.endPoints?.some(node => node.track === nameHost.track));
                ctx.addAttachment(new VoiceLyricsAttachment(nameHost, nodes, own));
            }
        }
        return [];
    }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null, call?: GrammarCallNodeRaw) {
        super(span, parent);
        this.size = ctx.variables.fontsize;
        let lyricGap: LengthValue, lyricRowGap: LengthValue;
        [this.content, this.name, lyricGap, lyricRowGap] = this.getArgValue(args, ctx) as [ASTBraceNode, string, LengthValue, LengthValue];
        this.content.parent = this;
        this.font = ctx.variables.font;
        this.lyricGap = ctx.length2px(lyricGap);
        this.lyricRowGap = ctx.length2px(lyricRowGap);
        this.lyrics = [];
        for (const [key, value] of args) {
            if (key === 0 || key === 1 || key === "name" || key === "lyricgap" || key === "lyricrowgap") continue;
            if (typeof value === "string") {
                this.addLyric(key, value, call?.args[key as number]?.expr, ctx);
                continue;
            }
            const { info: arg, expr } = value as GrammarArgument;
            // 参数表的键已转小写，歌词行名要从源码取回原始大小写
            const name = arg.nameSpan ? ctx.source.slice(arg.nameSpan.start, arg.nameSpan.end) : key;
            if (!expr) {
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_VOICE_INVALID_LYRIC",
                    typeof name === "string" ? '@voice 的歌词 "{name}" 解析失败，将被忽略' : "@voice 的歌词解析失败，将被忽略",
                    arg.valueSpan,
                    { name },
                ));
                continue;
            }
            const lyric = evalArg(ctx, expr, "string", false);
            if (typeof lyric === "string") this.addLyric(name, lyric, expr, ctx);
        }
    }

    addLyric(name: string | number, lyric: string, expr?: Expr, ctx?: ParserContext) {
        if (typeof name === "number") name = "";
        const span = expr?.span;
        const literal = expr?.kind === "literal" ? expr : undefined;
        const sourceMap = ctx && literal ? lyricSourceMap(ctx.source, lyric, literal) : undefined;
        const spans: (SourceSpan | undefined)[] = [];
        const tokens = parseLyric(lyric, sourceMap, spans);
        // 先还原字符串转义，再把跨行拼接的歌词映射到各自的原文片段
        const positions = literal?.offsets;
        if (positions) for (const token of spans) {
            if (!token) continue;
            token.start = positions[token.start];
            token.end = positions[token.end - 1] + 1;
        }
        if (tokens.length === 0 && ctx && span) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_EMPTY_LYRIC",
                name ? '@voice 的歌词 "{name}" 是空的' : "@voice 的歌词是空的",
                span,
                { name },
            ));
        }
        // 无法逐字映射时，每个词元（含占位槽）都指向整个参数
        if (span) this.lyricSpans[this.lyrics.length] = sourceMap ? spans : tokens.map(() => ({ ...span }));
        this.lyrics.push({ name, tokens });
        if (span) {
            // 歌词是成节点之后才补上来的，祖先的 span 得一起长，否则按源码位置查节点会漏掉歌词那几行
            for (let node: ASTNodeBase | null = this; node; node = node.parent) {
                node.growSpan(span);
            }
        }
    }

    override toString(source: string) {
        const parameters = [`${this.content.toString(source)},${quoteSourceString(this.name)}`];
        for (const lyric of this.lyrics) {
            const text = serializeLyric(lyric.tokens);
            parameters.push(lyric.name ? `${lyric.name}=${text}` : text);
        }
        if (this.lyrics.length > 0) parameters.push(`lyricGap=${this.lyricGap}px`, `lyricRowGap=${this.lyricRowGap}px`);
        return `@voice(\n\t${parameters.join(",\n\t")}\n)`;
    }
}

export class VoiceNameTemporal extends TemporalNodeBase {
    override mergeKey = MERGE_KEY_VOICE;

    /** 名称右侧为大括号预留的空间，由声部组随字号计算或直接指定宽度，0 表示不需要 */
    constructor(override ast: VoiceNode, private readonly brace: VoicesNode | number) { super(); }

    // 隐藏名称列时仍保留占位事件，维持空声部的默认槽位高度
    override get visual() {
        const { ast, brace } = this;
        return !!ast.name || typeof brace !== "number" || brace > 0 || ast.lyrics.some(lyric => lyric.name);
    }

    override prepareLayout(host: LayoutHost<PreparedRichLine | null>, context: LayoutPrepareContext) {
        const { box } = host;
        const size = sizeOf(this);
        const name = host.data = this.ast.name
            ? prepareRichLine(this.ast.name, voiceNameStyle(size, this.ast.font), context.textMeasurer)
            : null;
        // 声部名和歌词行名称共用这一列，列宽取其中最宽的一个
        let labelWidth = name?.w ?? 0;
        if (this.ast.lyrics.length) {
            for (const label of lyricLabels(this, context).names) {
                if (label) labelWidth = Math.max(labelWidth, label.w);
            }
        }

        // 没有大括号时也要在标签右侧留出与内容分离的空隙
        const braceSpace = typeof this.brace === "number" ? this.brace : this.brace.braceSpaceAt(this.track.scale);
        const rightSpace = braceSpace > 0 ? braceSpace : labelWidth > 0 ? size * NAME_GAP_RATIO : 0;

        // 对齐点放在标签右边界：同一列共享 `x + anchor`，因此长短不一的声部名会右对齐，
        // 括号空间统一落在对齐点右侧
        box.w = labelWidth + rightSpace;
        box.h = name?.h ?? 0;
        box.anchor = labelWidth;
        box.visualAxis = box.h / 2;

        // 声部名与第一个音符之间需要稳定但可压缩的横向间距
        host.springConfig.alpha_R = 0.45;
    }

    override paint({ box, data: name }: LayoutHost<PreparedRichLine | null>, painter: Painter) {
        if (name) paintRichLine(painter, name, box.x + box.anchor, box.y + name.baseline);
    }
}

VoiceNode satisfies ASTFunctionClass;

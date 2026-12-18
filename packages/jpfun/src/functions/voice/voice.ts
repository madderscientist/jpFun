import { ASTBraceNode, type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, ASTTextNode, type FunctionArgs, type SourceSpan, type LengthValue } from "../ASTtypes.js";
import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { isLayoutAttachment, type LayoutAttachment, type LayoutHost, type LayoutPrepareContext } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringGroup } from "../../lowering/types.js";
import type { CallArgumentInfo, CallInfo, GrammarNode, GrammarSugarNode } from "../../parser/grammarType.js";
import { findRightParen, trimRange } from "../../parser/parse-utils/call-utils.js";
import { findClosingQuote, isQuotedString, parseString, quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { ParserContext, skipSpaces } from "../../parser/parserContext.js";
import { paintRichLine, prepareRichLine, type PreparedRichLine } from "../../render/text.js";
import type { Painter, TextStyle } from "../../render/types.js";
import { TemporalNodeBase } from "../temporal.js";
import { lyricNameStyle, type LyricSlot, parseLyric, serializeLyric, VoiceLyricsAttachment } from "./lyrics.js";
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
function lyricSourceMap(source: string, lyric: string, span: SourceSpan): number[] | SourceSpan {
    const { start, end } = trimRange(source, span.start, span.end);
    const quoted = isQuotedString(source, start, end);
    const base = start + (quoted ? 1 : 0), raw = source.slice(base, end - (quoted ? 1 : 0));
    const literal = parseString(source.slice(start, end));
    if (lyric !== (typeof literal === "string" ? literal : raw)) return { start, end };
    const offsets: number[] = [];
    let c = 0;
    if (lyric !== raw || !raw.includes("\\u")) {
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

    // 去糖第一阶段识别两个标签 这里先不消费换行符，因为 br 可能需要
    static override deSugarAtom(source: string, start: number, end: number) {
        if (source[start] !== "N" && source[start] !== "L") return null;
        let pos = start + 1;
        let name: SourceSpan = { start: pos, end: pos };
        if (source[pos] === "(") {
            // `X(name)` 提取括号
            const at = findRightParen(source, pos + 1, end);
            if (at < 0) return null;    // 没有找到匹配的右括号 不去糖
            name = { start: pos + 1, end: at };
            pos = at + 1;
        }
        if (source[pos++] !== ":") return null;   // `:` 之前不允许有空格
        // 识别具体内容
        if (source[start] === "N") {
            // 等到第二轮寻找该层级的终止符 \n 来确定内容范围
            const node: GrammarSugarNode = {
                kind: "sugar",
                data: { name },
                span: { start, end: pos },
                relation: VoiceNode.deSugarLine,
            };
            return { next: pos, node };
        }
        // 字符串收集
        const from = skipSpaces(source, pos, end);
        if (from >= end) return null;    // 没有内容了 不去糖
        // 整条歌词恰为单个配对引号字符串（可跨行，闭引号后同行仅空白）时按引号截断，否则按整行读到 \n
        const close = source[from] === '"' ? findClosingQuote(source, from, end) : -1;
        const after = close >= 0 ? skipSpaces(source, close + 1, end) : -1;
        let lyricEnd = close >= 0 && (after >= end || source[after] === "\n") ? close + 1 : from;
        if (lyricEnd === from) while (lyricEnd < end && source[lyricEnd] !== "\n") lyricEnd++;
        const lyric: SourceSpan = { start: from, end: lyricEnd };
        const node: GrammarSugarNode = {
            kind: "sugar",
            data: { lyric, name },
            span: { start, end: lyric.end },
            syntaxKind: [
                { kind: "operator", span: { start, end: pos } },
                { kind: "string", span: lyric },
            ],
            relation: VoiceNode.deSugarLine,
        };
        return { next: lyric.end, node };
    }

    /** `N:` / `L:` 的关系去糖；V 声明分组时直接调用并传入 members 收集成员 */
    static deSugarLine(ctx: ParserContext, nodes: (GrammarNode | number)[], at: number, members?: VoiceNode[]) {
        const n = nodes[at++] as GrammarSugarNode;
        const parseStr = (span: SourceSpan) => ctx.parseText(span) ?? "";
        if (n.data?.lyric !== void 0) {
            // 歌词 需要找到最近的voice节点并添加歌词
            let voiceNode: VoiceNode | null = null;
            let voiceNodeAt = ctx.nodes.length - 1;
            for (; voiceNodeAt >= 0; voiceNodeAt--) {
                const n = ctx.nodes[voiceNodeAt];
                if (n instanceof ASTTextNode) {
                    if (!ctx.variables.strict) continue;   // 非严格模式下允许文本节点夹在N和L之间
                    // ParserContext.parseGrammar 处理后不会有空白字符
                    throw new ErrorDiagnostic(
                        "E_LYRICS_WITHOUT_VOICE_NOTES",
                        `strict 模式下，语法糖 'L:' 或 'L(name)' 必须跟在 @voice 的音符之后，但在其前面发现了未知文本`,
                        n.sourceSpan,
                    );
                }
                if (n instanceof VoiceNode) voiceNode = n;
                else if (n instanceof VoicesNode) voiceNode = n.voices.at(-1) ?? null;
                break;
            }
            if (voiceNode === null) {
                throw new ErrorDiagnostic(
                    "E_LYRICS_WITHOUT_VOICE_NOTES",
                    `语法糖 'L:' 或 'L(name):' 必须跟在 @voice（或 N:）之后，但没有找到符合要求的 voice；请检查语法或直接使用 @voice 函数`,
                    n.span,
                );
            }
            voiceNode.addLyric(parseStr(n.data.name), parseStr(n.data.lyric), n.data.lyric, ctx);
            ctx.nodes.length = voiceNodeAt + 1;   // 清除voiceNodeAt之后的TextNode 因为被夹在N和L之间
            // 消费后面可能的换行符 只消费一个
            if (at < nodes.length && typeof nodes[at] === "number" && ctx.source[nodes[at] as number] === "\n") at++;
            return at;
        }
        const name = parseStr(n.data.name);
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
        const newCtx = new ParserContext(ctx);
        const slicedNodes = nodes.slice(at, breakAt);   // 防止子解析越界
        breakAt += endWithBr;   // 不让子内容有换行符
        newCtx.makeNodes(slicedNodes);
        if (newCtx.nodes.length === 0) {
            throw Diagnostic.error.EmptyContent("voice", 0, n.span);
        }
        const span: SourceSpan = { start: n.span.start, end: newCtx.nodes.at(-1)!.sourceSpan.end };
        const argMap: FunctionArgs = new Map();
        if (newCtx.nodes.length === 1 && newCtx.nodes[0] instanceof ASTBraceNode) argMap.set(0, newCtx.nodes[0]);
        // 复制一份：voice 的 span 之后会被歌词撑大，内容 brace 不该跟着长
        else argMap.set(0, new ASTBraceNode({ ...span }, newCtx.nodes));
        argMap.set("name", name);
        const newVoice = new VoiceNode(span, argMap, ctx, null);

        // V 声明直接收集成员，最后统一组装，避免创建临时 voices
        if (members) {
            ctx.pushNode(newVoice);
            members.push(newVoice);
            return breakAt;
        }

        // 如果前面紧挨着 VoicesNode | VoiceNode 则直接加入
        let voicesNode: VoicesNode | null = null;
        let voicesNodeAt = ctx.nodes.length - 1;
        let textBetween: ASTTextNode | null = null;
        ifCombine: for (; voicesNodeAt >= 0; voicesNodeAt--) {
            const n = ctx.nodes[voicesNodeAt];
            if (n instanceof ASTTextNode) {
                if (ctx.variables.strict) break;
                // 如果中间有换行符，直接说明是两个独立的 voice 组件，不能合并
                for (let i = n.sourceSpan.start; i < n.sourceSpan.end; i++) {
                    if (ctx.source[i] === "\n") break ifCombine;
                }
                textBetween = n;
                continue;
            }
            if (n instanceof VoicesNode) {
                if (!n.createdBySugar) break;   // 不会合并到函数创建的 voices 中
                voicesNode = n;
            } else if (n instanceof VoiceNode) {
                const args: FunctionArgs = new Map();
                args.set(0, n);
                voicesNode = new VoicesNode({
                    start: n.sourceSpan.start,
                    end: n.sourceSpan.end,
                }, args, ctx, null);
                voicesNode.createdBySugar = true;
            }
            break;
        }
        if (voicesNode) {
            ctx.nodes[voicesNodeAt] = voicesNode;
            voicesNode.addVoice(newVoice);
            if (textBetween) {
                ctx.nodes.length = voicesNodeAt + 1;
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
        const braceSpace = parent instanceof VoicesNode && parent.voices.length > 1
            ? parent.braceSpace
            : 0;
        const nameHost = new VoiceNameTemporal(this, braceSpace);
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

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null, call?: CallInfo) {
        super(span, parent);
        this.size = ctx.variables.fontsize;
        let lyricGap: LengthValue, lyricRowGap: LengthValue;
        [this.content, this.name, lyricGap, lyricRowGap] = this.getArgValue(args, ctx) as [ASTBraceNode, string, LengthValue, LengthValue];
        this.content.parent = this;
        this.font = ctx.variables.font;
        this.lyricGap = ctx.length2px(lyricGap);
        this.lyricRowGap = ctx.length2px(lyricRowGap);
        args.delete(0);
        args.delete("name");
        args.delete(1);
        args.delete("lyricgap");
        args.delete("lyricrowgap");

        this.lyrics = [];
        for (const [key, value] of args) {
            if (typeof value === "string") {
                this.addLyric(key, value, call?.args[key as number]?.valueSpan ?? null, ctx);
                continue;
            }
            const arg = value as CallArgumentInfo;
            // 参数表的键已转小写，歌词行名要从源码取回原始大小写
            const name = arg.nameSpan ? ctx.source.slice(arg.nameSpan.start, arg.nameSpan.end) : key;
            const before = ctx.diagnostics.length;
            const lyric = ctx.parseArgWithType(arg.valueSpan, "string");
            if (lyric === null) {
                if (ctx.diagnostics.length === before) ctx.diagnostics.push(new WarningDiagnostic(
                    "W_VOICE_INVALID_LYRIC",
                    typeof name === "string" ? '@voice 的歌词 "{name}" 解析失败，将被忽略' : "@voice 的歌词解析失败，将被忽略",
                    arg.valueSpan,
                    { name },
                ));
            } else this.addLyric(name, lyric as string, arg.valueSpan, ctx);
        }
    }

    addLyric(name: string | number, lyric: string, span: SourceSpan | null = null, ctx: ParserContext | null = null) {
        if (typeof name === "number") name = "";
        const sourceMap = ctx && span ? lyricSourceMap(ctx.source, lyric, span) : undefined;
        const spans: (SourceSpan | undefined)[] = [];
        const tokens = parseLyric(lyric, Array.isArray(sourceMap) ? sourceMap : undefined, spans);
        if (tokens.length === 0 && ctx && span) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_EMPTY_LYRIC",
                name ? '@voice 的歌词 "{name}" 是空的' : "@voice 的歌词是空的",
                span,
                { name },
            ));
        }
        // 无法逐字映射时，每个词元（含占位槽）都指向整个参数
        this.lyricSpans[this.lyrics.length] = sourceMap && (Array.isArray(sourceMap) ? spans : tokens.map(() => ({ ...sourceMap })));
        this.lyrics.push({ name, tokens });
        if (span) {
            // 歌词是成节点之后才补上来的，祖先的 span 得一起长，否则按源码位置查节点会漏掉歌词那几行
            for (let node: ASTNodeBase | null = this; node; node = node.parent) {
                node.sourceSpan.start = Math.min(span.start, node.sourceSpan.start);
                node.sourceSpan.end = Math.max(span.end, node.sourceSpan.end);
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
    declare ast: VoiceNode;

    /** 名称右侧为大括号预留的横向空间，0 表示不需要 */
    private readonly braceSpace: number;

    constructor(ast: VoiceNode, braceSpace: number) {
        super();
        this.ast = ast;
        this.braceSpace = braceSpace;
        this.mergeKey = -2;
        // 既没有名称、也不需要括号空间和标签列时只保留不可见的占位事件：
        // 它不进入可见对象，也不让空声部失去默认槽位高度。遮住 prepareLayout 即退出视觉布局
        if (!ast.name && braceSpace <= 0 && !ast.lyrics.some(lyric => lyric.name)) {
            (this as TemporalNodeBase).prepareLayout = undefined;
        }
    }

    override prepareLayout(host: LayoutHost<PreparedRichLine | null>, context: LayoutPrepareContext) {
        const { box } = host;
        const name = host.data = this.ast.name
            ? prepareRichLine(this.ast.name, voiceNameStyle(this.ast.size, this.ast.font), context.textMeasurer)
            : null;
        // 声部名和歌词行名称共用这一列，列宽取其中最宽的一个
        let labelWidth = name?.w ?? 0;
        const lyricStyle = lyricNameStyle(this.ast.size, this.ast.font);
        for (const lyric of this.ast.lyrics) {
            if (!lyric.name) continue;
            labelWidth = Math.max(labelWidth, prepareRichLine(lyric.name, lyricStyle, context.textMeasurer).w);
        }

        // 没有大括号时也要在标签右侧留出与内容分离的空隙
        const rightSpace = this.braceSpace > 0 ? this.braceSpace
            : labelWidth > 0 ? this.ast.size * NAME_GAP_RATIO : 0;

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
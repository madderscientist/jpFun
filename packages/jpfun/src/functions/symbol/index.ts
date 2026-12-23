import { ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { deepFreeze } from "../../freeze.js";
import type { LayoutHost, LayoutPrepareContext, Rect } from "../../layout/types.js";
import { MERGE_KEY_DEFAULT, TemporalNodeBase } from "../temporal.js";
import type { GrammarCallNodeTyped } from "../../parser/grammarType.js";
import type {
    PlaybackColumnOf, PlaybackCursor, PlaybackEmitter, PlaybackFlow, PlaybackFlowAction, PlaybackFlowHook, PlaybackState,
} from "../../playback/types.js";
import type { Painter, TextStyle } from "../../render/types.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass, type FunctionDef,
    type ASTNodeBase,
    type FunctionArgs,
    type LengthValue,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";
import { ornament } from "./ornament.js";
import { paintSymbol, symbolBounds, type SymbolShape } from "./shape.js";
import { accentSymbol } from "./symbols/accent.js";
import { codaSymbol } from "./symbols/coda.js";
import { dcSymbol } from "./symbols/dc.js";
import { dsSymbol } from "./symbols/ds.js";
import { dynamicSymbols } from "./symbols/dynamics.js";
import { fermataSymbol } from "./symbols/fermata.js";
import { fineSymbol } from "./symbols/fine.js";
import { harmonicSymbol } from "./symbols/harmonic.js";
import { marcatoSymbol } from "./symbols/marcato.js";
import { mordentSymbol } from "./symbols/mordent.js";
import { prallSymbol } from "./symbols/prall.js";
import { segnoSymbol } from "./symbols/segno.js";
import { staccatoSymbol } from "./symbols/staccato.js";
import { tenutoSymbol } from "./symbols/tenuto.js";
import { tocodaSymbol } from "./symbols/tocoda.js";
import { trSymbol } from "./symbols/tr.js";
import { iturnSymbol, turnSymbol } from "./symbols/turn.js";
import { wheelSymbol } from "./symbols/wheel.js";

export type { OrnamentPattern } from "./ornament.js";
export type { SymbolShape };

/**
 * 一个乐谱符号：固定图形加可选的播放语义
 *
 * 每个符号或符号族自成一个文件，新增符号就是新增对象字面量，可复用已有图形和播放能力
 */
export interface SymbolDefinition {
    readonly name: string;
    readonly description: string;
    /** 查表未命中时使用；忽略大小写，从名称开头匹配，不允许 g/y */
    readonly pattern?: {
        readonly regex: RegExp;
        readonly resolve: (match: RegExpExecArray) => SymbolDefinition;
    };

    /** 固定图形；文字记号改用 text */
    readonly shapes?: readonly SymbolShape[];
    /** 交给宿主字体绘制的文字记号，与 shapes 二选一 */
    readonly text?: {
        readonly content: string;
        readonly fontFamily: string;
        readonly fontStyle?: TextStyle["fontStyle"];
    };

    /** 符号高度 = size × weight，用来修正宽扁字形的视觉重量；默认 1 */
    readonly weight?: number;
    /** 图形下方留白，使用符号自身坐标并随 scale 缩放；默认 0 */
    readonly paddingBottom?: number;
    /** 横向对齐点，使用符号自身坐标；默认采用完整图形的中心 */
    readonly anchor?: number;
    /** 写入本位置之后持续生效的状态，例如力度记号的 velocity */
    readonly onPlaybackState?: (state: PlaybackState) => void;
    /** 发布系统控制，或注册对同一折叠序列后续音符的局部变换 */
    readonly emitPlayback?: (emitter: PlaybackEmitter) => void;
    /** 贴在所在列上的标记，供 D.S. 这类跳转回查 */
    readonly playbackMarks?: () => readonly string[];
    /** 播放到达本符号所在列时决定去留；符号恒占一列，所以生效范围不由符号自己声明 */
    readonly onVisit?: (cursor: PlaybackCursor, at: number) => PlaybackFlowAction | undefined;
}

type SymbolPattern = NonNullable<SymbolDefinition["pattern"]>;

/** 符号表：键为小写名称，无原型且冻结 */
type SymbolTable = Readonly<Record<string, SymbolDefinition>>;

// 内置数据加载时整体冻结：符号表只能派生，不能原地修改
export const symbols = Object.freeze({
    /** 内置符号的只读列表，SymbolNode 的符号表由它建成 */
    core: deepFreeze<readonly SymbolDefinition[]>([
        trSymbol, fermataSymbol, prallSymbol, mordentSymbol, accentSymbol, wheelSymbol, harmonicSymbol,
        tenutoSymbol, marcatoSymbol, staccatoSymbol, turnSymbol, iturnSymbol,
        ...dynamicSymbols, dcSymbol, dsSymbol, segnoSymbol, fineSymbol, codaSymbol, tocodaSymbol,
    ]),
    /** 装饰音播放展开工具 */
    ornament,
    /** 计算符号图元在自身坐标系中的固有包围盒 */
    bounds: symbolBounds,
});

/**
 * 以小写名称为键建表，同名时后者覆盖前者；正则不允许 g/y，否则 exec 会依赖上一次的 lastIndex。
 * 表引用传入的定义：定义是借来的只读数据，传入之后不应再修改
 */
function tableOf(definitions: readonly SymbolDefinition[]): SymbolTable {
    const table: Record<string, SymbolDefinition> = Object.create(null);
    for (const definition of definitions) {
        const { name, pattern } = definition;
        if (pattern && (pattern.regex.global || pattern.regex.sticky)) {
            throw new Error(`Symbol pattern must not use g or y flags: ${name.toLowerCase()}`);
        }
        table[name.toLowerCase()] = definition;
    }
    return Object.freeze(table);
}

/** 匹配的是小写名称，所以正则统一补上 i */
function patternsOf(table: SymbolTable): readonly SymbolPattern[] {
    const patterns: SymbolPattern[] = [];
    for (const { pattern } of Object.values(table)) {
        if (!pattern) continue;
        const { regex } = pattern;
        patterns.push(regex.ignoreCase ? pattern : Object.freeze({ ...pattern, regex: Object.freeze(new RegExp(regex.source, `${regex.flags}i`)) }));
    }
    return Object.freeze(patterns);
}

function symbolDef(table: SymbolTable): FunctionDef {
    return {
        name: ["symbol", "$"],
        description: "创建一个乐谱符号",
        details: `\
~~~jpfun
1 ^ @symbol(p, size=0.5em)
~~~
**简写**：\`$name\`，如 \`1 ^ $p\`。名称读取到下一个空白或当前内容区间末尾，连续的标点也属于名称。

**可用记号**
${Object.values(table).map(item => `- \`$${item.name}\`：${item.description}`).join("\n")}`,
        args: [
            {
                name: "name",
                description: "记号名称，见函数说明中的记号列表",
                type: "string",
                default: null
            },
            {
                name: "size",
                description: "记号尺寸",
                type: "length",
                default: { px: 0, em: 0.5 },
            },
        ],
    };
}

export class SymbolNode extends ASTFunctionNode {
    /** 本函数类可用的符号，键为小写名称，建好后不再改变 */
    static readonly table: Readonly<Record<string, SymbolDefinition>> = tableOf(symbols.core);
    /** 查表未命中时尝试的正则 */
    protected static readonly patterns: readonly SymbolPattern[] = patternsOf(this.table);
    static override def: FunctionDef = symbolDef(this.table);

    /** 以 definitions 为完整符号表派生 `@symbol` 函数类，用来替换函数列表里的 SymbolNode */
    static with(definitions: readonly SymbolDefinition[]): typeof SymbolNode {
        return class extends SymbolNode {
            static override readonly table = tableOf(definitions);
            protected static override readonly patterns = patternsOf(this.table);
            static override def = symbolDef(this.table);
        };
    }

    static override deSugarAtom(source: string, start: number, end: number) {
        if (source[start] !== "$") return null;
        const name = /^\S+/.exec(source.slice(start + 1, end))?.[0];
        if (!name) return null;
        const next = start + 1 + name.length;
        const node: GrammarCallNodeTyped = {
            kind: "call",
            typed: true,
            name: "symbol",
            args: new Map([[0, name]]),
            span: { start, end: next },
            syntaxKind: "atom",
        };
        return { next, node };
    }

    readonly size: number;
    readonly definition?: SymbolDefinition;

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        const [name, size] = this.getArgValue(args, ctx) as [string, LengthValue];
        this.size = this.positiveLength(ctx, size);
        const normalized = name.toLowerCase();
        const { table, patterns } = this.constructor as typeof SymbolNode;
        let definition: SymbolDefinition | undefined = table[normalized];
        if (!definition) {
            let matched: { pattern: SymbolPattern; match: RegExpExecArray } | undefined;
            for (const pattern of patterns) {
                const match = pattern.regex.exec(normalized);
                if (!match || match.index !== 0 || match[0] !== normalized) continue;
                if (matched) throw new Error(`Ambiguous symbol patterns: ${normalized}`);
                matched = { pattern, match };
            }
            definition = matched?.pattern.resolve(matched.match);
        }
        if (!definition) {
            const message = "@symbol 未知符号：${name}";
            const params = { name };
            if (ctx.variables.strict) throw new ErrorDiagnostic("E_UNKNOWN_SYMBOL", message, sourceSpan, params);
            ctx.diagnostics.push(new WarningDiagnostic("W_UNKNOWN_SYMBOL", message, sourceSpan, params));
            return;
        }
        this.definition = definition;
    }

    override loweringEnter(): TemporalNodeBase[] {
        return [this.definition
            ? new SymbolTemporal(this as ResolvedSymbolNode)
            : new TemporalNodeBase()];
    }
    override toString(source: string) {
        return this.definition ? `@symbol(${this.definition.name})` : super.toString(source);
    }
}

SymbolNode satisfies ASTFunctionClass;

type ResolvedSymbolNode = SymbolNode & { readonly definition: SymbolDefinition };

class SymbolTemporal extends TemporalNodeBase implements PlaybackFlow {
    declare ast: ResolvedSymbolNode;

    /** 符号自身坐标系里的固有包围盒，与布局轮次无关 */
    private readonly bounds: Rect;
    private readonly height: number;
    /** 文字记号的内容与字号，图形记号为空 */
    private readonly label?: { content: string; style: TextStyle };

    constructor(ast: ResolvedSymbolNode) {
        super();
        this.ast = ast;
        this.mergeKey = MERGE_KEY_DEFAULT;
        this.onPlaybackState = ast.definition.onPlaybackState;
        this.emitPlayback = ast.definition.emitPlayback;
        this.playbackMarks = ast.definition.playbackMarks;
        this.bounds = symbolBounds(ast.definition.shapes ?? []);
        this.height = ast.size * (ast.definition.weight ?? 1);
        const text = ast.definition.text;
        // 文字记号的字号也是 size × weight，所以与图形记号视觉等高
        this.label = text && {
            content: text.content,
            style: Object.freeze({ fontSize: this.height, fontFamily: text.fontFamily, fontStyle: text.fontStyle }),
        };
    }

    /** 文字记号的 data 是基线，图形记号的 data 是缩放比 */
    override prepareLayout(host: LayoutHost<number>, context: LayoutPrepareContext) {
        const { box } = host;
        const scale = this.height / this.bounds.h;
        if (this.label) {
            const metrics = context.textMeasurer.measureText(this.label.content, this.label.style);
            box.w = metrics.w;
            box.h = metrics.h;
            host.data = metrics.baseline;
        } else {
            box.w = this.bounds.w * scale;
            box.h = this.height + (this.ast.definition.paddingBottom ?? 0) * scale;
            host.data = scale;
        }
        box.anchor = !this.label && this.ast.definition.anchor !== undefined
            ? (this.ast.definition.anchor - this.bounds.x) * scale
            : box.w / 2;
        box.visualAxis = box.h / 2;
    }

    override paint({ box, data }: LayoutHost<number>, painter: Painter) {
        if (this.label) painter.drawText(this.label.content, box.x, box.y + data, this.label.style);
        else paintSymbol(painter, this.ast.definition.shapes ?? [], this.bounds, box, data);
    }

    /** 控制流在生成事件之前展开，emitPlayback 够不到，所以单独接一次 */
    playbackFlow(columnOf: PlaybackColumnOf): PlaybackFlowHook | undefined {
        const onVisit = this.ast.definition.onVisit;
        if (!onVisit) return;
        const at = columnOf(this);
        return at === undefined ? undefined : { range: [at, at], run: cursor => onVisit(cursor, at) };
    }
}
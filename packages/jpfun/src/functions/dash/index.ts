import { type ASTNodeBase, type FunctionArgs, type SourceSpan, type ParserContext, ASTFunctionNode, type ASTFunctionClass, type FunctionDef } from "../ASTtypes.js";
import type { GrammarParser } from "../../parser/grammar.js";
import type { GrammarCallNodeTyped } from "../../parser/grammarType.js";
import { MERGE_KEY_DEFAULT, sizeOf, TemporalNodeBase, type NoteSource } from "../temporal.js";
import type { LayoutHost, LayoutPrepareContext } from "../../layout/types.js";
import type { Painter } from "../../render/types.js";
import { WarningDiagnostic } from "../../diagnostic.js";
import type { PlaybackEmitter, PlaybackOrigin } from "../../playback/types.js";

export class DashNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["dash", "-"],
        description: "增时线",
        details: `\
~~~jpfun
1 @dash()
~~~
无参数。添加一根增时线，扩展前方音符或休止符的完整时值；也可简写为 \`1 -\`。每根线的基础时值为一个四分音符，可用减时线或附点调整。装饰音覆盖延长后的完整音符，例如 \`1 ^ $tr -\` 在两拍内持续颤音。`,
        args: []
    };

    static deSugarAtom({ source }: GrammarParser, start: number): GrammarCallNodeTyped | null {
        if (source[start] !== '-') return null;
        return {
            kind: "call",
            typed: true,
            name: "-",
            args: new Map(),
            span: { start, end: start + 1 },
            syntaxKind: "atom",
        };
    }

    /** 基准字号，排版时按所在轨道缩放 */
    size: number;
    /**
     * 与数字音符相同的测量字体，盒宽由此决定
     *
     * 只冻结字体与字重，不在构造时拼好 TextStyle：那样会连同缩小前的字号一起冻结，
     * 倚音中的增时线就会比旁边缩小后的倚音数字更宽。NoteNode 同样在布局时才组装样式
     */
    readonly font: string;
    readonly weight: number;

    constructor(span: SourceSpan, _args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        this.size = ctx.variables.fontsize;
        this.font = ctx.variables.numberfont;
        this.weight = ctx.variables.numberweight;
    }

    override loweringEnter() {
        return [new DashTemporalNode(this)];
    }

    override labelable() { return this; }

    override toString() { return "-"; }
}

DashNode satisfies ASTFunctionClass;

class DashTemporalNode extends TemporalNodeBase implements NoteSource {
    override mergeKey = MERGE_KEY_DEFAULT;

    get noteRole() { return "sustain" as const; }

    constructor(override ast: DashNode) {
        super();
        this.T.set(1);
    }

    override prepareLayout({ box, ports }: LayoutHost, context: LayoutPrepareContext) {
        const { font, weight } = this.ast;
        const size = sizeOf(this);
        // dash 与数字音符共享盒宽、视觉中心和完整字号高度，线在盒内居中
        // 线本身位于数字视觉中心，不使用极小的 glyph 高度作为轨道高度
        // 测量样式在此现场组装，字号取当前 size，见 DashNode.font
        box.w = context.textMeasurer.measureText("0", {
            fontSize: size,
            fontFamily: font,
            fontWeight: weight,
        }).w;
        box.h = size;
        box.anchor = box.w / 2;
        box.visualAxis = size * 0.5;
        ports["lyric"] = { x: box.anchor, y: box.h };
    }

    /**
     * 在结构阶段延长前方同轨、时间相接的一组区间
     * 有声与无声目标都保留原对象，后续声音变换才能使用延长后的完整时值
     */
    override emitPlayback(emitter: PlaybackEmitter) {
        const { spans, start, track } = emitter;
        let rootOrigin: PlaybackOrigin | undefined;
        let extended = false;
        // 用同轨最近一次顶层访问的身份圈定整组成员，区分反复中的同一节点
        for (let index = spans.length - 1; index >= 0; index--) {
            const span = spans[index];
            if (!rootOrigin) {
                if (span.track !== track) continue;
                rootOrigin = span.origins[0];
            } else if (span.origins[0] !== rootOrigin) {
                break;
            }
            if (span.end.equals(start)) {
                emitter.extend(span);
                extended = true;
            }
        }
        if (!extended) {
            emitter.diagnostics.push(new WarningDiagnostic(
                "W_PLAYBACK_SUSTAIN_WITHOUT_TARGET",
                "增时线前没有可延续的音段",
                this.ast.sourceSpan,
            ));
        }
    }

    override paint({ box }: LayoutHost, painter: Painter) {
        const size = sizeOf(this);
        const w = size * 0.42;
        const h = Math.max(1, size * 0.1);
        painter.drawRect(
            box.x + box.anchor - w / 2,
            box.y + box.visualAxis - h / 2,
            w,
            h,
            { fill: "#000" },
        );
    }
}
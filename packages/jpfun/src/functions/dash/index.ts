import { type ASTNodeBase, type FunctionArgs, type SourceSpan, type ParserContext, ASTFunctionNode, type ASTFunctionClass, type FunctionDef } from "../ASTtypes.js";
import type { GrammarCallNodeTyped } from "../../parser/grammarType.js";
import { MERGE_KEY_DEFAULT, TemporalNodeBase } from "../temporal.js";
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

    static deSugarAtom(source: string, start: number, _end: number) {
        if (source[start] !== '-') return null;
        const node: GrammarCallNodeTyped = {
            kind: "call",
            typed: true,
            name: "-",
            args: new Map(),
            span: { start, end: start + 1 },
            syntaxKind: "atom",
        };
        return { next: start + 1, node };
    };

    /** 字号；位于倚音中时，倚音会在解析后经 scaleFontSize 回头缩小它 */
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

class DashTemporalNode extends TemporalNodeBase {
    declare ast: DashNode;

    constructor(ast: DashNode) {
        super();
        this.ast = ast;
        this.T.set(1);
        this.mergeKey = MERGE_KEY_DEFAULT;
    }

    override prepareLayout({ box }: LayoutHost, context: LayoutPrepareContext) {
        const { size, font, weight } = this.ast;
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
    }

    override finalizeLayout({ box, ports }: LayoutHost) {
        ports["lyric"] = { x: box.anchor, y: box.h };
    }

    /**
     * 在结构阶段延长前方同轨、时间相接的一组区间
     * 有声与无声目标都保留原对象，后续声音变换才能使用延长后的完整时值
     */
    override emitPlayback(emitter: PlaybackEmitter) {
        const start = emitter.start.clone();
        const track = emitter.track;
        const sourceSpan = this.ast.sourceSpan;
        // 这里只查询已发布的结构前缀；装饰音尚未展开，不需要逐个修改子音。
        emitter.defer(context => {
            let rootOrigin: PlaybackOrigin | undefined;
            let extended = false;
            // 同轨最近一次顶层访问是唯一可能与当前起点相接的目标组；
            // 来源身份限定了整组目标，防止延长更早的音符或另一遍反复中的同一节点。
            for (let index = context.spans.length - 1; index >= 0; index--) {
                const span = context.spans[index];
                if (!rootOrigin) {
                    if (span.track !== track) continue;
                    rootOrigin = span.origins[0];
                } else if (span.origins[0] !== rootOrigin) {
                    break;
                }
                // 一组目标可以含多个成员；extend 同时承接当前访问在新增部分上的速度效果。
                if (span.end.equals(start)) {
                    emitter.extend(span);
                    extended = true;
                }
            }
            if (!extended) {
                context.diagnostics.push(new WarningDiagnostic(
                    "W_PLAYBACK_SUSTAIN_WITHOUT_TARGET",
                    "增时线前没有可延续的音段",
                    sourceSpan,
                ));
            }
        });
    }

    override paint({ box }: LayoutHost, painter: Painter) {
        const w = this.ast.size * 0.42;
        const h = Math.max(1, this.ast.size * 0.1);
        painter.drawRect(
            box.x + box.anchor - w / 2,
            box.y + box.visualAxis - h / 2,
            w,
            h,
            { fill: "#000" },
        );
    }
}
import { ErrorDiagnostic } from "../../diagnostic.js";
import { reserveHost } from "../../layout/host.js";
import { pathBounds } from "../../layout/path.js";
import type { AttachmentLayoutContext, LayoutAttachment, LayoutHost, LayoutPoint } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringGroup } from "../../lowering/types.js";
import type { Painter, PathCommand } from "../../render/types.js";
import {
    ASTFunctionNode, type ASTFunctionClass, type FunctionDef, type ASTNodeBase, type FunctionArgs,
    type ParserContext, type SourceSpan,
} from "../ASTtypes.js";
import { sizeOf, type TemporalNodeBase } from "../temporal.js";

export class SlideNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["slide"],
        description: "滑入或滑出记号",
        details: `\
~~~jpfun
@slide(5, side=pre, direction=up)
~~~
仅绘制，不改变时值和播放。pre 修饰内容首端，post 修饰末端；up/down 表示随时间上行/下行。`,
        args: [
            { type: "content" as const, default: null, description: "被修饰的内容" },
            { name: "side", type: "string" as const, default: "pre", description: "pre 滑入，post 滑出" },
            { name: "direction", type: "string" as const, default: "up", description: "up 上行，down 下行" },
        ],
    };

    readonly content: ASTNodeBase;
    readonly side: "pre" | "post";
    readonly direction: "up" | "down";
    override get children() { return [this.content]; }
    override labelable() { return ASTFunctionNode.findLabelable(this.content); }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [content, side, direction] = this.getArgValue(args, ctx) as [ASTNodeBase, string, string];
        if (side !== "pre" && side !== "post") throw new ErrorDiagnostic(
            "E_SLIDE_SIDE",
            "@slide 的 side 必须是 pre 或 post",
            span
        );
        if (direction !== "up" && direction !== "down") throw new ErrorDiagnostic(
            "E_SLIDE_DIRECTION",
            "@slide 的 direction 必须是 up 或 down",
            span
        );
        this.content = content;
        this.side = side;
        this.direction = direction;
        content.parent = this;
    }

    override loweringEnter(ctx: LoweringContext) {
        const pre = this.side === "pre";
        const group: SlideGroup = {
            // 只保留首端或末端，不收集整段内容
            onTemporal(node) {
                if (node.visual && (!pre || !group.host)) group.host = node;
            },
        };
        ctx.beginLoweringGroup(this, group);
        return [];
    }

    override loweringExit(ctx: LoweringContext) {
        const { host } = ctx.endLoweringGroup<SlideGroup>(this);
        if (!host) throw new ErrorDiagnostic(
            "E_SLIDE_CONTENT",
            "@slide 的内容必须包含可绘制对象",
            this.sourceSpan
        );
        ctx.addAttachment(new SlideAttachment(host, this));
        return [];
    }

    override toString(source: string) {
        return `@slide(${this.content.toString(source)}, side="${this.side}", direction="${this.direction}")`;
    }
}

SlideNode satisfies ASTFunctionClass;

interface SlideGroup extends LoweringGroup {
    host?: TemporalNodeBase;
}

/** 线长取宿主视觉轴到肩线的距离，至少是箭翼长：视觉轴可以在墨迹盒之外（如五线谱的谱表中线） */
function slideLength(host: LayoutHost) {
    const size = sizeOf(host.node);
    return Math.max(size * 0.25, host.box.visualAxis - (host.ports["shoulder"]?.y ?? 0) + size * 0.1);
}

class SlideAttachment implements LayoutAttachment {
    readonly kind = "slide";
    readonly layer = "foreground" as const;
    readonly endPoints: readonly TemporalNodeBase[];
    get sourceSpan() { return this.owner.sourceSpan; }

    constructor(node: TemporalNodeBase, private readonly owner: SlideNode) {
        this.endPoints = [node];
    }

    /**
     * 为滑音线留出横向空间：宿主这一侧的占用至少容下线长，重复记号不累加，墨迹盒保持不变；
     * 线高出数字的部分不推开上方的邻居，报为墨迹，只让包住宿主的框容下它
     */
    reserve(host: LayoutHost) {
        const { box } = host;
        const side = this.owner.side === "pre" ? "left" : "right";
        const inset = side === "left" ? box.anchor : box.w - box.anchor;
        reserveHost(host, { [side]: inset + slideLength(host) + sizeOf(host.node) * 0.22 });
        return this.shape(host, { x: 0, y: 0 }).region;
    }

    createGeometry({ hostOf }: AttachmentLayoutContext) {
        const host = hostOf(this.endPoints[0]);
        const { commands, strokeWidth, region } = this.shape(host, host.box);
        return {
            regions: [region],
            paint(painter: Painter) {
                painter.drawPath(commands, { fill: "none", stroke: "#000", strokeWidth });
            },
        };
    }

    /** 线与它的区域，origin 是宿主墨迹盒的左上角：预留时取原点，得到相对墨迹盒的墨迹 */
    private shape(host: LayoutHost, origin: Readonly<LayoutPoint>) {
        const { owner } = this;
        const size = sizeOf(host.node);
        const pre = owner.side === "pre";
        const length = slideLength(host);
        const up = owner.direction === "up";
        const bottom = origin.y + host.box.visualAxis;
        const left = pre ? origin.x - size * 0.12 - length : origin.x + host.box.w + size * 0.12;
        // 下端在中心线，上端略高于数字顶端，45°
        const start = { x: left, y: up ? bottom : bottom - length };
        const end = { x: left + length, y: up ? bottom - length : bottom };
        const angle = up ? -Math.PI / 4 : Math.PI / 4;
        const wing = (offset: number) => ({
            x: end.x - size * 0.25 * Math.cos(angle + offset),
            y: end.y - size * 0.25 * Math.sin(angle + offset),
        });
        const commands: PathCommand[] = [
            { op: "M", ...start }, { op: "L", ...end },
            { op: "M", ...wing(-Math.PI / 6) }, { op: "L", ...end },
            { op: "L", ...wing(Math.PI / 6) },
        ];
        const strokeWidth = size * 0.05;
        const bounds = pathBounds(commands);
        const region = {
            x: bounds.x - strokeWidth / 2, y: bounds.y - strokeWidth / 2,
            w: bounds.w + strokeWidth, h: bounds.h + strokeWidth,
        };
        return { commands, strokeWidth, region };
    }
}

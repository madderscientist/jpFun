import type { TemporalNodeBase } from "../functions/temporal.js";
import type { LoweringResult } from "../lowering/types.js";
import { isLayoutAttachment } from "./types.js";
import type { HostPainter, LayoutAttachment, LayoutDecorationHandler, LayoutResources } from "./types.js";

/** 附件的画法；附件自身就是默认实现 */
export type AttachmentPainter = Pick<LayoutAttachment, "prepareHorizontal" | "createGeometry">;

/**
 * 记谱法：一次排版对默认画法的覆盖
 *
 * 节点、附件与装饰处理器自身就是默认画法（简谱），未覆盖的部分沿用默认。
 * 语义（端点、平移、测量顺序、身份）始终留在 lowering 结果上，记谱法只决定怎么画。
 * 工厂每次排版调用一次，闭包就是本轮状态；同一份 lowering 结果可以按不同记谱法各排一次。
 */
export interface Notation {
    /** 主体画法，undefined 沿用节点；接管复合体时仍经 context.hostOf 为成员建主体，成员的画法同样由这里决定 */
    host?(node: TemporalNodeBase): HostPainter | undefined;
    /** 附件画法，undefined 沿用附件，null 表示不画；依赖这个附件的查询读到新几何 */
    relation?(attachment: LayoutAttachment): AttachmentPainter | null | undefined;
    /** 按 addon 键覆盖装饰处理器，null 表示不画 */
    readonly decorations?: Readonly<Record<string, LayoutDecorationHandler | null>>;
    /** 记谱法自有的附件（谱线、连梁等），先于文档附件测量，后者因此能避让它们 */
    readonly attachments?: readonly LayoutAttachment[];
}

export type NotationFactory = (lowering: LoweringResult) => Notation;

type HookKey = "prepareLayout" | "prepareHorizontal" | "finalizeLayout";
interface Hook {
    key: HookKey;
    run: (...args: any[]) => void;
    owner?: LayoutAttachment;
}
const HOOKS = Symbol("layout.hooks");
type HookedNode = TemporalNodeBase & { [HOOKS]?: Hook[] };

/**
 * lowering 时给节点的主体追加行为，例如 tie 在端点上方留白
 *
 * 不论本轮由哪种画法负责，钩子都在画法的同名方法之后按登记顺序执行。
 * owner 是登记钩子的附件：钩子属于它的默认画法，记谱法改画或丢弃它时随之失效。
 */
export function hookHost<K extends HookKey>(node: TemporalNodeBase, key: K, run: NonNullable<HostPainter[K]>, owner?: LayoutAttachment) {
    ((node as HookedNode)[HOOKS] ??= []).push({ key, run, owner });
}

/** 解析本轮记谱法；不传工厂时各项都是默认画法 */
export function bindNotation(
    lowering: LoweringResult,
    handlers: LayoutResources["decorationHandlers"],
    factory?: NotationFactory,
) {
    const notation = factory?.(lowering) ?? {};
    const declared = lowering.attachments.filter(isLayoutAttachment);
    const painters = new Map<LayoutAttachment, AttachmentPainter | null>();
    if (notation.relation) {
        for (const attachment of declared) {
            const painter = notation.relation(attachment);
            if (painter !== undefined && painter !== attachment) painters.set(attachment, painter);
        }
    }
    const drawn = painters.size ? declared.filter(attachment => painters.get(attachment) !== null) : declared;

    let decorationHandlers = handlers;
    if (notation.decorations) {
        const merged = new Map(handlers);
        for (const [key, handler] of Object.entries(notation.decorations)) {
            if (handler === null) merged.delete(key);
            else if (handler) merged.set(key, handler);
        }
        decorationHandlers = merged;
    }

    return {
        decorationHandlers,
        /** 本轮要测量的附件：记谱法自有的在前，丢弃的不在其中 */
        attachments: notation.attachments ? [...notation.attachments, ...drawn] : drawn,
        attachmentPainter: (attachment: LayoutAttachment): AttachmentPainter => painters.get(attachment) ?? attachment,
        hostPainter(node: TemporalNodeBase): HostPainter {
            // 只为可见节点建主体，它们都实现了 prepareLayout
            const painter = notation.host?.(node) ?? node as HostPainter;
            let hooks = (node as HookedNode)[HOOKS];
            if (hooks && painters.size) hooks = hooks.filter(hook => !hook.owner || !painters.has(hook.owner));
            return hooks?.length ? withHooks(painter, hooks) : painter;
        },
    };
}

/** 方法始终在原画法上调用，节点方法里的 this 仍是节点 */
function withHooks(painter: HostPainter, hooks: readonly Hook[]): HostPainter {
    const chain = (key: HookKey) => {
        const method = painter[key] as ((...args: unknown[]) => void) | undefined;
        const runs = hooks.filter(hook => hook.key === key);
        return runs.length === 0 ? method?.bind(painter) : (...args: unknown[]) => {
            method?.apply(painter, args);
            for (const hook of runs) hook.run(...args);
        };
    };
    return {
        prepareLayout: chain("prepareLayout")!,
        finalizeLayout: chain("finalizeLayout"),
        prepareHorizontal: chain("prepareHorizontal"),
        onPlaced: painter.onPlaced?.bind(painter),
        paint: painter.paint?.bind(painter),
    };
}
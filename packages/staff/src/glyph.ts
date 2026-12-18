import type { PathCommand } from "jpfun";
import { BRAVURA } from "./bravura.js";

export type GlyphName = keyof typeof BRAVURA;
type Anchors = { readonly [name: string]: readonly [number, number] };

/** 字形在间距单位下的包围盒，原点为 SMuFL 字形原点 */
export function glyphBox(name: GlyphName) {
    const [left, top, right, bottom] = BRAVURA[name].box;
    return { left, top, right, bottom, width: right - left };
}

export function glyphAnchor(name: GlyphName, anchor: string): readonly [number, number] {
    return (BRAVURA[name] as { anchors?: Anchors }).anchors?.[anchor] ?? [0, 0];
}

const ARITY = { M: 2, L: 2, Q: 4, C: 6, Z: 0 } as const;

/** 生成表里的路径只含绝对 M/L/Q/C/Z */
function parsePath(d: string): readonly PathCommand[] {
    const path: PathCommand[] = [];
    for (const [, op, args] of d.matchAll(/([MLQCZ])([^MLQCZ]*)/g)) {
        const n = args.trim().split(/\s+/).slice(0, ARITY[op as keyof typeof ARITY]).map(Number);
        if (op === "M" || op === "L") path.push({ op, x: n[0], y: n[1] });
        else if (op === "Q") path.push({ op, cx: n[0], cy: n[1], x: n[2], y: n[3] });
        else if (op === "C") path.push({ op, cx1: n[0], cy1: n[1], cx2: n[2], cy2: n[3], x: n[4], y: n[5] });
        else path.push({ op: "Z" });
    }
    return Object.freeze(path.map(command => Object.freeze(command)));
}

/** 模块加载时一次解析全部字形，之后只读共享 */
const PATHS = Object.freeze(Object.fromEntries(
    Object.entries(BRAVURA).map(([name, glyph]) => [name, parsePath(glyph.d)]),
)) as Readonly<Record<GlyphName, readonly PathCommand[]>>;

export function glyphPath(name: GlyphName): readonly PathCommand[] {
    return PATHS[name];
}

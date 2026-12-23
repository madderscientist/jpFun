import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import type { DocumentLayoutResult } from "../src/layout/engine.js";
import { CanvasPainter, renderLayoutPagesToCanvas } from "../src/render/canvas.js";
import { layoutPageBounds } from "../src/render/paint.js";
import { renderLayoutPagesToSvg, SvgPainter } from "../src/render/svg.js";
import { CanvasTextMeasurer } from "../src/render/text.js";
import type { PathCommand, TextStyle } from "../src/render/types.js";
import { assert, assertNear, layoutOf, recordCommands } from "./helpers.js";

function allNumbersFinite(value: unknown): boolean {
    if (typeof value === "number") return Number.isFinite(value);
    if (!value || typeof value !== "object") return true;
    return Object.values(value).every(allNumbersFinite);
}

function recordingCanvasContext(calls: string[] = []) {
    const methods = [
        "save", "restore", "beginPath", "closePath", "moveTo", "lineTo", "arc",
        "quadraticCurveTo", "bezierCurveTo", "fill", "stroke", "fillText", "fillRect", "strokeRect",
    ];
    return {
        ...Object.fromEntries(methods.map(name => [name, () => calls.push(name)])),
        translate: (x: number, y: number) => calls.push(`translate(${x},${y})`),
    } as unknown as CanvasRenderingContext2D;
}

function recordCanvasPages(layout: DocumentLayoutResult) {
    const pages = layoutPageBounds(layout).map(() => [] as string[]);
    renderLayoutPagesToCanvas(layout, pages.map(recordingCanvasContext));
    return pages;
}

function renderBoth(source: string) {
    const layout = layoutOf(source);
    const commands = recordCommands(layout);
    const [svg] = renderLayoutPagesToSvg(layout);
    const calls = recordCanvasPages(layout).flat();
    assert(commands.every(allNumbersFinite) && !/NaN|Infinity/.test(svg), source);
    return { commands, svg, calls };
}

const countCalls = (calls: string[], name: string) => calls.filter(call => call === name).length;

/** 综合样例：一次画出文本、减时线、方框、八度点、连音线与保持音线，供多个用例共享 */
const result = layoutOf(`@box({1@a b2'./ 9# 3@b ^ $tenuto @tie(a,b)}, 2px, 1px) @text("<tag & text>")`);
const commands = recordCommands(result);
const [svg] = renderLayoutPagesToSvg(result);

test("综合乐谱产生各类绘制命令且坐标全部有限", () => {
    deepStrictEqual(new Set(commands.map(command => command.kind)), new Set(["text", "line", "rect", "circle", "path"]));
    assert(commands.every(allNumbersFinite), "all recorded drawing coordinates must be finite");
    const texts = commands.flatMap(command => command.kind === "text" ? [command.text] : []);
    assert(texts.includes("X") && !texts.includes("9"), "beat marker note 9 must be drawn as X instead of its digit");
});

test("SVG 文本正确转义并保留空白", () => {
    assert(svg.includes("text-anchor=\"middle\""), "note numbers must use centered text alignment");
    assert(svg.includes("&lt;tag &amp; text&gt;"), "arbitrary SVG text must be XML escaped");
    strictEqual((svg.match(/xml:space="preserve"/g) ?? []).length, 1,
        "only SVG text nodes containing whitespace need xml:space=preserve");
    assert(!svg.includes('stroke="none"'), "unstroked SVG primitives must not emit redundant stroke=none");

    const whitespacePainter = new SvgPainter();
    whitespacePainter.drawText("A   B", 0, 0, { fontSize: 16 });
    const whitespaceSvg = whitespacePainter.toSvg({ x: 0, y: 0, w: 100, h: 20 });
    assert(whitespaceSvg.includes('xml:space="preserve">A   B</text>'),
        "consecutive spaces must remain in the serialized text content");
});

test("Fine 在 SVG 和 Canvas 中使用斜体，不影响普通文本", () => {
    const layout = layoutOf(`$fine "Plain"`);
    const [svg] = renderLayoutPagesToSvg(layout);
    strictEqual((svg.match(/font-style="italic"/g) ?? []).length, 1);
    assert(/<text [^>]*font-style="italic"[^>]*>Fine\.<\/text>/.test(svg),
        "Fine 文字应输出斜体样式");

    const fonts: string[] = [];
    const context = recordingCanvasContext();
    context.fillText = () => { fonts.push(context.font); };
    renderLayoutPagesToCanvas(layout, [context]);
    strictEqual(fonts.length, 2);
    assert(fonts[0].startsWith("italic ") && fonts[0].includes('"Times New Roman", serif')
        && !fonts[1].startsWith("italic "), "Canvas 中的 Fine 应保留原有字体并使用斜体，普通文本不受影响");
});

test("SVG 路径把平移与正负缩放烘进最终几何", () => {
    const painter = new SvgPainter();
    painter.drawPath([{ op: "M", x: 0, y: 0 }, { op: "L", x: 1, y: 1 }], { stroke: "#000", strokeWidth: 1 },
        { x: 7, y: 8, scaleX: 4, scaleY: -6 });
    assert(painter.toSvg({ x: 0, y: 0, w: 20, h: 20 }).includes('<path d="M7 8 L11 2"'),
        "SVG paths must bake translation and positive or negative scaling into final geometry");
});

test("Canvas 圆形支持 fill=none，默认圆形仍填充黑色", () => {
    for (const fill of [undefined, "none", "#f00"]) {
        const calls: string[] = [];
        const context = recordingCanvasContext(calls);
        new CanvasPainter(context).drawCircle(5, 5, 4, { fill, stroke: "#000", strokeWidth: 1 });
        strictEqual(countCalls(calls, "fill"), fill === "none" ? 0 : 1);
        strictEqual(countCalls(calls, "stroke"), 1);
        if (fill !== "none") strictEqual(context.fillStyle, fill ?? "#000");
    }
});

test("Canvas 文本、直线、路径和矩形把 none 当作不绘制，而不是沿用上一次的颜色", () => {
    const calls: string[] = [];
    const painter = new CanvasPainter(recordingCanvasContext(calls));
    const path: PathCommand[] = [{ op: "M", x: 0, y: 0 }, { op: "L", x: 5, y: 5 }];
    painter.drawText("visible", 0, 0, { fontSize: 16, fill: "#000" });
    painter.drawText("hidden", 0, 0, { fontSize: 16, fill: "none" });
    painter.drawLine(0, 0, 5, 5, { stroke: "none", fill: "#0f0" });
    painter.drawLine(0, 0, 5, 5, { fill: "none" });
    painter.drawPath(path, { fill: "none", stroke: "#000" });
    painter.drawPath(path, { fill: "#000", stroke: "none" });
    painter.drawRect(0, 0, 10, 10, { fill: "none", stroke: "none" });
    deepStrictEqual(calls.filter(call => /^(fill(Text|Rect)?|stroke(Rect)?)$/.test(call)), ["fillText", "stroke", "fill"]);
});

test("内置新增符号与颤音尾巴在 SVG 和 Canvas 中使用相同的有限矢量图元，不依赖字体", () => {
    for (const [source, paths, lines, circles] of [
        ["$wheel $harmonic", 1, 0, 1],
        ["$tenuto $marcato $staccato $turn $iturn", 4, 2, 0],
        // 颤音每个加号逐截多画一段尾巴
        ["$tr", 1, 0, 0],
        ["$tr+++", 4, 0, 0],
    ] as const) {
        const { svg, calls } = renderBoth(source);
        deepStrictEqual([/<path d=/g, /<line /g, /<circle /g].map(tag => svg.match(tag)?.length ?? 0),
            [paths, lines, circles], source);
        deepStrictEqual(["fill", "stroke", "arc"].map(name => countCalls(calls, name)),
            [paths, lines + circles, circles], source);
        if (circles) assert(/<circle [^>]*fill="none"[^>]*stroke="#000"/.test(svg), "泛音只描边");
        assert(!svg.includes("<text ") && !svg.includes('fill="#fff"') && !calls.includes("fillText"),
            "不依赖字体或白色遮挡");
    }
});

test("高低多八度号的斜体标签、虚线与折钩在 SVG 和 Canvas 中一致", () => {
    for (const shift of [2, -3]) {
        const { commands, svg, calls } = renderBoth(`1@a @br() 2@b @ottava(a,b,${shift})`);
        const text = String(Math.abs(shift) * 7 + 1);
        strictEqual((svg.match(new RegExp(`>${text}</text>`, "g")) ?? []).length, 1);
        strictEqual((svg.match(/font-style="italic"/g) ?? []).length, 1);
        strictEqual((svg.match(/<text /g) ?? []).length, 3);
        strictEqual(countCalls(calls, "fillText"), 3);
        strictEqual((svg.match(/<path d=/g) ?? []).length, 0);
        const lines = commands.filter(command => command.kind === "line").length;
        assert(lines > 1, "八度号仍绘制续行虚线和末端折钩");
        strictEqual((svg.match(/<line /g) ?? []).length, lines);
        strictEqual(countCalls(calls, "stroke"), lines);
    }
});

test("voice connectors use the same finite paths in SVG and Canvas", () => {
    const voices = '@voice({1}, A), @voice({2}, B), @voice({3}, C)';
    for (const connect of ["", "{-}", "[-]", "[-]{-}"]) {
        const { svg, calls } = renderBoth(`@voices(${voices}, connect="${connect}")`);
        strictEqual(svg.includes("<path "), connect !== "", connect);
        strictEqual(calls.includes("bezierCurveTo"), connect !== "", connect);
    }
});

test("分页 SVG 与 Canvas 保持纸张尺寸、内容归属和页面原点", () => {
    const twoPageLayout = layoutOf(`
@page(width=200px, height=80px, top=10px, bottom=10px, left=20px, right=20px) @set(br.gap=5px)
1 @br() 2 @br() 3 @br() 4
`);
    const pages = renderLayoutPagesToSvg(twoPageLayout);
    assert(pages.every(page => page.includes('width="200"') && page.includes('height="80"')),
        "each page SVG must preserve the configured paper size");

    const canvasCalls = recordCanvasPages(twoPageLayout);
    deepStrictEqual(canvasCalls.map(calls => countCalls(calls, "fillText")), [2, 2]);
    assert(canvasCalls[0].includes("translate(0,0)") && canvasCalls[1].includes("translate(0,-80)"),
        "each page Canvas must translate global layout coordinates to its own page origin");
    assert(canvasCalls.every(calls => calls[0] === "save" && calls[1].startsWith("translate(")
        && calls.at(-1) === "restore" && calls.indexOf("fillText") > 1),
        "page Canvas transforms must wrap all drawing and restore the caller context");
});

test("Canvas 后端能执行描边、曲线与文本绘制", () => {
    const canvasCalls = recordCanvasPages(result).flat();
    for (const method of ["stroke", "bezierCurveTo", "fillText"]) assert(canvasCalls.includes(method), method);

    const joins: string[] = [];
    const context = recordingCanvasContext();
    context.strokeRect = () => { joins.push(context.lineJoin); };
    const painter = new CanvasPainter(context);
    painter.drawPath([{ op: "M", x: 0, y: 0 }, { op: "L", x: 5, y: 5 }], { stroke: "#000" });
    painter.drawRect(0, 0, 10, 10, { stroke: "#000" });
    deepStrictEqual(joins, ["miter"], "drawRect stroke must reset lineJoin after drawPath");
});

test("CanvasTextMeasurer 用绘制时的同一份字体串测量", () => {
    const seen: string[] = [];
    let width = 40;
    const context = {
        set font(value: string) { seen.push(value); },
        measureText: () => ({ width }),
    } as unknown as CanvasRenderingContext2D;
    const measurer = new CanvasTextMeasurer(context);
    const style: TextStyle = { fontSize: 20, fontFamily: "Cascadia Mono", fontWeight: "bold", fontStyle: "italic" };

    const metrics = measurer.measureText("abc", style);
    deepStrictEqual(seen, ["italic bold 20px Cascadia Mono"]);
    const drawingContext = recordingCanvasContext();
    new CanvasPainter(drawingContext).drawText("abc", 0, 0, style);
    strictEqual(drawingContext.font, seen[0], "the measurer must select the exact font string CanvasPainter draws with");
    assertNear(metrics.w, 40);
    assertNear(metrics.h, 20);
    assertNear(metrics.baseline, 16);

    measurer.measureText("abc", style);
    assert(seen.length === 1, "repeated measurements of one string must be cached");
    const samples = [["abc", style], ["def", style], ["abc", { ...style, fontSize: 30 }],
        ["abc", { ...style, fontFamily: "serif" }], ["abc", { ...style, fontWeight: "normal" }],
        ["abc", { ...style, fontStyle: "normal" }]] as const;
    const widths = () => samples.map(([text, style]) => measurer.measureText(text, style).w);
    widths();
    strictEqual(seen.length, samples.length, "text, size, family, weight and slant must have separate cache entries");
    width = 60;
    deepStrictEqual(widths(), Array(samples.length).fill(40), "cached widths remain until invalidated");
    measurer.clearCache();
    deepStrictEqual(widths(), Array(samples.length).fill(60), "clear must refresh every cached width");
    width = 0;
    measurer.clearCache();
    assert(measurer.measureText("abc", style).w === 5, "refreshed widths retain the minimum width clamp");
});

test("CanvasTextMeasurer 超出容量时淘汰最久未用的宽度", () => {
    const measured: string[] = [];
    const context = {
        font: "",
        measureText: (text: string) => (measured.push(text), { width: 40 }),
    } as unknown as CanvasRenderingContext2D;
    const measurer = new CanvasTextMeasurer(context, 2);
    for (const text of ["a", "b", "a", "c", "a", "b"]) measurer.measureText(text, { fontSize: 20 });
    deepStrictEqual(measured, ["a", "b", "c", "b"],
        "a cache hit must refresh recency, so inserting c evicts b and keeps a");
});

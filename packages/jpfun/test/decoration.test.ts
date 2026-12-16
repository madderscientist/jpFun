import { test } from "node:test";
import { deepStrictEqual } from "node:assert/strict";
import { DIV_ADDON_KEY, divLineWidth } from "../src/functions/div/index.js";
import { GraceTemporal } from "../src/functions/grace/index.js";
import { sizeOf } from "../src/functions/temporal.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { getLayoutBounds, reserveHost } from "../src/layout/host.js";
import type { LayoutHost } from "../src/layout/types.js";
import { assert, compileValid, layoutContext, lower, nearly, recordCommands } from "./helpers.js";

function octaveGeometry(layout: DocumentLayoutResult) {
    const commands = recordCommands(layout);
    const number = commands.find(command => command.kind === "text" && command.text === "1");
    assert(number?.kind === "text", "the lower-octave host must paint its number");
    const dots = commands.filter(command => command.kind === "circle").filter(dot => nearly(dot.cx, number.x));
    const lines = commands.filter(command => command.kind === "rect").filter(line => line.x < number.x && line.x + line.w > number.x);
    assert(dots.length > 0, "the lower-octave host must paint its dots");
    return { dots, lines, size: number.style.fontSize, top: dots[0].cy - dots[0].r - number.y };
}

/** 在首个可见节点的 prepareLayout 之后追加测试装饰 */
function decorate(source: string, extend: (host: LayoutHost) => void) {
    const lowered = lower(source);
    const node = lowered.columns[0][0];
    assert(node.visual, "the host must be visual");
    const prepare = node.prepareLayout!;
    node.prepareLayout = (host, context) => {
        prepare.call(node, host, context);
        extend(host);
    };
    return { lowered, node };
}

const TEXT_HOST = '@text("1", size=22px)';

test("above 和 below 由内向外排列，纯留白不进入内容边界", () => {
    const positions: number[] = [];
    const { lowered, node } = decorate(TEXT_HOST, host => {
        host.decorations.push(
            { above: { order: 100, gap: 1, height: 4, place: y => positions.push(y) }, paint() {} },
            { above: { order: 0, gap: 2, height: 3, place: y => positions.push(y) }, paint() {} },
            { below: { order: 0, gap: 1, height: 3, place: y => positions.push(y) }, paint() {} },
        );
        reserveHost(host, { top: 30, bottom: 40 });
    });
    const host = layoutDocument(lowered, layoutContext).hostOf(node)!;
    deepStrictEqual(positions, [-5, -10, 23]);
    const content = getLayoutBounds(host, true);
    const occupied = getLayoutBounds(host);
    const axis = host.box.y + host.box.visualAxis;
    assert(nearly(content.y, host.box.y - 10) && nearly(content.h, 36), "only painted slots extend content");
    assert(nearly(occupied.y, axis - 30) && nearly(occupied.y + occupied.h, axis + 40), "both sides reach the reserved distance from the axis");
    positions.length = 0;
    const again = layoutDocument(lowered, layoutContext).hostOf(node)!;
    deepStrictEqual(positions, [-5, -10, 23]);
    deepStrictEqual(getLayoutBounds(again), occupied);
});

test("一列上八度点只有一个 above 装饰，数字端口仍以正文为基准", () => {
    const { layout } = compileValid("1''/ 2,,/");
    const [upper, lower] = layout.hosts;
    assert(upper.decorations.filter(decoration => decoration.above).length === 1, "upper dots share one decoration");
    assert(lower.decorations.filter(decoration => decoration.below).length === 2, "lower dots follow div");
    assert(upper.ports["shoulder"].y === 0, "the shoulder stays at the number's top");
    assert(getLayoutBounds(upper, true).y < upper.box.y, "content bounds include upper dots");
});

test("无减时线的下八度点贴近数字，有减时线时保留避让间距", () => {
    for (const size of [10, 22, 40]) {
        for (const count of [1, 3]) {
            const note = `1${",".repeat(count)}`;
            const firstDotTops: number[] = [];
            for (let level = 0; level < 3; level++) {
                const { layout } = compileValid(note + "/".repeat(level), { variables: { fontsize: size } });
                const { dots, lines, top } = octaveGeometry(layout);
                const host = layout.hosts[0];
                assert(dots.length === count && lines.length === level, "all octave dots and div levels must be painted");
                firstDotTops.push(top);
                if (level === 0) assert(nearly(top, size * 0.12), "unlined dots must sit close to the number baseline");
                else assert(nearly(dots[0].cy - dots[0].r - (lines.at(-1)!.y + lines.at(-1)!.h), size * 0.08),
                    "octave dots must retain their gap below the last div stroke");
                for (let dot = 1; dot < dots.length; dot++) {
                    assert(nearly(dots[dot].cy - dots[dot - 1].cy, size * 0.23), "octave dot spacing must stay unchanged");
                }
                const lastDot = dots.at(-1)!;
                assert(nearly(host.box.y + host.box.h, lastDot.cy + lastDot.r), "the note box must end at its last dot");
            }
            assert(nearly(firstDotTops[1] - firstDotTops[0], size * 0.08 + divLineWidth(size)),
                "the first div line must visibly move lower-octave dots away from the number");
            assert(nearly(firstDotTops[2] - firstDotTops[1], size * 0.14), "each extra div level must reserve one line gap");
        }
    }
});

test("显式音符、零层减时与折叠宿主使用相同的下八度点间距", () => {
    for (const source of ["C3", '@note("1,")', "@div({1,}, 0)", "@up({1,}, 3)", "2>{1,}"]) {
        for (const suffix of ["", "/"]) {
            const { top, size } = octaveGeometry(compileValid(source + suffix).layout);
            const expected = suffix ? size * 0.2 + divLineWidth(size) : size * 0.12;
            assert(nearly(top, expected), `${source + suffix}: lower-octave spacing must match a plain note`);
        }
    }
});

test("八度点只跟随实际 decoration，不依赖 div 语义，重复布局不累积", () => {
    const lowered = lower("1,/");
    const node = lowered.columns[0][0];
    assert(node.visual, "the note must be visual");
    const original = octaveGeometry(compileValid("1,").layout).top;
    const context = { ...layoutContext, decorationHandlers: new Map(layoutContext.decorationHandlers) };
    for (const space of [null, { gap: 2, height: 5 }, { gap: 3, height: 9 }]) {
        context.decorationHandlers.set(DIV_ADDON_KEY, () => space ? { below: { order: 50, ...space }, paint() {} } : null);
        for (let pass = 0; pass < 2; pass++) {
            const { top } = octaveGeometry(layoutDocument(lowered, context));
            assert(node.addon?.[DIV_ADDON_KEY] === 1, "div semantics must remain unchanged");
            assert(nearly(top - original, space ? space.gap + space.height : 0),
                "only the actual decoration gap and height may move octave dots");
        }
    }
});

test("宿主可以提供下方装饰起点，上方排列与主体绘制位置不变", () => {
    const positions: number[] = [];
    const { lowered, node } = decorate(TEXT_HOST, host => {
        host.ports["decoration.below"] = { x: host.box.anchor, y: 18 };
        host.decorations.push(
            { above: { order: 0, gap: 1, height: 2, place: y => positions.push(y) }, paint() {} },
            { below: { order: 0, gap: 2, height: 3, place: y => positions.push(y) }, paint() {} },
        );
    });
    for (let pass = 0; pass < 2; pass++) {
        positions.length = 0;
        const layout = layoutDocument(lowered, layoutContext);
        const host = layout.hostOf(node)!;
        const commands = recordCommands(layout);
        deepStrictEqual(positions, [-3, 20]);
        const number = commands.find(command => command.kind === "text");
        assert(number?.kind === "text" && nearly(number.y - host.box.y, sizeOf(node) * 0.8),
            "the decoration origin must not shift the number baseline");
    }
});

test("纯留白是到视觉轴的最小距离：始终包围完整内容，不受下方装饰起点影响", () => {
    for (const source of ["1", "1,", "1/", "1,/"]) {
        let reach = 0;
        const { lowered, node } = decorate(source, host => {
            if (reach) reserveHost(host, { bottom: reach });
        });
        const plain = layoutDocument(lowered, layoutContext).hostOf(node)!;
        const content = getLayoutBounds(plain, true);
        const occupied = getLayoutBounds(plain);
        for (reach of [1, 60]) for (let pass = 0; pass < 2; pass++) {
            const host = layoutDocument(lowered, layoutContext).hostOf(node)!;
            const bottom = Math.max(occupied.y + occupied.h, host.box.y + host.box.visualAxis + reach);
            deepStrictEqual(getLayoutBounds(host, true), content, "pure spacing must not change content");
            const bounds = getLayoutBounds(host);
            assert(nearly(bounds.y, occupied.y) && nearly(bounds.y + bounds.h, bottom), `${source}: reserve ${reach} reaches max(content, axis + reach)`);
        }
    }
});

test("下方装饰保留负 gap 的既有占高，不能额外补回正文高度", () => {
    const { lowered, node } = decorate(TEXT_HOST, host => {
        host.decorations.push({ below: { order: 0, gap: -2, height: 1 }, paint() {} });
    });
    const host = layoutDocument(lowered, layoutContext).hostOf(node)!;
    assert(nearly(host.box.h, 21) && nearly(getLayoutBounds(host).h, 21), "negative gaps preserve legacy height");
    // 负 gap 退回的游标不能吞掉前一个装饰的下沿
    const positions: number[] = [];
    const stacked = decorate(TEXT_HOST, host => {
        host.decorations.push(
            { below: { order: 0, gap: 0, height: 10, place: y => positions.push(y) }, paint() {} },
            { below: { order: 1, gap: -8, height: 1, place: y => positions.push(y) }, paint() {} },
        );
    });
    deepStrictEqual(positions, []);
    const overlapped = layoutDocument(stacked.lowered, layoutContext).hostOf(stacked.node)!;
    deepStrictEqual(positions, [22, 24]);
    assert(nearly(overlapped.box.h, 32), "the box must keep the lowest placed decoration");
});

test("上下装饰独立排序，但绘制仍保留注册顺序", () => {
    const order: string[] = [];
    const positions: [string, number][] = [];
    const { lowered, node } = decorate(TEXT_HOST, host => {
        host.decorations.push(
            {
                above: { order: 100, height: 2, place: y => positions.push(["first.above", y]) },
                below: { order: 0, height: 3, place: y => positions.push(["first.below", y]) },
                paint() { order.push("first"); },
            },
            {
                above: { order: 0, height: 4, place: y => positions.push(["second.above", y]) },
                below: { order: 100, height: 5, place: y => positions.push(["second.below", y]) },
                paint() { order.push("second"); },
            },
        );
    });
    const result = layoutDocument(lowered, layoutContext);
    deepStrictEqual(positions, [["second.above", -4], ["first.above", -6], ["first.below", 22], ["second.below", 25]]);
    assert(nearly(getLayoutBounds(result.hostOf(node)!).h, 36), "both sides reserve their complete extent");
    recordCommands(result);
    deepStrictEqual(order, ["first", "second"]);
});

test("上方负间距越过正文时，两侧仍独立排列并保留各自边界", () => {
    for (const [gap, height] of [[0, 3], [-20, 1]] as const) {
        const positions: number[] = [];
        const { lowered, node } = decorate(TEXT_HOST, host => {
            host.decorations.push(
                { above: { order: 0, gap: -30, height: 4, place: y => positions.push(y) }, paint() {} },
                { below: { order: 0, gap, height, place: y => positions.push(y) }, paint() {} },
            );
        });
        const host = layoutDocument(lowered, layoutContext).hostOf(node)!;
        deepStrictEqual(positions, [26, 22 + gap]);
        assert(nearly(getLayoutBounds(host).h, 30), "occupied bounds contain both sides");
        assert(nearly(host.box.h, 30), "negative below gaps retain cursor height unless above content extends it");
    }
});
test("倚音钩线使用内容下沿，不包含下方纯留白", () => {
    for (const source of ["2>1", "1<2"]) {
        const lowered = lower(source);
        const node = lowered.columns[0][0];
        assert(node instanceof GraceTemporal, "the composite must be a grace note");
        const grace = node.graces[0];
        const prepare = grace.prepareLayout!;
        grace.prepareLayout = (host, context) => {
            prepare.call(grace, host, context);
            host.decorations.push(
                { above: { order: 0, height: 8 }, paint() {} },
            );
            reserveHost(host, { bottom: 40 });
        };
        const result = layoutDocument(lowered, layoutContext);
        const host = result.hostOf(grace)!;
        const content = getLayoutBounds(host, true);
        const occupied = getLayoutBounds(host);
        const hook = recordCommands(result).find(command => command.kind === "path");
        assert(hook?.kind === "path", "the grace hook must be drawn");
        const start = hook.commands[0];
        assert(start.op === "M", "the hook starts with a move");
        assert(nearly(content.y + content.h, host.box.y + host.box.h), "content bottom is the box bottom");
        assert(nearly(start.y, content.y + content.h), "the hook uses the content bottom");
        assert(nearly(occupied.y + occupied.h, host.box.y + host.box.visualAxis + 40) && start.y < occupied.y + occupied.h - 1, "pure spacing stays outside the hook");
    }
});

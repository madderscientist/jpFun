import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { sizeOf } from "../src/functions/temporal.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { assert, assertNear, axisY, compileValid, expectLayoutError, layoutContext, nearly } from "./helpers.js";

const frames = (layout: DocumentLayoutResult) =>
    layout.attachments.filter(item => item.layer === "background").map(item => item.regions[0]);

function foreground(layout: DocumentLayoutResult) {
    const item = layout.attachments.find(item => item.layer === "foreground" && item.regions.length);
    assert(item, "需生成前景附件");
    return item.regions;
}

test("box 的上下留白在 up 和 down 内参与成员间距", () => {
    for (const side of ["up", "down"]) {
        for (const content of [
            "3", "3''/", "@box(3,padding=4px,stroke=2px)", "@arp(@up(3,5))",
            "@arp(@box(@up(3,5),padding=4px,stroke=2px))", "{2}>3", "{2}>@box(3,padding=4px,stroke=2px)",
        ]) {
            const source = `@${side}(1,@box(${content},padding=10px,stroke=2px))`;
            const { layout, lowering } = compileValid(source);
            const node = lowering.timeOrder.find(node => node.visual && node.ast.sourceSpan.start === source.indexOf("1,"));
            const host = node && layout.hostOf(node);
            const frame = frames(layout).at(-1);
            assert(host && frame, source);
            const gap = sizeOf(node) * 0.12;
            assert(side === "up"
                ? frame.y + frame.h <= host.box.y - gap + 1e-6
                : frame.y >= host.box.y + host.box.h + gap - 1e-6, source);
        }
    }
});

test("范围框只扩外围占用，不改变跨轨内容的内部间距", () => {
    const axes = (layout: DocumentLayoutResult) => layout.hosts.map(axisY);
    const before = axes(compileValid("@box(@stack(1,2),padding=0px,stroke=0px)").layout);
    const { layout: padded } = compileValid("@box(@stack(1,2),padding=10px,stroke=2px)");
    const after = axes(padded);
    assertNear(after[1] - after[0], before[1] - before[0], "padding must not expand the internal track gap");
    assertNear(after[0] - before[0], 11, "the upper perimeter must reserve padding and half the stroke");
    assert(padded.attachments[0].regions[0].y >= 0, "the frame must be included in line placement");
});

test("歌词避让内层范围框，但仍能作为外层框的内容", () => {
    for (const content of ["{1 2}", "@stack(1,2)", "1"]) {
        const { layout } = compileValid(`@voice(@box(${content},padding=20px,stroke=2px),,ha ha)`);
        const [frame] = frames(layout);
        const lyrics = foreground(layout);
        assert(lyrics[0].y > frame.y + frame.h, `lyrics must stay outside ${content}`);
        assert(lyrics.slice(1).every((right, index) => {
            const left = lyrics[index];
            return left.x + left.w <= right.x || right.x + right.w <= left.x
                || left.y + left.h <= right.y || right.y + right.h <= left.y;
        }), "lyric rows must not overlap");
    }
    const { layout } = compileValid("@box(@voice({1 2},,ha ha),padding=20px,stroke=2px)");
    const [frame] = frames(layout);
    const [lyrics] = foreground(layout);
    assert(frame.y + frame.h > lyrics.y + lyrics.h, "lyrics declared inside stay inside");
});

test("只有关系或一个主体加关系的框保留完整范围和布局占用", () => {
    for (const content of ["@tie(a,b,height=60px)", "{3 @tie(a,b,height=60px)}"]) {
        const box = (insets: string) => compileValid(`1@a 2@b @box(${content},${insets})`).layout;
        const layout = box("padding=10px,stroke=2px");
        const [frame] = frames(layout);
        const [tie] = foreground(layout);
        assert(frame.y >= -1e-6, "relationship padding must reserve space above the line");
        assertNear(tie.y - frame.y, 11, content);
        assertNear(tie.y - foreground(box("padding=0px,stroke=0px"))[0].y, 11, content);
    }
});

test("带跨轨关系的范围框按关系轨道归属稳定占位", () => {
    const [frame] = frames(compileValid(`
@stack(1@a,4@b)
@box({2 3 @tie(a,b,height=60px)},padding=10px,stroke=2px)
`).layout);
    assert(frame.y >= -1e-6, "the relation's upper track must own the upper perimeter");
});

test("box 的后置平移不被占用重排抵消，也不移动邻轨", () => {
    const neighbor = (layout: DocumentLayoutResult) => layout.hosts.find(({ node }) => "name" in node.ast && node.ast.name === "3")!.box.y;
    const regions = (layout: DocumentLayoutResult) => layout.attachments.map(item => item.regions);
    for (const content of ["1", "{1 2}", "@up(1,2)", "{2}>1"]) {
        const shifted = (dy: number) => compileValid(`@stack(@adjust(@box(${content},padding=10px,stroke=2px),dy=${dy}px),3)`);
        const baseline = shifted(0).layout;
        for (const dy of [-15, 15]) {
            const { layout, lowering } = shifted(dy);
            assertNear(frames(layout)[0].y - frames(baseline)[0].y, dy, content);
            assertNear(neighbor(layout), neighbor(baseline), content);
            deepStrictEqual(regions(layoutDocument(lowering, layoutContext)), regions(layout), content);
        }
    }
});

test("各轨的多行歌词排在本轨内容与框之下，下方的轨让出空间", () => {
    const { layout } = compileValid(
        '@stack(@voice(@box({1 2},padding=4px),Lead,"la la",Row="ho ho"),@voice(@box({3 4},padding=15px),,"la la","ho ho"))',
    );
    const [lower, upper] = frames(layout);
    const [above, below] = layout.attachments.filter(item => item.kind === "lyrics")
        .sort((left, right) => left.regions[0].y - right.regions[0].y).map(item => item.regions);
    deepStrictEqual([above.length, below.length], [4, 5], "the row name follows the voice name");
    for (const [first, second, third, fourth] of [above, below]) {
        assert(nearly(first.y, second.y) && nearly(third.y, fourth.y), "words of a row share a baseline");
        assert(third.y > first.y, "lyric rows keep their order");
    }
    assert(above.every(region => region.y >= upper.y + upper.h && region.y + region.h <= lower.y), "upper lyrics sit between the rows");
    assert(below.every(region => region.y >= lower.y + lower.h), "lower lyrics sit below their frame");
});

test("歌词不把 voice 作用域外的框当成自己的避让对象", () => {
    const gap = (first: string) => {
        const { layout } = compileValid(`${first} @voice(2,Lead,la)`);
        return foreground(layout)[0].y - layout.hosts.at(-1)!.box.y;
    };
    assertNear(gap("@box(1,padding=40px)"), gap("1"));
});

test("只有跨行关系的框仍报告自己的跨行错误", () => {
    const source = '1@a @br() 2@b @box(@tie(a,b),padding=4px)';
    const error = expectLayoutError(source, "E_BOX_CROSS_LINE");
    assert(source.slice(error.span.start, error.span.end).startsWith("@box"), "the error points to the enclosing box");
});

test("子域成员分别微调时，外层位移仍只作用一次且不移动邻轨", () => {
    const graces = `{@adjust(@box(1/,padding=3px),dx=3px,dy=-7px) @adjust(@box(2/,padding=6px),dx=-2px,dy=9px)}>3`;
    const baseline = compileValid(`@stack(${graces},4)`).layout;
    const shifted = compileValid(`@stack(@adjust(${graces},dx=13px,dy=17px),4)`).layout;
    const before = frames(baseline);
    const after = frames(shifted);
    strictEqual(before.length, 2);
    before.forEach((frame, i) => {
        assertNear(after[i].x - frame.x, 13);
        assertNear(after[i].y - frame.y, 17);
    });
    assertNear(shifted.hosts.at(-1)!.box.y, baseline.hosts.at(-1)!.box.y, "the other track stays fixed");
});

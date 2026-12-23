import assert from "node:assert/strict";
import { test } from "node:test";
import { compileScore, paintLayout, RecordingPainter } from "jpfun";
import { createPreviewNavigationMap, playbackRegionAt, previewHitAt, sourceTargetAt } from "@jpfun/editor-tools/navigation";

function preview(source) {
    const compiled = compileScore(source);
    const navigation = createPreviewNavigationMap(compiled);
    function hitCenter({ x, y, w, h }, expected) {
        const hit = previewHitAt(navigation, x + w / 2, y + h / 2, 0);
        assert.ok(hit, source);
        const { start, end } = hit.target.span;
        assert.equal(source.slice(start, end), expected, source);
        return hit;
    }
    return { ...compiled, navigation, hitCenter };
}

test("上八度点迁入 decoration 后仍命中所属音符", () => {
    for (const source of ["1'''", "@up(1,3''')", "{2'''}>1"]) {
        const { layout, navigation, diagnostics } = preview(source);
        assert.deepEqual(diagnostics, [], source);
        const painter = new RecordingPainter();
        paintLayout(layout, painter);
        const dots = painter.commands.filter(command => command.kind === "circle");
        assert.equal(dots.length, 3, source);
        for (const { cx, cy } of dots) {
            const hit = previewHitAt(navigation, cx, cy, 0);
            assert.equal(hit?.target.kind, "object");
            assert.ok(source.slice(hit.target.span.start, hit.target.span.end).includes("'''"));
        }
    }
});

test("休止普通主体覆盖整条图形的命中和起播，隐藏边界不打断游标", () => {
    const { layout, navigation, diagnostics } = preview("@meter(4,4) | @rest(3) |");
    assert.deepEqual(diagnostics, []);
    const rest = layout.hosts.find(host => host.node.ast.callName === "rest");
    for (const ratio of [0.1, 0.5, 0.9]) {
        const hit = previewHitAt(navigation, rest.box.x + rest.box.w * ratio, rest.box.y + rest.box.visualAxis, 0);
        assert.equal(hit.target.kind, "object");
        assert.deepEqual(hit.target.span, rest.node.ast.sourceSpan);
        assert.equal(hit.target.scoreTime, 0);
    }
    const region = playbackRegionAt(navigation, 1);
    assert.deepEqual(playbackRegionAt(navigation, 5), region);
    assert.deepEqual(playbackRegionAt(navigation, 9), region);
});

test("点击页码跳回实际启用编号的 @page", () => {
    const declaration = '@page(numbering="1/1")';
    for (const [source, count] of [
        [`${declaration} @page(left=12px) 1`, 2],
        [`${declaration} @page(numbering="") 1`, 1],
        [`@stack({1 @page(left=12px) 2},{3 ${declaration} 4}) @page() 5`, 1],
    ]) {
        const { layout, hitCenter } = preview(source);
        const { regions } = layout.attachments.find(a => a.kind === "page-number");
        assert.equal(regions.length, count, source);
        for (const region of regions) assert.equal(hitCenter(region, declaration).target.kind, "attachment");
    }
});

test("点击谱面歌词或源码歌词精确定位到对应词元，而非整个 voice", () => {
    for (const [source, expectedTexts] of [
        [`N(主唱): 1 2 3 4\nL(领): {forever@@} friend`, ["{forever@@}", "friend"]],
        [`@voice({1 2 3 4}, 主唱, "{forever@@} friend", 领="la")`, ["{forever@@}", "friend", "la"]],
        ['N: 1 2\nL: "\\u0061 b"', ["\\u0061", "b"]],
        ['N: 1 2 3\nL: "\\u0061 b \\uZZZZ"', ["\\u0061", "b", "\\uZZZZ"]],
        ['N: 1 2\nL: "\\U0061 b"', ["\\U0061", "b"]],
    ]) {
        const { layout, navigation, hitCenter } = preview(source);
        const regions = layout.attachments[0].regions.slice(0, expectedTexts.length);
        assert.equal(regions.length, expectedTexts.length);
        for (const [i, region] of regions.entries()) {
            const hit = hitCenter(region, expectedTexts[i]);
            assert.deepEqual(hit.region, region);
            assert.deepEqual(sourceTargetAt(navigation, hit.target.span.start)?.regions, [region]);
        }
    }
});

test("括号连音线预览命中整个括号区间，源码导航精确绑定各对起止括号而不误中内部空白", () => {
    const { layout, diagnostics, navigation, hitCenter } = preview("(1 (2) 3)");
    assert.deepEqual(diagnostics, []);
    const ties = layout.attachments.filter(a => a.kind === "tie");
    assert.equal(ties.length, 2);
    for (const [tie, expected, open, close] of [[ties[0], "(1 (2)", 0, 5], [ties[1], "(2) 3)", 3, 8]]) {
        assert.equal(hitCenter(tie.regions[0], expected).target.kind, "attachment");
        assert.deepEqual(sourceTargetAt(navigation, open)?.regions, tie.regions);
        assert.deepEqual(sourceTargetAt(navigation, close)?.regions, tie.regions);
    }
    for (const space of [2, 6]) assert.equal(sourceTargetAt(navigation, space), null);
});

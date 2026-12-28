import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { ASTFunctionNode } from "../src/functions/ASTtypes.js";
import { WarningDiagnostic } from "../src/diagnostic.js";
import { sizeOf } from "../src/functions/temporal.js";
import { TextNode } from "../src/functions/text/index.js";
import { analyzeScoreSyntax } from "../src/pipeline.js";
import { parseString, quoteSourceString } from "../src/parser/parse-utils/string-utils.js";
import {
    assert, assertNear, commandsOfKind, compileValid, expectCompileError, expectDiagnostics,
    layoutOf, nearly, parse, recordCommands,
} from "./helpers.js";

/** 只写一个 @text 时它就是唯一的可见对象 */
function textBox(source: string) {
    const hosts = layoutOf(source).hosts;
    strictEqual(hosts.length, 1, source);
    return { box: hosts[0].box, size: sizeOf(hosts[0].node) };
}

test("文本盒子按最长行、行高倍数与首字符锚点测量", () => {
    for (const [source, width, height] of [
        ['@text("进入")', 2, 1],
        ['@text("上行\n下面这行更长")', 6, 2.25],
        ['@text("上行\n下行", lineheight=2)', 2, 3],
    ] as const) {
        const { box, size } = textBox(source);
        assert(nearly(box.w, size * width) && nearly(box.h, size * height), `${source}: measured dimensions`);
        assertNear(box.anchor, size / 2, `${source}: first character anchor`);
        assertNear(box.visualAxis, box.h / 2, `${source}: block center axis`);
    }
});

test("每行单独绘制且左对齐", () => {
    const commands = commandsOfKind(`@text("上行\n下行")`, "text");
    deepStrictEqual(commands.map(command => command.text), ["上行", "下行"]);
    const [first, second] = commands;
    assertNear(first.x, second.x, "lines must be left aligned");
    assertNear(second.y - first.y, first.style.fontSize * 1.25, "baseline distance must be the line advance");
});

test("括号内的换行不打断 N: 声部语法糖", () => {
    // 换行属于 @text 这一个语法节点，voice 的断行判定看不见它
    const content = parse(`N: 1 2 @text("上行\n下行") 3`).content;
    assert(content.length === 1 && content[0] instanceof ASTFunctionNode && content[0].callName === "voice",
        "the whole line must stay in one voice");
});

function alignedRows(firstLine: string, align: "center" | "right") {
    const layout = layoutOf(`@text("${firstLine}\n下面这行更长", align=${align})`);
    const { box } = layout.hosts[0];
    const [first, second] = recordCommands(layout);
    assert(first?.kind === "text" && second?.kind === "text", "每行应各有一条绘制命令");
    for (const line of [first, second]) {
        strictEqual(line.style.textAlign, align);
        assertNear(line.x, box.x + (align === "center" ? box.w / 2 : box.w), align);
    }
    assertNear(first.x, second.x, align);
    return { box, size: first.style.fontSize };
}

test("align=center 时锚点与各行都取整块中心", () => {
    const { box } = alignedRows("上行", "center");
    assertNear(box.anchor, box.w / 2);
});

test("align=right 时锚点取末字符中心，各行取整块右缘；align 只接受 left、center 和 right", () => {
    expectCompileError(`@text("上行", align=middle)`, "E_TEXT_INVALID_ALIGN");
    const { box, size } = alignedRows("短", "right");
    assert(box.anchor < box.w && box.anchor > box.w - size);
});

test("双引号语法糖等价于 @text，逗号、括号和换行都属于文本", () => {
    deepStrictEqual(textBox(`"进入"`).box, textBox(`@text("进入")`).box);
    deepStrictEqual(commandsOfKind(`"a,b)c\n第二行"`, "text").map(command => command.text), ["a,b)c", "第二行"]);
});

test("双引号、显式调用和别名都交给注册的 text 解析", context => {
    class MyText extends TextNode {
        static override def = { ...TextNode.def, name: ["text", "mytext"] };
    }
    const parse = context.mock.method(MyText, "parse");
    const { ast } = compileValid('"进入" @text(进入) @mytext(进入)', { functions: [MyText] });
    deepStrictEqual(parse.mock.calls.map(c => c.arguments[1].typed), [true, false, false]);
    assert(ast.content.every(node => node instanceof MyText && node.callName === "text"));
});

test("字符串在编码层仅解码 \\\"、\\\\ 与 \\uXXXX 且只解码一次，其余 \\X 原样保留给下游函数", () => {
    for (const [literal, expected] of [
        [String.raw`"说\"你好\""`, `说"你好"`],
        [String.raw`"\uE050"`, "\uE050"],
        [String.raw`"\uD834\uDD1E"`, "\uD834\uDD1E"],
        [String.raw`"\\uE050"`, String.raw`\uE050`],
        [String.raw`"\u005CuE050"`, String.raw`\uE050`],
    ]) {
        for (const source of [literal, `@text(${literal})`]) {
            const commands = commandsOfKind(compileValid(source).layout, "text");
            strictEqual(commands.map(command => command.text).join("\n"), expected, source);
        }
    }
    const music = commandsOfKind(String.raw`@text("\uE050", font="\u0042ravura")`, "text")[0];
    assert(music.text === "\uE050" && music.style.fontFamily === "Bravura", "music glyph and font must reach the painter");
    strictEqual(parseString(String.raw`\uE050`), "\uE050");
    const escapes = String.raw`\n\t\q`;
    for (const source of [escapes, `"${escapes}"`]) strictEqual(parseString(source), escapes);
});

const tokensOf = (source: string, kind: string) => analyzeScoreSyntax(source).syntax.tokens
    .filter(token => token.kind === kind).map(token => source.slice(token.span.start, token.span.end));

test("非法 Unicode 转义始终警告，且不打断词法分析", () => {
    for (const escape of [String.raw`\u123`, String.raw`\u12G4`, String.raw`\u{E050}`]) {
        const decoded = parseString(`"${escape}"`);
        assert(decoded instanceof WarningDiagnostic, "decoder must return a warning, not throw");
        for (const source of [
            `1\r\n  @text("\\u0041${escape}")`,
            `1\r\n  "${escape}"`,
            `N(  "${escape}"  ): 1`,
            `N: 1\nL: "${escape}"`,
        ]) {
            for (const prefix of ["", "@set(strict=true) "]) {
                const input = prefix + source;
                const [warning] = expectDiagnostics(input, "W_STRING_INVALID_UNICODE_ESCAPE").diagnostics;
                assert(warning instanceof WarningDiagnostic, input);
                const start = input.indexOf(escape);
                deepStrictEqual(warning.span, { start, end: start + Math.min(escape.length, 6) }, input);
                assert(tokensOf(`${input}\n2`, "atom").includes("2"), input);
            }
        }
    }
    const texts = commandsOfKind(String.raw`@text("\u0041\u12G4")`, "text");
    deepStrictEqual(texts.map(command => command.text), [String.raw`\u0041\u12G4`], "failed strings stay unchanged");
});

const serialize = (source: string) => parse(source).content[0].toString(source);

test("文本源码往返保留换行、制表符和字体字符串", () => {
    for (const value of [
        "上行\n下行", "a\tb", '"Font Name", sans-serif', 'a\\b/"c"',
        "\uE050\uD834\uDD1E \\uE050",
    ]) {
        const quoted = quoteSourceString(value);
        const commands = commandsOfKind(serialize(`@text(${quoted}, font=${quoted})`), "text");
        strictEqual(commands.map(command => command.text).join("\n"), value);
        assert(commands.every(command => command.style.fontFamily === value), quoted);

        const page = serialize(`@page(numbering=${quoted}, font=${quoted})`);
        const { config } = layoutOf(page).pages[0];
        strictEqual(config.numberingFont, value);
        strictEqual(config.numbering, value);

        const set = serialize(`@set(font=${quoted})`);
        strictEqual(commandsOfKind(`${set} @text(Label)`, "text")[0].style.fontFamily, value);
    }
});

test("语法糖着色为字符串并覆盖两侧引号，引号未配对时不去糖也不抛出", () => {
    deepStrictEqual(tokensOf(`1 "渐强"`, "string"), [`"渐强"`]);
    deepStrictEqual(tokensOf(`"没闭合 1 2`, "string"), []);
    strictEqual(layoutOf(`"没闭合 1 2`).hosts.length, 2);
});

function richText(source: string) {
    const commands = recordCommands(source);
    const texts = commands.filter(command => command.kind === "text");
    const lines = commands.filter(command => command.kind === "rect");
    const styles = texts.map(({ text, style }) => [text, style.fontWeight ?? "normal", style.fontStyle ?? "normal"]);
    return { texts, lines, styles };
}

test("Markdown 粗体、斜体、下划线、上标及组合样式测量与绘制", () => {
    // Markdown 标记本身不应计入盒子宽度或偏移首字符锚点
    deepStrictEqual(textBox(`"**_*进入*_**"`).box, textBox(`"进入"`).box);

    const { texts, lines, styles } = richText(`"普通 *斜体* **粗体** ***粗斜*** _下划线_ C^7^"`);
    deepStrictEqual(styles, [
        ["普通 ", "normal", "normal"],
        ["斜体", "normal", "italic"],
        [" ", "normal", "normal"],
        ["粗体", "bold", "normal"],
        [" ", "normal", "normal"],
        ["粗斜", "bold", "italic"],
        [" ", "normal", "normal"],
        ["下划线", "normal", "normal"],
        [" C", "normal", "normal"],
        ["7", "normal", "normal"],
    ]);
    const baseText = texts[0];
    const supText = texts.at(-1)!;
    assert(nearly(supText.style.fontSize, baseText.style.fontSize * 0.7)
        && nearly(supText.y, baseText.y - baseText.style.fontSize * 0.35), "superscript must shrink and rise");
    strictEqual(lines.length, 1);
    assert(lines[0].y + lines[0].h / 2 > baseText.y && lines[0].h > 0, "underline must sit below baseline");

    const { texts: [supGlyph], lines: [supUnderline] } = richText(`"_^7^_"`);
    assertNear(supUnderline.y + supUnderline.h / 2, supGlyph.y + supGlyph.style.fontSize * 0.12,
        "superscript underline must follow the superscript baseline and size");
});

test("连续下划线跨多段样式时合并为单条线段，未闭合标记持续生效且支持转义", () => {
    strictEqual(commandsOfKind(`"_普通 **粗体** 普通_"`, "rect").length, 1);

    // 未闭合时状态机将样式保持到末尾（含跨行）
    deepStrictEqual(richText(`"*第一行\n**第二行"`).styles, [
        ["第一行", "normal", "italic"],
        ["第二行", "bold", "italic"],
    ]);

    const escaped = String.raw`\*字面星号\* \_下划线\_ \^上标\^ a\\b`;
    const expected = String.raw`*字面星号* _下划线_ ^上标^ a\b`;
    for (const source of [`"${escaped}"`, `@text("${escaped}")`, `@text(${escaped})`]) {
        const { texts, lines } = richText(source);
        strictEqual(texts.map(t => t.text).join(""), expected, source);
        assert(texts.every(t => !t.style.fontWeight && !t.style.fontStyle), source);
        strictEqual(lines.length, 0, source);
        strictEqual(commandsOfKind(serialize(source), "text").map(t => t.text).join(""), expected, source);
    }

    // 字面反斜杠后紧接斜体开关：\\\\* 经编码层与富文本层后产出字面 \ 并开启斜体
    const slashItalic = commandsOfKind(String.raw`"\\\\*斜体*"`, "text");
    deepStrictEqual(slashItalic.map(t => [t.text, t.style.fontStyle ?? "normal"]), [
        ["\\", "normal"],
        ["斜体", "italic"],
    ]);
});

test("倚音缩放 @text 字号时，行距与 toString() 中的 lineheight 倍数保持一致", () => {
    const graceSource = `@grace(1, @text("上\n下", lineheight=1.5))`;
    const [upper, lower] = commandsOfKind(graceSource, "text").filter(cmd => cmd.text === "上" || cmd.text === "下");
    assertNear(lower.y - upper.y, upper.style.fontSize * 1.5, "grace multiline text must scale line spacing with size");
    assert(parse(graceSource).toString(graceSource).includes("lineheight=1.5"), "grace multiline text must preserve lineheight ratio on roundtrip");
});

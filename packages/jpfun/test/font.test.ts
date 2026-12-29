import { test } from "node:test";
import { deepStrictEqual, strictEqual, ok } from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { compileScore, parseGrammar } from "../src/pipeline.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { ASTBraceNode, ASTFunctionNode, type ASTNodeBase } from "../src/functions/ASTtypes.js";
import type { TextStyle } from "../src/render/types.js";
import { DEFAULT_TEXT_FONT, JIANPU_NUMBER_FONT, defaultTextMeasurer } from "../src/render/text.js";
import { DEFAULT_FONT_SIZE, DEFAULT_NUMBER_WEIGHT, ParserContext } from "../src/parser/parserContext.js";
import {
    astNodes, commandsOfKind, compileValid, createLowering, parsedContext, expectCompileError, expectDiagnostics,
    firstRegion, layoutContext, notesOf, recordCommands, sameAs,
} from "./helpers.js";

test("ParserContext variables preserve defaults, resets and child scope", () => {
    const parent = new ParserContext(parseGrammar(""));
    const defaults = { font: DEFAULT_TEXT_FONT, numberfont: JIANPU_NUMBER_FONT, numberweight: DEFAULT_NUMBER_WEIGHT, fontsize: DEFAULT_FONT_SIZE, strict: false };
    deepStrictEqual(parent.variables, defaults);
    const overrides = { font: "Ordinary", numberfont: "Digits", numberweight: 400, fontsize: { px: 30, em: 0 }, strict: true };
    const resets = { font: "", numberfont: "", numberweight: 0, fontsize: undefined, strict: false };
    for (const [name, value] of Object.entries(overrides)) parent.setVariable(name, value);
    const child = new ParserContext(parent);
    deepStrictEqual(child.variables, parent.variables);
    for (const [name, value] of Object.entries(resets)) child.setVariable(name, value);
    deepStrictEqual(child.variables, defaults);
    deepStrictEqual(parent.variables, { ...overrides, fontsize: 30 });
    // undefined 同样回到全局默认，而不是父作用域的值
    for (const name of Object.keys(defaults)) child.setVariable(name, undefined);
    deepStrictEqual(child.variables, defaults);
});

test("ParserContext preserves raw root overrides independently", () => {
    for (const variables of [
        { font: "Custom", numberfont: "Digits", numberweight: 400, fontsize: 30, strict: true, custom: "" },
        { font: "", numberfont: undefined, numberweight: 0, fontsize: 0, strict: false, custom: undefined },
    ]) {
        const original = { ...variables };
        const root = new ParserContext(parseGrammar(""), variables);
        const independent = new ParserContext(parseGrammar(""), variables);
        deepStrictEqual(root.variables, original);
        root.setVariable("fontsize", { px: 0, em: 0 });
        deepStrictEqual(independent.variables, original);
        deepStrictEqual(variables, original);
    }
});

test("setVariable converts fontsize once and resets converted zero", () => {
    const context = new ParserContext(parseGrammar(""));
    for (const [px, em, expected] of [
        [0, 2, DEFAULT_FONT_SIZE * 2], [0, 2, DEFAULT_FONT_SIZE * 4], [18, 0, 18], [0, 0, DEFAULT_FONT_SIZE],
    ]) {
        context.setVariable("fontsize", { px, em });
        strictEqual(context.variables.fontsize, expected);
    }
    const zero = new ParserContext(parseGrammar(""), { fontsize: 0 });
    zero.setVariable("fontsize", { px: 0, em: 2 });
    strictEqual(zero.variables.fontsize, DEFAULT_FONT_SIZE);
});

test("非正字号和字重的重置、回退与隐藏", () => {
    const reset = compileValid("@set(fontsize=30px, numberweight=400) @set(fontsize=-10px, numberweight=-50) 1");
    deepStrictEqual(texts(reset.layout).map(({ style }) => [style.fontSize, style.fontWeight]), [[DEFAULT_FONT_SIZE, DEFAULT_NUMBER_WEIGHT]]);

    const warned = expectDiagnostics(
        '@set(text.size=-20px) @text("A") @bar(1, length=0px) @key(C, size=-1em) @meter(4, 4, size=0px) @symbol(p, size=-5px) @tempo(96, size=-1px)',
        ...Array(6).fill("W_INVALID_SIZE"),
    );
    strictEqual(texts(warned.layout)[0].style.fontSize, DEFAULT_FONT_SIZE * 0.8);
    deepStrictEqual(texts(warned.layout, ["1=", "= 96"]).map(c => c.style.fontSize), [DEFAULT_FONT_SIZE, DEFAULT_FONT_SIZE]);
    expectCompileError('@set(strict=true) @text("A", size=-20px)', "E_INVALID_SIZE");

    const hidden = compileValid("@set(strict=true) @key(D, size=0) @tempo(96, size=0) 1");
    strictEqual(hidden.layout.hosts.length, 1);
    deepStrictEqual(notesOf(hidden.lowering).map(n => [n.midi, n.bpm]), [[62, 96]]);
});

function texts(source: string | DocumentLayoutResult, labels?: string[]) {
    const commands = commandsOfKind(source, "text");
    return labels ? commands.filter(command => labels.includes(command.text)) : commands;
}

function fontPairs(commands: ReturnType<typeof texts>) {
    return commands.map(({ text, style }) => [text, style.fontFamily]);
}

function serializeCall(parent: ASTNodeBase, name: string, source: string) {
    const call = parent.children?.find(node => node instanceof ASTFunctionNode && node.callName === name);
    ok(call, source);
    return call.toString(source);
}

function layoutFrozen(source: string, variable: "font" | "numberfont") {
    const parser = parsedContext(source);
    const ast = new ASTBraceNode({ start: 0, end: source.length }, parser.nodes);
    astNodes(ast).forEach(Object.freeze);
    parser.setVariable(variable, "Later");
    return layoutDocument(createLowering().lowerDocument(ast), layoutContext);
}

/** 记录测量时的样式快照，必要时用指定宽度替代默认度量。 */
function compileMeasured(source: string, width?: (text: string, style: TextStyle) => number) {
    const measured: { text: string; style: TextStyle }[] = [];
    const compiled = compileScore(source, { textMeasurer: { measureText(text, style) {
        measured.push({ text, style: { ...style } });
        if (!width) return defaultTextMeasurer.measureText(text, style);
        return { w: width(text, style), h: style.fontSize, baseline: style.fontSize * 0.8 };
    } } });
    const wasMeasured = (command: { text: string; style: TextStyle }) =>
        measured.some(item => item.text === command.text && isDeepStrictEqual(item.style, command.style));
    return { ...compiled, measured, wasMeasured };
}

test("empty text font overrides the function preset and falls back to the category", () => {
    for (const [source, expected] of [
        ['@set(font="Global", text.font="Text") @text(Label)', "Text"],
        ['@set(font="Global", text.font="Text") @text(Label, font="")', "Global"],
        ['@set(text.font="Text") @text(Label, font="")', DEFAULT_TEXT_FONT],
        ['@set(font="", text.font="") @text(Label, font="")', DEFAULT_TEXT_FONT],
    ]) strictEqual(texts(source)[0].style.fontFamily, expected, source);
});

test("page font precedence and serialization", () => {
    for (const [settings, explicit, expected] of [
        ["", "", "sans-serif"],
        ['@set(font="Global")', "", "Global"],
        ['@set(font="Global", page.font="Function")', "", "Function"],
        ['@set(font="Global", page.font="Function")', ', font=""', "Global"],
        ['@set(font="Global", page.font="Function")', ', font="Explicit"', "Explicit"],
    ] as const) {
        const source = `${settings} @page(numbering="page 1"${explicit}) 3`;
        const { ast, layout } = compileScore(source);
        const restored = `${serializeCall(ast, "page", source)} 3`;
        for (const input of [layout, restored]) {
            strictEqual(texts(input, ["page 1"])[0]?.style.fontFamily, expected, source);
        }
    }
});

test("tempo 随作用域和重新编译时的字体设置变化", () => {
    const source = '@set(font="Outer") @tempo(96, 19px) { @set(font="Inner") @tempo(120) } @tempo(144)';
    const { ast, layout } = compileScore(source);
    deepStrictEqual(texts(layout).map(command => command.style.fontFamily), ["Outer", "Inner", "Outer"]);
    strictEqual(texts(`@set(font="Later") ${serializeCall(ast, "tempo", source)}`)[0].style.fontFamily, "Later");
});

test("head generated text uses text settings without a head font override", () => {
    for (const [settings, expected] of [
        ["", "sans-serif"],
        ['@set(font="Global")', "Global"],
        ['@set(font="Global", text.font="Text")', "Text"],
        ['@set(font="Global", text.font="Text", head.font="Head")', "Text"],
    ]) {
        const source = `${settings}\nH.title: Title\nH.subtitle: Subtitle\nH.author: Author\nH.left: Left\nH.center: Center\nH.right: Right`;
        const { ast, layout } = compileScore(source);
        const commands = texts(layout);
        deepStrictEqual(commands.map(command => command.style.fontFamily), Array(6).fill(expected));
        deepStrictEqual(commands.map(command => command.style.fontSize),
            [0.8, 2, 1, 0.8, 0.88, 0.8].map(ratio => DEFAULT_FONT_SIZE * ratio));
        const restored = texts(`@set(font="Later", text.font="Later") ${serializeCall(ast, "head", source)}`);
        deepStrictEqual(restored.map(command => command.style.fontFamily), Array(6).fill(expected));
    }
});

test("head leaves font selection to its text children", () => {
    const source = '@set(font="Global", text.font="Text", head.font="Head")\nH.title: Generated\nH.left: @text(Child, font="Child")\nH.right: @text(Preset)';
    deepStrictEqual(fontPairs(texts(source)), [["Child", "Child"], ["Generated", "Text"], ["Preset", "Text"]]);
    const withOverride = (child: string) => texts(
        `@set(font="Global", text.font="Text", head.font="Head") @head(center={${child}}, font="Override")`)[0].style.fontFamily;
    strictEqual(withOverride("@text(Preset)"), "Text");
    strictEqual(withOverride('@text(Child, font="")'), "Global");
});

test("ordinary text and head preserve lexical fonts through serialization", () => {
    const source = '@set(font="Outer") @text(Before) { @set(font="Inner", text.font="Preset") @text(Inside)\nH.title: Title\n} @text(After)';
    const expected = [["Before", "Outer"], ["Inside", "Preset"], ["Title", "Preset"], ["After", "Outer"]];
    const { ast, layout } = compileScore(source);
    for (const input of [layout, ast.toString(source)]) deepStrictEqual(fontPairs(texts(input)), expected);
    const plain = compileScore('@text(Default)').ast.toString('@text(Default)');
    strictEqual(texts(`@set(font="Later", text.font="Later") ${plain}`)[0].style.fontFamily, DEFAULT_TEXT_FONT);
});

test("voice all measurement and attachment paths match painted styles", () => {
    const source = '@set(font="Wide") @voices(@voice({1 2 @br() 3}, Lead, "(hello) world again", LongRow="la la la"), @voice({4 5 @br() 6}, Other, "one two three"))';
    const { layout, measured, wasMeasured } = compileMeasured(source,
        (text, style) => text.length * (style.fontFamily === "Wide" ? 30 : 3));
    const labels = ["Lead", "Other", "LongRow", "(hello)", "world", "again", "la", "one", "two", "three"];
    const commands = texts(layout, labels);
    for (const label of labels) ok(commands.some(command => command.text === label), label);
    for (const command of commands) {
        strictEqual(command.style.fontFamily, "Wide");
        ok(wasMeasured(command), command.text);
    }
    for (const label of ["hello", "(", "M"]) {
        const samples = measured.filter(item => item.text === label);
        ok(samples.length > 0 && samples.every(item => item.style.fontFamily === "Wide"), label);
    }
    const name = layout.hosts.find(({ node }) => node.ast instanceof ASTFunctionNode && node.ast.callName === "voice")!;
    strictEqual(name.box.anchor, "LongRow".length * 30);
});

test("歌词词元每轮排版只测一次，换测量器时重新测量", () => {
    const source = '@voice({1 2}, Lead, "hello world")';
    const first = compileMeasured(source, text => text.length * 5);
    strictEqual(first.measured.filter(m => m.text === "hello").length, 1);
    let calls = 0;
    const next = layoutDocument(first.lowering, { ...layoutContext, textMeasurer: { measureText(text, style) {
        if (text === "hello") calls++;
        return { w: text.length * 20, h: style.fontSize, baseline: style.fontSize * 0.8 };
    } } });
    deepStrictEqual([calls, firstRegion(first.layout, "lyrics").w, firstRegion(next, "lyrics").w], [1, 25, 100]);
});

test("font is frozen before lowering and later context changes", () => {
    for (const [settings, expected] of [
        ["", DEFAULT_TEXT_FONT],
        ['@set(font="Frozen")', "Frozen"],
    ]) {
        const source = `${settings} @page(numbering="page 1") @text(Label) "Sugar" @voice({1}, Lead, "hello") @tempo(96)`;
        const commands = texts(layoutFrozen(source, "font"), ["Label", "Sugar", "Lead", "hello", "= 96", "page 1"]);
        deepStrictEqual(commands.map(command => command.style.fontFamily), Array(6).fill(expected));
    }
});

test("voice sugar inherits nested font settings and serializes grouped lyrics", () => {
    const font = 'Voice "Quoted"\\Family';
    const source = `@set(font="Outer") { @set(font=${JSON.stringify(font)})\nN(Lead): 1 2\nL(row): {hello world} again\nN(Other): 3 4\nL: one two\n}`;
    const { ast, layout } = compileScore(source);
    const labels = ["Lead", "Other", "row", "hello world", "again", "one", "two"];
    const original = texts(layout, labels);
    deepStrictEqual(original.map(command => command.style.fontFamily), Array(labels.length).fill(font));
    const serialized = serializeCall(ast.content[1], "voices", source);
    const restored = texts(`@set(font=${JSON.stringify(font)}) ${serialized}`, labels);
    deepStrictEqual(fontPairs(restored), fontPairs(original));
});

test("voice category fonts restore after local settings", () => {
    const source = '@set(font="Outer") @voice({1}, Before, "first") { @set(font="Inner") @v({2}, Inside, "second") } @voice({3}, After, "third")';
    deepStrictEqual(fontPairs(texts(source, ["Before", "Inside", "After"])),
        [["Before", "Outer"], ["Inside", "Inner"], ["After", "Outer"]]);
});

test("tempo and page measure and paint the same frozen TextStyle", () => {
    const source = '@set(font="Wide") @set(br.gap=10px, br.minGap=5px) @page(400px, 120px, 20px, 32px, 20px, 20px, "page 1", "(1)", "Page") @tempo(96, 19px) 1 @br() 2 @br() 3 @br() 4';
    const { layout, wasMeasured } = compileMeasured(source, text => text.length * 12);
    const commands = texts(layout).filter(command => command.text.startsWith("page ") || command.text === "= 96");
    ok(commands.length >= 3);
    for (const command of commands) {
        const isPage = command.text.startsWith("page ");
        strictEqual(command.style.fontFamily, isPage ? "Page" : "Wide");
        strictEqual(command.style.fontSize, isPage ? 16 : 19);
        ok(wasMeasured(command), command.text);
    }
});

for (const { name, call, text } of [
    { name: "note", call: "@note(1", text: "1" },
    { name: "key", call: "@key(C", text: "1=" },
    { name: "meter", call: "@meter(4,4", text: "4" },
    { name: "tuplet", call: "@tuplet({1 2 4},2", text: "3" },
] as const) {
    test(`${name}: scoped numberfont, shared styles and serialization`, () => {
        const escapedFont = 'Custom "Face", Back\\Slash';
        for (const [settings, argument, expected] of [
            ['', '', JIANPU_NUMBER_FONT],
            ['@set(font="Ordinary", numberfont="")', '', JIANPU_NUMBER_FONT],
            [`@set(numberfont="Global", ${name}.font="Preset")`, ', font="Explicit"', 'Global'],
            [`@set(numberfont=${JSON.stringify(escapedFont)})`, '', escapedFont],
        ] as const) {
            const source = `${settings} ${call}${argument}) @set(numberfont="Later")`;
            const { ast, layout, measured } = compileMeasured(source);
            const [drawn] = texts(layout, [text]);
            strictEqual(drawn.style.fontFamily, expected, source);
            const label = name === "note" ? "0" : text;
            const measurement = measured.find(item => item.text === label && item.style.fontFamily === expected);
            deepStrictEqual(drawn.style, measurement?.style, source);
            const replay = `${settings} ${serializeCall(ast, name, source)}`;
            strictEqual(texts(replay, [text])[0].style.fontFamily, expected, replay);
        }
    });
}

test("numberfont scopes restore and parsed AST remains frozen during lowering/layout", () => {
    const layout = layoutFrozen('@set(numberfont="Outer") 1 { @set(numberfont="Inner") 2 } 3', "numberfont");
    deepStrictEqual(texts(layout).map(command => command.style.fontFamily), ["Outer", "Inner", "Outer"]);
});

test("symbol preserves its fixed font and vector geometry", () => {
    const { layout, measured } = compileMeasured(
        '@set(font="Ordinary", numberfont="Digits", symbol.font="Preset") @symbol(fine, font="Explicit") $tr');
    const [drawn] = texts(layout);
    strictEqual(drawn.style.fontStyle, "italic");
    deepStrictEqual(drawn.style, measured[0].style);
    deepStrictEqual(recordCommands(layout), recordCommands("$fine $tr"));
});

const numberFonts = [
    ["", JIANPU_NUMBER_FONT],
    ['@set(font="Ordinary", numberfont="")', JIANPU_NUMBER_FONT],
    ['@set(numberfont="Digits")', "Digits"],
] as const;

test("volta captures category font without consuming variadic passes", () => {
    for (const [settings, expected] of numberFonts) {
        const source = `${settings} 1@a 2@b @volta(a,b,3,1,2,3) @set(numberfont="Later")`;
        strictEqual(texts(source, ["1.2.3."])[0].style.fontFamily, expected, source);
    }
    const source = '@set(numberfont="Outer") 1@a 2@b { @set(numberfont="Inner") @volta(a,b,1) } @volta(a,b,2)';
    deepStrictEqual(texts(source, ["1.", "2."]).map(command => command.style.fontFamily), ["Inner", "Outer"]);
});

test("volta ignores unknown named args and uses numeric extra-arg diagnostics", () => {
    sameAs('1@a 2@b @volta(a,b,1,2,3,font="Explicit")', "1@a 2@b @volta(a,b,1,2,3)");
    expectDiagnostics('1@a 2@b @volta(a,b,1,2,"Custom")', "E_VALUE_TYPE");
});

test("ottava captures scoped numberfont and measures the same italic label it paints", () => {
    for (const [settings, expected] of numberFonts) {
        const { diagnostics, layout, measured } = compileMeasured(`${settings} 1@a @ottava(a,a,2) @set(numberfont="Later")`);
        deepStrictEqual(diagnostics, []);
        const [label] = texts(layout, ["15"]);
        strictEqual(label.style.fontFamily, expected);
        strictEqual(label.style.fontStyle, "italic");
        deepStrictEqual(label.style, measured.find(item => item.text === "15")?.style);
    }
    const source = '@set(numberfont="Outer") 1@a 2@b { @set(numberfont="Inner") @ottava(a,b,2) } @ottava(a,b,3)';
    deepStrictEqual(texts(source, ["15", "22"]).map(command => command.style.fontFamily), ["Inner", "Outer"]);
});

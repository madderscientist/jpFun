import assert from "node:assert/strict";
import { test } from "node:test";
import { compileScore, renderLayoutPagesToSvg } from "jpfun";
import { downloadBitmapPages, recordLayoutPages, recordedPageToSvg } from "../preview.ts";

function environment(context) {
    const pending = [];
    const events = [];
    const canvases = [];
    const drawing = new Proxy({}, { get: (_, method) => (...args) => events.push([method, ...args]) });
    context.mock.method(URL, "createObjectURL", () => "blob:test");
    context.mock.method(URL, "revokeObjectURL", () => {});
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    globalThis.window = { setTimeout: callback => callback() };
    globalThis.document = {
        createElement(tag) {
            if (tag === "a") return { click() { events.push(["download", this.download]); } };
            assert.equal(tag, "canvas");
            const canvas = {
                width: 0, height: 0,
                getContext: () => drawing,
                toBlob(callback, mime, quality) {
                    events.push(["encode", canvas.width, canvas.height, mime, quality]);
                    pending.push(callback);
                },
            };
            canvases.push(canvas);
            return canvas;
        },
    };
    context.after(() => { globalThis.document = previousDocument; globalThis.window = previousWindow; });
    const eventsOf = (...kinds) => events.filter(([kind]) => kinds.includes(kind));
    return { pending, eventsOf, canvases };
}

const source = '@page(width=200px,height=100px,top=10px,bottom=20px,left=20px,right=20px,numbering="1/1") 1 @br() 2 @br() 3 @br() 4';
const commandsOf = pages => pages.map(page => page.recording.commands);

test("bitmap export downloads each completed page before encoding the next", async context => {
    const { pending, eventsOf, canvases } = environment(context);
    const layout = compileScore(source).layout;
    assert.ok(layout.pages.length > 1);
    let paints = 0;
    for (const { node } of layout.hosts) {
        const paint = node.paint.bind(node);
        node.paint = (host, painter) => { paints++; paint(host, painter); };
    }
    const pages = recordLayoutPages(layout);
    const commands = structuredClone(commandsOf(pages));
    const operation = downloadBitmapPages(pages, "png", 192, "my.score");
    assert.equal(paints, layout.hosts.length);
    assert.equal(canvases.length, 1);
    assert.equal(eventsOf("download").length, 0);
    const expected = [];
    for (const index of layout.pages.keys()) {
        assert.equal(pending.length, 1);
        pending.shift()(new Blob(["page"]));
        await Promise.resolve();
        assert.deepEqual(eventsOf("download").at(-1), ["download", `my.score-${index + 1}.png`]);
        expected.push("encode", "download");
        const sequence = eventsOf("encode", "download").map(([kind]) => kind);
        assert.deepEqual(sequence.slice(0, expected.length), expected);
    }
    await operation;
    assert.deepEqual(canvases.map(canvas => [canvas.width, canvas.height]), [[1, 1]]);
    assert.equal(paints, layout.hosts.length);
    assert.deepEqual(commandsOf(pages), commands);
    assert.equal(eventsOf("fillRect").length, 0);
    assert.deepEqual(eventsOf("translate"), layout.pages.map(({ bounds }) => ["translate", -bounds.x, -bounds.y]));
    assert.ok(eventsOf("encode").every(([, w, h, mime]) => w === 400 && h === 200 && mime === "image/png"));
});

test("JPEG encoding failure releases the canvas and stops later pages", async context => {
    const { pending, eventsOf, canvases } = environment(context);
    const pages = recordLayoutPages(compileScore(source).layout);
    const commands = structuredClone(commandsOf(pages));
    const operation = downloadBitmapPages(pages, "jpeg", 96, "score");
    assert.ok(eventsOf("fillRect").length);
    assert.deepEqual(eventsOf("encode")[0].slice(3), ["image/jpeg", 0.95]);
    pending.shift()(null);
    await assert.rejects(operation);
    assert.equal(pending.length, 0);
    assert.equal(eventsOf("download").length, 0);
    assert.deepEqual([canvases[0].width, canvases[0].height], [1, 1]);
    assert.deepEqual(commandsOf(pages), commands);
});

test("SVG export and print reuse the preview instructions without repainting the layout", () => {
    const layout = compileScore(source + ' @text(A) 1/ ^ $tr').layout;
    const transparent = renderLayoutPagesToSvg(layout);
    const white = renderLayoutPagesToSvg(layout, { background: "#ffffff" });
    const pages = recordLayoutPages(layout);
    for (const drawable of [...layout.hosts.map(host => host.node), ...layout.attachments]) {
        drawable.paint = () => assert.fail("Layout must not be painted again");
    }
    assert.deepEqual(pages.map(page => recordedPageToSvg(page)), transparent);
    assert.deepEqual(pages.map(page => recordedPageToSvg(page, "#ffffff")), white);
    assert.deepEqual(pages.map(page => recordedPageToSvg(page)), transparent);
});

test("single-page JPEG export preserves the name without a page suffix", async context => {
    const { pending, eventsOf } = environment(context);
    const pages = recordLayoutPages(compileScore("1 2 3").layout);
    assert.equal(pages.length, 1);
    const operation = downloadBitmapPages(pages, "jpeg", 96, "\u96fe\u96c0.v2");
    pending.shift()(new Blob(["page"]));
    await operation;
    assert.deepEqual(eventsOf("download"), [["download", "\u96fe\u96c0.v2.jpeg"]]);
});

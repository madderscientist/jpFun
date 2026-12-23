import assert from "node:assert/strict";
import { test } from "node:test";
import { createVirtualPages } from "../preview-pages.ts";

function environment(context, { zoom = 1, renderPage } = {}) {
    class Element {
        style = {};
        children = [];
        append(child) { child.parent = this; this.children.push(child); }
        prepend(child) { child.parent = this; this.children.unshift(child); }
        replaceChildren(...children) { this.children = children; }
        remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
    }
    class Canvas extends Element { width = 800; height = 1200; }
    const observers = [];
    const frames = new Map();
    let nextFrame = 0;
    class Observer {
        constructor(callback, options) { this.callback = callback; this.options = options; observers.push(this); }
        observe() {}
        disconnect() { this.disconnected = true; }
        notify(pages, indexes, isIntersecting) {
            this.callback(indexes.map(index => ({ target: pages[index], isIntersecting })));
        }
    }
    for (const [key, value] of Object.entries({
        document: { createElement: () => new Element() },
        window: {
            requestAnimationFrame(callback) { frames.set(++nextFrame, callback); return nextFrame; },
            cancelAnimationFrame(id) { frames.delete(id); },
        },
        IntersectionObserver: Observer,
        HTMLCanvasElement: Canvas,
    })) {
        const previous = globalThis[key];
        globalThis[key] = value;
        context.after(() => { globalThis[key] = previous; });
    }
    const host = new Element();
    const scroll = new Element();
    const rendered = [];
    const canvases = [];
    const errors = [];
    const virtual = createVirtualPages(host, scroll, {
        renderPage(index) {
            const canvas = renderPage ? renderPage(index) : new Canvas();
            rendered.push(index);
            canvases.push(canvas);
            return canvas;
        },
        onError(error) { errors.push(error); },
    });
    const flush = () => {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach(callback => callback());
    };
    const bounds = Array.from({ length: 100 }, (_, index) => ({ x: 0, y: index * 1200, w: 800, h: 1200 }));
    virtual.reset(bounds, zoom);
    const pages = [...host.children];
    function show(visible, hidden = []) {
        const observer = observers.at(-1);
        if (hidden.length) observer.notify(host.children, hidden, false);
        observer.notify(host.children, visible, true);
        flush();
    }
    return { virtual, host, pages, scroll, rendered, canvases, errors, show, flush, frames, observers, bounds };
}

test("only intersecting pages draw; scrolling releases old canvases without changing placeholders", context => {
    const { host, pages, scroll, rendered, canvases, show, observers } = environment(context, { zoom: 0.5 });
    assert.equal(pages.length, 100);
    assert.equal(rendered.length, 0);
    assert.equal(pages[99].style.height, "600px");
    assert.equal(observers[0].options.root, scroll);
    show([0, 1]);
    assert.deepEqual(rendered, [0, 1]);
    show([98, 99], [0, 1]);
    assert.deepEqual(host.children, pages);
    assert.equal(pages[0].children.length, 1);
    assert.deepEqual([canvases[0].width, canvases[0].height], [1, 1]);
    assert.equal(pages[99].children.length, 2);
    show([0], [98, 99]);
    assert.deepEqual(rendered, [0, 1, 98, 99, 0]);
});

test("zoom coalesces redraws of mounted canvases and resizes all placeholders", context => {
    const { virtual, host, rendered, canvases, show, flush, frames } = environment(context);
    show([20, 21]);
    for (const scale of [1.5, 2, 3]) virtual.resize(scale, true);
    assert.equal(frames.size, 1);
    assert.equal(rendered.length, 2);
    flush();
    assert.deepEqual(rendered, [20, 21, 20, 21]);
    assert.equal(canvases[0].width, 1);
    assert.equal(host.children[99].style.width, "2400px");
    assert.equal(host.children[99].style.height, "3600px");
    assert.equal(canvases[3].style.width, "2400px");
    virtual.ensure(20);
    virtual.ensure(20);
    assert.equal(frames.size, 0);
    virtual.resize(0.5);
    assert.equal(rendered.length, 4);
    assert.equal(canvases[3].style.width, "400px");
});

test("navigation can mount distant pages; reset ignores stale observers and pending frames", context => {
    const { virtual, host, pages, rendered, canvases, show, flush, observers, bounds } = environment(context);
    const surface = virtual.ensure(99);
    assert.equal(pages[99].children[0], surface);
    virtual.reset(bounds.slice(0, 2), 1);
    assert.equal(surface.width, 1);
    assert.equal(observers[0].disconnected, true);
    observers[0].notify(pages, [99], true);
    flush();
    assert.equal(rendered.length, 1);
    show([0]);
    assert.deepEqual(rendered, [99, 0]);
    virtual.clear();
    assert.equal(host.children.length, 0);
    assert.equal(canvases[1].width, 1);
});

test("backend changes redraw only visible pages and reuse their placeholders", context => {
    const { virtual, host, pages, rendered, canvases, show, flush } = environment(context);
    show([40, 41]);
    virtual.redraw();
    assert.equal(canvases[0].width, 1);
    flush();
    assert.deepEqual(rendered, [40, 41, 40, 41]);
    assert.deepEqual(host.children, pages);
});

test("asynchronous drawing errors are reported", context => {
    const failure = new Error("drawing failed");
    const { errors, show } = environment(context, { renderPage() { throw failure; } });
    show([0]);
    assert.deepEqual(errors, [failure]);
});

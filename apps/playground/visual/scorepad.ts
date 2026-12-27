import { compileScore, paintVisual, SvgPainter, SymbolNode, symbols } from "jpfun";
import { BAR_SUGAR, type RelationCommandSpec } from "@jpfun/editor-tools/edit";

const names: Record<string, string> = {
    head: "页眉", text: "文字", tempo: "速度", key: "调号", meter: "拍号", rest: "整小节休止",
    note: "音符", bar: "小节线", dash: "增时线", grace: "倚音", up: "上叠", down: "下叠", stack: "临时声部",
    voices: "多声部", voice: "声部", box: "方框", div: "减时线", dot: "附点", symbol: "记号", tuplet: "连音组",
    tie: "连音线", dyn: "渐强弱", gliss: "滑音线", beam: "连梁", ottava: "八度线", volta: "跳房", tempocurve: "速度曲线",
    tremolo: "震音", arp: "琶音", slide: "滑入滑出", adjust: "微调", br: "换行", page: "页面",
    set: "设置", program: "音色", fun: "定义函数", if: "条件分支",
};

export function functionLabel(name: string, fallback = name) {
    const key = name.toLowerCase();
    return Object.hasOwn(names, key) ? names[key] : fallback;
}

const PITCH_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-"];
const PITCH_TITLES: Record<string, string> = {
    8: "隐形占位 8", 9: "节奏音 X (按键 9 / X)", 0: "休止符 0 (按键 0 / Z)", "-": "增时线 -",
};

const DYNAMICS: readonly [id: string, label: string][] = [
    ["ppp", "极弱"], ["pp", "很弱"], ["p", "弱"], ["mp", "中弱"],
    ["mf", "中强"], ["f", "强"], ["ff", "很强"], ["fff", "极强"],
];

/** 一次排版取得整组记号的谱面字形，力度沿用从弱到强的快捷键 */
function renderSymbolKeys() {
    const marks = symbols.core.filter(mark => !DYNAMICS.some(([name]) => name === mark.name));
    const source = "@set(symbol.size=16px) " + marks.map(mark => "$" + mark.name).join(" ");
    const techniques: string[] = [], jumps: string[] = [];
    for (const host of compileScore(source).layout.hosts) {
        const { ast } = host.node;
        if (!(ast instanceof SymbolNode) || !ast.definition) continue;
        const { name, description, text, onVisit, playbackMarks } = ast.definition;
        const painter = new SvgPainter();
        paintVisual(painter, host);
        const icon = text?.content ?? painter.toSvg(host.box);
        const label = description.split("：")[0];
        const group = onVisit || playbackMarks ? jumps : techniques;
        group.push(`<button data-symbol="${name}" title="${description}" aria-label="${label}">${icon}</button>`);
    }
    return { techniques: techniques.join(""), jumps: jumps.join("") };
}

const BAR_TITLES = ["单小节线", "双小节线", "终止线", "前反复", "后反复", "双向反复"];

const COMMON_METERS = ["2/4", "3/4", "4/4", "3/8", "6/8"];
const KEYS = ["C", "D", "E", "F", "G", "A", "B", "Bb", "Eb", "F#", "Ab", "Db"] as const;

const RELATION_COMMANDS: readonly { kind: RelationCommandSpec["kind"]; icon: string; label: string }[] = [
    { kind: "tie", icon: "⌒", label: "连音线 @tie" },
    { kind: "gliss", icon: "↗", label: "滑音线 @gliss" },
    { kind: "tuplet", icon: "3", label: "多连音 @tuplet" },
    { kind: "dyn", icon: "＜", label: "渐强弱 @dyn" },
    { kind: "tempoCurve", icon: "rit.", label: "渐慢 / 渐快 @tempoCurve" },
    { kind: "ottava", icon: "8va", label: "八度线 @ottava" },
    { kind: "volta", icon: "1.", label: "跳房 @volta" },
    { kind: "beam", icon: "═", label: "手动连梁 @beam" },
];

/** 渲染带 0~3 条底部减时线或右侧附点的 `X` 简谱时值字形 */
function renderXGlyph(div: number, dot: number): string {
    const beams = '<i class="x-beam"></i>'.repeat(div);
    const dots = dot > 0 ? `<span class="x-dots">${"·".repeat(dot)}</span>` : "";
    return `<span class="x-glyph" aria-hidden="true"><span class="x-main"><span class="x-char">X</span>${dots}</span><span class="x-beams">${beams}</span></span>`;
}

/** 渲染带上下八度圆点的 `X` 八度状态字形 */
export function renderOctaveGlyph(octave: number): string {
    const dots = (n: number) => '<i class="x-oct-dot"></i>'.repeat(n);
    return `<span class="x-octave-glyph" aria-hidden="true"><span class="x-oct-dots up">${octave > 0 ? dots(octave) : ""}</span><span class="x-char">X</span><span class="x-oct-dots down">${octave < 0 ? dots(-octave) : ""}</span></span>`;
}

function renderScorePadKeys() {
    return `
        <section class="scorepad-pitch-grid" id="padPitchGrid" aria-label="音高与增时线">
            ${PITCH_KEYS.map(pitch => {
                const title = PITCH_TITLES[pitch] ?? "音符 " + pitch;
                const label = pitch === "9" ? "X" : pitch === "-" ? "−" : pitch;
                return `<button class="pitch-key" data-pitch="${pitch}" title="${title}" aria-label="${title}">${label}</button>`;
            }).join("")}
        </section>
        <section class="scorepad-rhythm-bar" id="padRhythmBar" aria-label="时值与附点">
            <div class="rhythm-group" role="group" aria-label="减时线">
                ${[0, 1, 2, 3].map(div => `<button data-div="${div}" title="减时线 (${div})" aria-label="减时线 ${div}">${renderXGlyph(div, 0)}</button>`).join("")}
            </div>
            <div class="rhythm-group" role="group" aria-label="附点">
                ${[1, 2].map(dot => `<button data-dot="${dot}" title="附点 (${dot})" aria-label="附点 ${dot}">${renderXGlyph(0, dot)}</button>`).join("")}
            </div>
        </section>
        <section class="scorepad-modifiers" id="padModifiers" aria-label="八度与变音">
            <div class="octave-stepper" role="group" aria-label="八度">
                <button data-octave="-1" title="降八度 (↓)" aria-label="降八度">−</button>
                <button id="padOctaveState" title="当前八度（点击归零）" aria-label="当前八度">${renderOctaveGlyph(0)}</button>
                <button data-octave="1" title="升八度 (↑)" aria-label="升八度">+</button>
            </div>
            <div class="acc-group" role="group" aria-label="变音记号">
                <button data-acc="#" title="升号 (#)" aria-label="升号">♯</button>
                <button data-acc="b" title="降号 (b)" aria-label="降号">♭</button>
                <button data-acc="n" title="还原号 (n)" aria-label="还原号">♮</button>
            </div>
        </section>
        <form id="padTextForm">
            <textarea id="padText" rows="1" aria-label="谱面文字" placeholder="输入文字" title="Enter 确认，Shift+Enter 换行" required></textarea>
            <button type="submit" disabled>插入文字</button>
        </form>
    `;
}

const templates = {
    pre: "前倚音", post: "后倚音", div: names.div, box: names.box,
    up: names.up, down: names.down, stack: names.stack, voices: names.voices,
};

export function renderScorePadMarkup() {
    const { techniques, jumps } = renderSymbolKeys();
    return `
    <div id="scorepad" class="scorepad" tabindex="-1" aria-label="交互制谱">
        <div class="context">
            <div class="tabs">
                <button id="symbols">符号面板</button>
                <button id="props">属性</button>
            </div>
            <div id="path" aria-label="选中路径"></div>
            <button id="unfilled">待填写</button>
        </div>
        <section id="palette">
            <section id="inputPanel">
                <div class="heading">
                    <button id="expandKeys" aria-expanded="true" aria-controls="keys">基础输入</button>
                    <button id="pin" title="固定在顶部，并在属性中显示" aria-pressed="false">固定</button>
                    <button id="padUndo" title="撤销 (Ctrl+Z)" aria-label="撤销">↶</button>
                    <button id="padRedo" title="重做 (Ctrl+Y)" aria-label="重做">↷</button>
                    <button id="padDelete" title="删除 (Delete)" aria-label="删除">⌫</button>
                    <button id="singleBar" title="单小节线">|</button>
                    <button id="padLineBreakBtn" title="换行">↵</button>
                </div>
                <div id="keys">${renderScorePadKeys()}</div>
            </section>
            <details open>
                <summary>组合与装饰</summary>
                <div id="templates" class="grid">
                    ${Object.entries(templates).map(([key, title]) => `<button data-template="${key}">${title}</button>`).join("")}
                </div>
            </details>
            <details open><summary>力度</summary><div id="padDynamics" class="grid">
                ${DYNAMICS.map(([id, text]) => `<button data-symbol="${id}" title="${text}">${id}</button>`).join("")}
            </div></details>
            <details open><summary>连线与关系</summary><div id="padRelations" class="grid">
                ${RELATION_COMMANDS.map(cmd => `<button data-relation-cmd="${cmd.kind}" title="${cmd.label}">${cmd.icon}</button>`).join("")}
            </div></details>
            <details><summary>演奏法</summary><div id="padSymbols" class="grid">${techniques}</div></details>
            <details>
                <summary>小节、反复、调拍与速度</summary>
                <div class="scorepad-chip-row" id="padBars">
                    ${BAR_SUGAR.map((bar, i) => `<button data-bar-type="${i}" title="${BAR_TITLES[i]}" aria-label="${BAR_TITLES[i]}">${bar}</button>`).join("")}
                    <button id="padAutoBarBtn" aria-pressed="true" title="满拍自动补小节线">| 自动</button>
                    <button id="padReflowBars" title="按当前拍号重排后续小节线">⇄ |</button>
                </div>
                <div id="padJumps" class="grid" aria-label="反复与跳转">${jumps}</div>
                <div class="scorepad-chip-row" id="padMeters">
                    ${COMMON_METERS.map(meter => `<button data-meter="${meter}">${meter}</button>`).join("")}
                </div>
                <div class="scorepad-chip-row" id="padKeys">
                    <span class="chip-group-label">1=</span>
                    ${KEYS.map(k => `<button data-key="${k}">${k}</button>`).join("")}
                </div>
                <div class="scorepad-chip-row" id="padTempos">
                    <span class="chip-group-label">♩=</span>
                    <button data-tempo-delta="-5">−5</button>
                    <button data-tempo-delta="5">+5</button>
                    ${[60, 80, 96, 120, 144].map(bpm => `<button data-tempo="${bpm}">${bpm}</button>`).join("")}
                </div>
            </details>
            <details id="padFunctions">
                <summary>更多函数</summary>
                <div class="row">
                    <input id="findFunction" type="search" placeholder="搜索函数名或用途" aria-label="搜索函数">
                    <select id="editExistingCall" aria-label="编辑已有调用" hidden></select>
                </div>
                <div id="functionGroups"></div>
            </details>
        </section>
        <section id="inspector" hidden></section>
        <section id="picking" hidden></section>
        <div id="hint" role="status"></div>
    </div>`;
}

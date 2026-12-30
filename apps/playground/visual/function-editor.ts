import { IDENT_RE, NoteNameMap, SymbolNode, type FunctionArgDef, type PageConfig } from "jpfun";
import {
    BAR_SUGAR, fieldDefault, fieldInput, fieldType, isFold, setFieldInput, settingFields,
    type FunctionDraft, type FunctionField,
} from "@jpfun/editor-tools/edit";

type Choices = Readonly<Record<string, string>>;
type EditContent = (field: FunctionField, title: string) => void;
type Properties = { apply(): void; effective?: Choices; appendLayer?(): void };

/** 按函数主名覆盖下方的参数区。可直接创建控件，也可为通用表单指定下拉选项 */
export type FunctionFormRenderer = (view: {
    draft: FunctionDraft;
    container: HTMLElement;
    renderFields(choices?: Readonly<Record<string, Choices>>): void;
    editContent: EditContent;
    refresh(): void;
}) => void;

const directions = { up: "向上", down: "向下" };
const sides = { pre: "前", post: "后" };
const builtins: Record<string, FunctionFormRenderer> = {
    fun({ draft, container, renderFields, refresh }) {
        if (draft.defining) {
            const input = document.createElement("input");
            input.placeholder = "函数名，如 motif";
            input.pattern = IDENT_RE.source;
            input.required = true;
            input.value = draft.definitionName;
            input.setAttribute("aria-label", "函数名");
            input.oninput = () => { draft.definitionName = input.value; refresh(); };
            container.append(input);
        }
        renderFields();
    },
    note: view => view.renderFields({ acc: { "#": "♯", b: "♭", n: "♮", "##": "𝄪", bb: "𝄫" } }),
    dyn: view => view.renderFields({ side: directions }),
    grace: view => view.renderFields({ side: sides }),
    slide: view => view.renderFields({ side: sides, direction: directions }),
    arp: view => view.renderFields({ direction: directions }),
    text: view => view.renderFields({ align: { left: "左对齐", center: "居中", right: "右对齐" } }),
    bar: view => view.renderFields({ type: Object.fromEntries(BAR_SUGAR.entries()) }),
    symbol: view => view.renderFields({
        name: Object.fromEntries(Object.values(SymbolNode.table).map(s => [s.name, s.description])),
    }),
};

const presets: Record<string, Choices> = {
    "tuplet.normal": { 2: "2", 3: "3", 4: "4" },
    "dyn.dv": { 24: "＜", "-24": "＞" },
    "tempoCurve.text": { "rit.": "渐慢 rit.", "accel.": "渐快 accel." },
    "ottava.shift": { 1: "8va", "-1": "8vb" },
    "volta.pass": { 1: "1.", 2: "2.", 3: "3." },
};

const extraTitles: Record<string, string> = {
    tempoCurve: "速度偏移（BPM）", volta: "其他遍数", voice: "歌词", voices: "声部", fun: "形参", set: "设置项",
};

export function button(label: string, click: () => void, title = label) {
    const el = document.createElement("button");
    el.type = "button";
    el.title = title;
    el.textContent = label;
    el.onclick = click;
    return el;
}

export function row(container: HTMLElement, label: string, ...controls: HTMLElement[]) {
    const line = document.createElement("div");
    const caption = document.createElement("span");
    caption.textContent = label;
    line.className = "row";
    line.append(caption, ...controls);
    container.append(line);
}

function dropdown(choices: Choices, value: string, hint?: string, showValues = false) {
    const select = document.createElement("select");
    if (hint) select.add(new Option(hint, ""));
    for (const [key, label] of Object.entries(choices)) select.add(new Option(showValues ? `${label} · ${key}` : label, key));
    if (value && !Object.hasOwn(choices, value)) select.add(new Option(value, value));
    select.value = value;
    return select;
}

const valueTypes = { content: "乐谱", string: "文字", number: "数字", boolean: "是非", length: "长度" };
const fieldTitles: Record<string, readonly string[]> = {
    head: ["左栏", "中栏", "右栏"], grace: ["本音", "倚音"], if: ["条件", "成立时", "不成立时"],
    fun: ["函数体"], text: ["文字"], voice: ["旋律", "声部名称"], up: ["层间距"], down: ["层间距"],
    voices: ["连谱号", "声部间距", "最小间距"], stack: ["分支间距"],
    note: ["音名", "升降号", "八度", "颜色"], key: ["调性"], meter: ["分子", "分母"],
};
const suggestions: Record<string, string[]> = {
    "note.name": [...Object.keys(NoteNameMap), "0", "8", "X"],
    "key.tonality": Object.keys(NoteNameMap).filter(name => /^[A-G]/.test(name)),
    "page.numbering": ["1", "1/1", "1 / 1"],
    "page.barNumbering": ["1", "(1)"],
};

function renderConnections(draft: FunctionDraft, field: FunctionField, redraw: () => void) {
    const box = document.createElement("div");
    box.className = "content-layers";
    const groups = draft.connections(field);
    const labels = Object.fromEntries(draft.layers.map((_, i) => [i + 1, String(i + 1)]));
    function endpoint(n: number | undefined, hint: string) {
        if (draft.name === "voices") return dropdown(labels, String(n ?? ""), hint);
        const input = document.createElement("input");
        input.type = "number";
        input.min = "1";
        input.placeholder = hint;
        input.value = String(n ?? "");
        return input;
    }
    box.append(groups.length ? "连谱号" : "仅连谱线");
    for (const [i, group] of groups.entries()) {
        const line = document.createElement("div");
        line.className = "voice-group";
        const kind = dropdown({ bracket: "直连谱号", brace: "花连谱号" }, group.kind);
        kind.setAttribute("aria-label", "连谱号类型");
        const from = endpoint(group.from, "首部");
        const to = endpoint(group.to, "末部");
        from.setAttribute("aria-label", "起始声部");
        to.setAttribute("aria-label", "结束声部");
        const title = document.createElement("input");
        title.placeholder = "组名";
        title.value = group.name ?? "";
        title.setAttribute("aria-label", "组名");
        line.oninput = event => {
            if (from.value && to.value && Number(from.value) > Number(to.value)) {
                if (event.target === from) to.value = from.value;
                else from.value = to.value;
            }
            groups[i] = { kind: kind.value === "brace" ? "brace" : "bracket",
                from: Number(from.value) || undefined, to: Number(to.value) || undefined, name: title.value };
            draft.setConnections(field, groups);
        };
        line.append(kind, from, to, title, button("移除", () => {
            groups.splice(i, 1);
            draft.setConnections(field, groups);
            redraw();
        }));
        box.append(line);
    }
    box.append(button("+ 添加连谱号", () => {
        draft.setConnections(field, [...groups, { kind: "bracket" }]);
        redraw();
    }));
    return box;
}
const captions: Record<string, string> = {
    name: "名称", octave: "八度", acc: "升降号", color: "颜色", force: "强制显示变音", carry: "变音延续",
    width: "宽度", top: "上边距", left: "左侧", right: "右侧", side: "位置", gap: "间距", minGap: "最小间距",
    lyricGap: "歌词间距", lyricRowGap: "歌词行距", n: "数量", size: "大小", dv: "力度变化", pass: "遍数", normal: "占用音数", shift: "八度偏移",
    level: "高度偏移", height: "高度", padding: "内边距", stroke: "线宽", text: "文字",
};

const pageSections: Record<string, string> = { width: "纸张", top: "页边距", numbering: "编号", fillRatio: "排版" };
const pageLabels: Record<string, string> = {
    width: "宽度", height: "高度", top: "上", bottom: "下", left: "左", right: "右",
    numbering: "页码", barNumbering: "行首小节号", font: "编号字体", fillRatio: "撑满行宽的最低比例",
    justify: "均分上一页余高", once: "仅用于本次设置",
};

export function pageValues(config: Readonly<PageConfig>, justify = true): Choices {
    return {
        width: config.width + "px", height: (Number.isFinite(config.height) ? config.height : 0) + "px",
        top: config.marginTop + "px", bottom: config.marginBottom + "px",
        left: config.marginLeft + "px", right: config.marginRight + "px",
        numbering: config.numbering, barNumbering: config.barNumbering, font: config.numberingFont,
        fillRatio: String(config.fillRatio), justify: String(justify), once: "false",
    };
}

function refresh() {
    document.getElementById("hint")?.replaceChildren();
}

function renderLayers(container: HTMLElement, draft: FunctionDraft, edit: EditContent, { apply, appendLayer }: Properties) {
    const { layers, name } = draft;
    const minus = button("−", () => { draft.removeLayer(layers.length - 1); apply(); }, "减少一层");
    minus.disabled = layers.length <= 1;
    const plus = button("+", appendLayer ?? (() => { draft.addField(); apply(); }), "增加一层");
    if (name !== "voices") {
        const positions = layers.map((field, i) => {
            const label = isFold(name) && !i ? "主层" : String(i + 1);
            return button(label, () => edit(field, label), "定位到" + label);
        });
        return row(container, isFold(name) ? "叠层" : "分支", ...positions, minus, plus);
    }
    row(container, `声部 · ${layers.length}`, minus, plus);
    layers.forEach((field, i) => {
        const label = "声部 " + (i + 1);
        const input = document.createElement("input");
        input.placeholder = "声部名称";
        input.value = draft.voiceName(field);
        input.setAttribute("aria-label", label + " 名称");
        input.onchange = () => draft.voiceName(field, input.value);
        const move = button("↑", () => {
            const other = layers[i - 1];
            [field.value, other.value] = [other.value, field.value];
            apply();
        }, "上移声部");
        move.disabled = !i;
        row(container, label, input, move, button("定位", () => edit(field, label), "定位到" + label));
    });
}

function scalarControl(
    field: FunctionField, draft: FunctionDraft, title: string,
    choices: Choices | undefined, tools: HTMLElement, properties?: Properties,
) {
    const { name } = draft;
    const { arg } = field;
    const keyName = arg.name ?? "";
    const type = fieldType(field);
    const effective = properties?.effective;
    const preset = presets[`${name}.${keyName}`];
    if (preset && !draft.site.call && field.value === undefined) setFieldInput(field, Object.keys(preset)[0]);
    const fallback = fieldDefault(arg);
    const value = field.value === undefined ? effective?.[keyName] ?? "" : fieldInput(field);
    if (type === "boolean") choices = { true: "是", false: "否" };
    const display = fallback && choices?.[fallback] || fallback;
    const hint = effective ? (keyName === "font" ? "随谱面" : "隐藏")
        : arg.default === null ? "必填" : display ? "默认 " + display : name === "note" && keyName === "acc" ? "无" : "可选";
    const unit = type === "length" ? dropdown({ px: "px", em: "em" }, /em$/i.test(value || fallback || "") ? "em" : "px") : null;
    const input = choices ? dropdown(choices, value, effective ? undefined : hint, name === "symbol")
        : value.includes("\n") ? document.createElement("textarea") : document.createElement("input");
    input.name = arg.name ?? String(draft.fields.indexOf(field));
    input.required = arg.default === null;
    input.setAttribute("aria-label", title);
    if (!(input instanceof HTMLSelectElement)) {
        input.placeholder = hint;
        input.spellcheck = false;
        if (input instanceof HTMLInputElement && (unit || type === "number")) {
            input.type = "number";
            input.step = "any";
            const number = unit ? value.replace(/(em|px)$/i, "") : value;
            if (number && Number.isFinite(Number(number))) input.value = String(Number(number));
            else if (value) {
                input.placeholder = value;
                input.required = false;
            }
        } else input.value = value;
    }
    const change = () => {
        input.required = arg.default === null;
        const text = input.value + (unit && input.value ? unit.value : "");
        setFieldInput(field, text);
        for (const option of tools.querySelectorAll<HTMLButtonElement>("button[data-value]")) {
            option.setAttribute("aria-pressed", String(option.dataset.value === text));
        }
        refresh();
    };
    input.oninput = change;
    const label = document.createElement("label");
    label.append(input);
    for (const [value, title] of Object.entries(preset ?? {})) {
        const option = button(title, () => { input.value = value; change(); properties?.apply(); });
        option.dataset.value = value;
        option.setAttribute("aria-pressed", String(input.value === value));
        tools.append(option);
    }
    const setting = name === "set" ? field.name : `${name}.${arg.name}`;
    if (setting && !choices && Object.hasOwn(suggestions, setting)) {
        const list = document.createElement("datalist");
        list.id = "suggest-" + draft.fields.indexOf(field);
        for (const item of suggestions[setting]) {
            const option = new Option(item, item);
            if (setting === "page.numbering") option.label = item === "1" ? "当前页" : "当前页 / 总页数";
            if (setting === "page.barNumbering") option.label = item === "1" ? "小节号" : "带括号的小节号";
            list.append(option);
        }
        input.setAttribute("list", list.id);
        label.append(list);
    }
    if (setting === "note.color") {
        const picker = document.createElement("input");
        picker.type = "color";
        picker.setAttribute("aria-label", "选择音符颜色");
        if (/^#[\da-f]{6}$/i.test(value)) picker.value = value;
        picker.oninput = () => { input.value = picker.value; change(); };
        tools.append(picker);
    }
    if (unit) {
        unit.setAttribute("aria-label", title + "单位");
        unit.onchange = change;
        tools.append(unit);
    }
    return label;
}

function renderField(
    field: FunctionField, draft: FunctionDraft, choices: Choices | undefined,
    edit: EditContent, redraw: () => void, properties?: Properties,
) {
    const { arg, extra } = field;
    const { name } = draft;
    if (name === "voices" && arg.name === "connect") return renderConnections(draft, field, redraw);
    const row = document.createElement("div");
    row.className = "function-field";
    const caption = document.createElement("span");
    const keyName = arg.name ?? "";
    const title = extra ? (extraTitles[name] ?? "内容")
        : fieldTitles[name]?.[draft.site.def.args.indexOf(arg)] ?? (name === "page" ? pageLabels : captions)[keyName]
            ?? arg.name ?? arg.description ?? "内容";
    caption.textContent = title + (arg.default === null ? " *" : "");
    if (arg.description) caption.title = arg.description;
    const param = name === "fun" && extra;
    const raw = arg.type === "raw";
    const key = document.createElement("input");
    let type = fieldType(field);
    let custom = true;
    if (name === "set") {
        const options = settingFields(draft.context.definitions);
        const setting = [...options.keys()].find(k => k.toLowerCase() === field.name?.toLowerCase());
        const select = dropdown(Object.fromEntries([...options.keys()].map(k => [k, k])), setting ?? "", "自定义变量");
        select.setAttribute("aria-label", "设置项");
        select.onchange = () => {
            field.name = select.value || undefined;
            field.value = undefined;
            field.valueType = undefined;
            if (select.value === "voices.connect") draft.setConnections(field, [{ kind: "bracket" }]);
            redraw();
        };
        row.append(select);
        if (setting) {
            custom = false;
            type = options.get(setting)!.type;
            field.valueType = type;
        }
    }
    if ((raw && custom) || (extra && name === "voice")) {
        key.setAttribute("aria-label", title + "名称");
        key.placeholder = name === "set" ? "变量名" : param ? "形参名" : "歌词名（可选）";
        key.value = field.name ?? (param ? field.value ?? "" : "");
        key.required = raw;
        if (raw) key.pattern = IDENT_RE.source;
        key.oninput = () => {
            draft.setExtraName(field, key.value);
            refresh();
        };
        row.append(key);
    }
    if (custom && (raw || arg.type === "any")) {
        const types = param ? { raw: "必填参数", ...valueTypes } : valueTypes;
        const picker = dropdown(types, type);
        picker.setAttribute("aria-label", title + "类型");
        picker.onchange = () => {
            field.valueType = picker.value as FunctionArgDef["type"];
            field.value = undefined;
            if (param) draft.setExtraName(field, key.value);
            if (field.valueType === "content") draft.setContent(field, "");
            redraw();
        };
        row.append(picker);
    }

    const tools = document.createElement("div");
    tools.className = "field-tools";
    if (name === "set" && field.name?.toLowerCase() === "voices.connect") {
        row.append(renderConnections(draft, field, redraw));
    } else if (type === "content") {
        const open = button(draft.content(field) ? "定位" : "填写", () => edit(field, title));
        row.append(caption, open);
    } else if (type !== "raw") {
        const label = scalarControl(field, draft, title, choices, tools, properties);
        label.prepend(caption);
        row.append(label);
    }
    if (extra) tools.append(button("移除", () => {
        draft.fields.splice(draft.fields.indexOf(field), 1);
        redraw();
    }));
    if (tools.childElementCount) row.append(tools);
    if (name === "page" && keyName === "height") {
        const description = document.createElement("small");
        description.textContent = "0 为自动高度";
        row.append(description);
    }
    return row;
}

/** 插入与属性面板共用字段渲染，宿主负责提交事务和谱面定位 */
export function renderFunctionFields(
    container: HTMLElement, draft: FunctionDraft, editContent: EditContent,
    renderer?: FunctionFormRenderer, properties?: Properties,
) {
    const { def } = draft.site;
    const { apply, effective } = properties ?? {};
    const fields = document.createElement("div");
    fields.className = "function-fields";
    container.append(fields);
    function redraw() {
        fields.replaceChildren();
        function renderFields(choices: Readonly<Record<string, Choices>> = {}) {
            if (properties && def.extraArgs === "content") renderLayers(fields, draft, editContent, properties);
            let group = fields;
            for (const entry of draft.fields) {
                if (entry.extra && entry.arg.type === "content") continue;
                const key = entry.arg.name ?? "";
                if (effective && pageSections[key]) {
                    group = document.createElement("div");
                    group.className = "page-fields";
                    const heading = document.createElement("h3");
                    heading.textContent = pageSections[key];
                    fields.append(heading, group);
                }
                group.append(renderField(entry, draft, choices[key], editContent, apply ?? redraw, properties));
            }
            if (def.extraArgs && def.extraArgs !== "label" && def.extraArgs !== "content") {
                fields.append(button("+ 添加" + (extraTitles[draft.name] ?? "参数"), () => { draft.addField(); redraw(); }));
            }
        }
        const render = renderer ?? (Object.hasOwn(builtins, draft.name) ? builtins[draft.name] : undefined);
        if (render) render({ draft, container: fields, renderFields, editContent, refresh });
        else renderFields();
    }
    if (apply) {
        fields.onchange = apply;
        fields.addEventListener("keydown", event => {
            if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
                event.preventDefault();
                event.target.blur();
            }
        });
    }
    redraw();
}

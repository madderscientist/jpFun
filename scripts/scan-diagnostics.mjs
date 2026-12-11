// 扫描 packages/*/src 下的全部 E_* / W_* 诊断码，提取严重级别、来源模块、占位参数、
// 默认消息模板及 strict 对应关系，供文档参考页构建时使用，并校验不存在漏提取的诊断码。
//
//   node scripts/scan-diagnostics.mjs [output.json]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Astro 预渲染阶段在 dist/.prerender/chunks 下执行，需从当前目录向上查找工作区根目录
function findWorkspaceRoot(start = process.cwd()) {
    let dir = path.resolve(start);
    while (!fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
        const parent = path.dirname(dir);
        if (parent === dir) return fileURLToPath(new URL("..", import.meta.url));
        dir = parent;
    }
    return dir;
}

const ROOT = findWorkspaceRoot();

// 函数源码目录名与对外 DSL 函数名不一致时的显示映射
const DIR_LABELS = {
    arpeggio: "@arp",
    up: "@up / @down",
};

// 词法切分：用正则快速跳过注释并提取普通字符串、词法单元和关键界符；
// 模板字符串（可能含嵌套 `${...}` 与反引号）和 `/`（需区分正则字面量与除法）在扫描循环中专门处理。
const TOKEN_RE = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\w$]+|[`{}()[\],?:=;&|/]/gs;
const REGEX_LITERAL_RE = /\/(?![/*])(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\\r\n])+\/[a-z]*/y;
const REGEX_PRECEDERS = new Set(["=", "(", "[", ",", ":", "?", "{", ";", "&", "|", "return", "throw", "case"]);

function skipQuoted(src, start) {
    const quote = src[start];
    let i = start + 1;
    while (i < src.length && src[i] !== quote) {
        i += src[i] === "\\" ? 2 : 1;
    }
    return i + 1;
}

// 读取完整模板字符串终点，正确跨过 ${...} 内部嵌套的花括号、引号字符串与子模板字符串
function skipTemplate(src, start) {
    let i = start + 1;
    while (i < src.length && src[i] !== "`") {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === "$" && src[i + 1] === "{") {
            i += 2;
            let depth = 1;
            while (i < src.length && depth > 0) {
                const ch = src[i];
                if (ch === "\\") { i += 2; continue; }
                if (ch === '"' || ch === "'") { i = skipQuoted(src, i); continue; }
                if (ch === "`") { i = skipTemplate(src, i); continue; }
                if (ch === "{") depth++;
                else if (ch === "}") depth--;
                i++;
            }
            continue;
        }
        i++;
    }
    return i + 1;
}

function tokenize(src) {
    const tokens = [];
    let prev = "";
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(src)) !== null) {
        const t = m[0];
        if (t[0] === "/" && t.length > 1) continue;
        if (t === "`") {
            const end = skipTemplate(src, m.index);
            const raw = src.slice(m.index, end);
            TOKEN_RE.lastIndex = end;
            tokens.push(raw);
            prev = raw;
            continue;
        }
        if (t === "/") {
            if (!prev || REGEX_PRECEDERS.has(prev)) {
                REGEX_LITERAL_RE.lastIndex = m.index;
                if (REGEX_LITERAL_RE.exec(src)) {
                    TOKEN_RE.lastIndex = REGEX_LITERAL_RE.lastIndex;
                    prev = "/re/";
                    continue;
                }
            }
            prev = "/";
            continue;
        }
        prev = t;
        if (t !== ";" && t !== "&" && t !== "|") tokens.push(t);
    }
    return tokens;
}

function unquote(raw) {
    return raw.slice(1, -1).replace(/\\(.)/gs, (_, ch) => {
        if (ch === "n") return "\n";
        if (ch === "t") return "\t";
        if (ch === "r") return "\r";
        if ("\\'\"`$".includes(ch)) return ch;
        return `\\${ch}`;
    });
}

function walkTsFiles(dir, out = []) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "test" || ent.name === "dist" || ent.name === "node_modules") continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkTsFiles(full, out);
        else if (ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) out.push(full);
    }
    return out.sort();
}

function lookupScope(scopes, name) {
    for (let i = scopes.length - 1; i >= 0; i--) {
        if (scopes[i].has(name)) return scopes[i].get(name);
    }
    return undefined;
}

// 解析单个字符串 token：支持普通字符串、局部常量插值模板（如 `${msg}，已回退`）和块级常量引用。
// 普通引号中的 "${name}"（如 @symbol 提示里的符号前缀 $ 与占位符 {name}）属于字面文本，不做插值展开。
function evalStringToken(tok, scopes) {
    if (!tok) return undefined;
    if (tok[0] === '"' || tok[0] === "'") return unquote(tok);
    if (tok[0] === "`") {
        if (/\$\{(?!\w+\})/.test(tok)) return undefined;
        return unquote(tok).replace(/\$\{(\w+)\}/g, (_, key) => lookupScope(scopes, key) ?? `{${key}}`);
    }
    if (/^[A-Za-z_$]/.test(tok)) return lookupScope(scopes, tok);
    return undefined;
}

// 解析诊断消息参数：递归展开顶层条件三元表达式（cond ? a : b）的所有分支文本
function evalMessages(tokens, scopes) {
    if (!tokens?.length) return [];
    let depth = 0, questionIdx = -1, nestedQuestions = 0;
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === "(" || t === "[" || t === "{") depth++;
        else if (t === ")" || t === "]" || t === "}") depth--;
        else if (depth !== 0) continue;
        else if (t === "?") {
            if (questionIdx < 0) questionIdx = i;
            else nestedQuestions++;
        } else if (t === ":" && questionIdx >= 0) {
            if (nestedQuestions === 0) {
                return [
                    ...evalMessages(tokens.slice(questionIdx + 1, i), scopes),
                    ...evalMessages(tokens.slice(i + 1), scopes),
                ];
            }
            nestedQuestions--;
        }
    }
    if (tokens.length === 1) {
        const value = evalStringToken(tokens[0], scopes);
        if (value !== undefined) return [value];
    }
    return [];
}

// 从调用左括号位置按顶层逗号切分实参 token 列表
function splitCallArgs(tokens, openParenIdx) {
    const args = [];
    let cur = [], depth = 1;
    for (let i = openParenIdx + 1; i < tokens.length && depth > 0; i++) {
        const t = tokens[i];
        if (t === "(" || t === "[" || t === "{") depth++;
        else if (t === ")" || t === "]" || t === "}") {
            if (--depth === 0) {
                if (cur.length) args.push(cur);
                break;
            }
        } else if (t === "," && depth === 1) {
            args.push(cur);
            cur = [];
            continue;
        }
        cur.push(t);
    }
    return args;
}

// 根据源码相对路径与诊断码前缀归类所属包或 DSL 函数
function classifySource(relPath, code) {
    if (relPath.startsWith("packages/convert/")) return "@jpfun/convert";
    if (relPath.startsWith("packages/editor-tools/")) return "@jpfun/editor-tools";
    if (relPath === "packages/jpfun/src/diagnostic.ts") return "核心 / 语法";
    if (relPath === "packages/jpfun/src/functions/ASTtypes.ts") return "函数通用";
    if (relPath.startsWith("packages/jpfun/src/playback/")) return "播放编译";
    const m = /^packages\/jpfun\/src\/functions\/([^/]+)\/([^/]+)$/.exec(relPath);
    if (!m) return "jpfun";
    const [, dir, file] = m;
    // beam 目录同时承载 @beam 与 @div；voice 目录同时承载单声部 @voice 与多声部 @voices
    if (dir === "beam" && code.startsWith("E_DIV_")) return "@div";
    if (dir === "voice") return file === "voice.ts" && !code.startsWith("W_VOICES_") ? "@voice" : "@voices";
    return DIR_LABELS[dir] ?? `@${dir}`;
}

export function scanDiagnostics(rootDir = ROOT) {
    const groundTruth = new Set();
    const records = new Map();

    const addEntry = (code, severity, messages, relPath) => {
        let rec = records.get(code);
        if (!rec) {
            rec = { code, severity, sources: new Set(), params: new Set(), messages: new Set() };
            records.set(code, rec);
        }
        rec.sources.add(classifySource(relPath, code));
        for (const msg of messages) {
            rec.messages.add(msg);
            // 与 Diagnostic.format 保持同一占位符规则 /\{(\w+)\}/g，自动忽略 {起点-终点} 等中文说明文本
            for (const m of msg.matchAll(/\{(\w+)\}/g)) rec.params.add(m[1]);
        }
    };

    for (const file of walkTsFiles(path.join(rootDir, "packages"))) {
        const src = fs.readFileSync(file, "utf8");
        if (!/[EW]_[A-Z0-9_]+|ErrorDiagnostic|WarningDiagnostic|DIAGNOSTICS/.test(src)) continue;

        // 独立于词法切分收集去注释后的全部 E_* / W_* 字面量，作为完整性自检基准
        for (const m of src.matchAll(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|(["'`])([EW]_[A-Z0-9_]+)\1/g)) {
            if (m[2]) groundTruth.add(m[2]);
        }

        const tokens = tokenize(src);

        const rel = path.relative(rootDir, file).replaceAll("\\", "/");
        // 按花括号维护块级字符串常量表，供同函数内复用的 const msg = "..." 查表展开
        const scopes = [new Map()];

        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t === "{") { scopes.push(new Map()); continue; }
            if (t === "}" && scopes.length > 1) { scopes.pop(); continue; }

            if (tokens[i + 1] === "=" && (tokens[i - 1] === "const" || tokens[i - 1] === "let" || tokens[i - 1] === ",")) {
                const val = evalStringToken(tokens[i + 2], scopes);
                if (val !== undefined) {
                    scopes.at(-1).set(t, val);
                    continue;
                }
            }

            // 1) 标准诊断构造：new ErrorDiagnostic(code, message, span, params?) / new WarningDiagnostic(...)
            if (t === "new" && (tokens[i + 1] === "ErrorDiagnostic" || tokens[i + 1] === "WarningDiagnostic") && tokens[i + 2] === "(") {
                const [codeToks, msgToks] = splitCallArgs(tokens, i + 2);
                const code = evalMessages(codeToks, scopes)[0];
                const messages = evalMessages(msgToks, scopes);
                if (!code || messages.length === 0) {
                    throw new Error(`[scan-diagnostics] 无法从 ${rel} 解析诊断调用：code=${code}`);
                }
                addEntry(code, tokens[i + 1] === "ErrorDiagnostic" ? "error" : "warning", messages, rel);
                continue;
            }

            // 2) MusicXML 导入表驱动诊断：const DIAGNOSTICS = { key: ["KIND", "message"], ... } -> W_MUSICXML_${KIND}
            if (rel.endsWith("musicxml/features.ts") && t === "DIAGNOSTICS" && tokens[i + 1] === "=" && tokens[i + 2] === "{") {
                for (let j = i + 3, depth = 1; j < tokens.length && depth > 0; j++) {
                    if (tokens[j] === "{") depth++;
                    else if (tokens[j] === "}") depth--;
                    else if (depth === 1 && tokens[j + 1] === ":" && tokens[j + 2] === "[") {
                        const kind = evalStringToken(tokens[j + 3], scopes);
                        const msg = evalStringToken(tokens[j + 5], scopes);
                        if (kind && msg) addEntry(`W_MUSICXML_${kind}`, "warning", [msg], rel);
                    }
                }
            }
        }
    }

    // 自检：若源码中新增了非常规写法的 E_* / W_* 诊断码而未被提取，直接中断构建避免文档静默漏项
    const missing = [...groundTruth].filter(code => !records.has(code)).sort();
    if (missing.length > 0) {
        throw new Error(`[scan-diagnostics] 源码中存在未提取到消息模板的诊断码：${missing.join(", ")}`);
    }

    const errors = [];
    const warnings = [];
    for (const rec of [...records.values()].sort((a, b) => a.code.localeCompare(b.code))) {
        const counterpart = `${rec.severity === "error" ? "W_" : "E_"}${rec.code.slice(2)}`;
        const item = {
            code: rec.code,
            severity: rec.severity,
            sources: [...rec.sources],
            params: [...rec.params],
            messages: [...rec.messages],
            strictCounterpart: records.has(counterpart) ? counterpart : null,
        };
        if (item.severity === "error") errors.push(item);
        else warnings.push(item);
    }
    return { errors, warnings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const data = scanDiagnostics();
    if (process.argv[2]) {
        const outPath = path.resolve(process.argv[2]);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    }
    console.log(`[scan-diagnostics] ${data.errors.length + data.warnings.length} codes (${data.errors.length} E_*, ${data.warnings.length} W_*)`);
}

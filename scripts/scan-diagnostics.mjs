// 扫描 packages/*/src 下的全部 E_* / W_* 诊断码，提取严重级别、来源模块、占位参数、
// 默认消息模板及 strict 对应关系，供文档参考页构建时使用，并校验不存在漏提取的诊断码。
//
//   node scripts/scan-diagnostics.mjs [output.json]

import fs from "node:fs";
import { createRequire } from "node:module";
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
const require = createRequire(path.join(ROOT, "apps", "docs", "package.json"));
const ts = require("typescript/ast");
const { API } = require("typescript/sync");

// 函数源码目录名与对外 DSL 函数名不一致时的显示映射
const DIR_LABELS = {
    arpeggio: "@arp",
    up: "@up / @down",
};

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
    return [];
}

function combine(left, right) {
    return left.flatMap(a => right.flatMap(b => {
        const choices = new Map(a.choices);
        for (const [condition, branch] of b.choices) {
            if (choices.has(condition) && choices.get(condition) !== branch) return [];
            choices.set(condition, branch);
        }
        return [{ text: a.text + b.text, choices }];
    }));
}

function evalStringExpression(node, scopes) {
    if (!node) return [];
    if (ts.isStringLiteralLikeNode(node)) return [{ text: node.text, choices: new Map() }];
    if (ts.isIdentifier(node)) return lookupScope(scopes, node.text);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
        ts.isTypeAssertion(node) || ts.isNonNullExpression(node)) {
        return evalStringExpression(node.expression, scopes);
    }
    if (ts.isConditionalExpression(node)) {
        const whenTrue = evalStringExpression(node.whenTrue, scopes)
            .map(value => ({ ...value, choices: new Map([...value.choices, [node, true]]) }));
        const whenFalse = evalStringExpression(node.whenFalse, scopes)
            .map(value => ({ ...value, choices: new Map([...value.choices, [node, false]]) }));
        return whenTrue.length && whenFalse.length ? [...whenTrue, ...whenFalse] : [];
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = evalStringExpression(node.left, scopes);
        const right = evalStringExpression(node.right, scopes);
        return left.length && right.length ? combine(left, right) : [];
    }
    if (ts.isTemplateExpression(node)) {
        let messages = [{ text: node.head.text, choices: new Map() }];
        for (const span of node.templateSpans) {
            let values = evalStringExpression(span.expression, scopes);
            if (values.length === 0 && ts.isIdentifier(span.expression)) {
                values = [{ text: `{${span.expression.text}}`, choices: new Map() }];
            }
            if (values.length === 0) return [];
            messages = combine(messages, values).map(value => ({ ...value, text: value.text + span.literal.text }));
        }
        return messages;
    }
    return [];
}

function collectMusicXmlDiagnostics(node, scopes, rel, addEntry) {
    while (node && (ts.isAsExpression(node) || ts.isTypeAssertion(node) || ts.isParenthesizedExpression(node))) {
        node = node.expression;
    }
    if (!rel.endsWith("musicxml/features.ts") || !ts.isObjectLiteralExpression(node)) return;
    for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property) || !ts.isArrayLiteralExpression(property.initializer)) continue;
        const [kindNode, messageNode] = property.initializer.elements;
        const kind = evalStringExpression(kindNode, scopes)[0]?.text;
        const messages = evalStringExpression(messageNode, scopes).map(value => value.text);
        if (kind && messages.length) addEntry(`W_MUSICXML_${kind}`, "warning", messages, rel);
    }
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

    const files = walkTsFiles(path.resolve(rootDir, "packages")).filter(file =>
        /[EW]_[A-Z0-9_]+|ErrorDiagnostic|WarningDiagnostic|DIAGNOSTICS/.test(fs.readFileSync(file, "utf8")));
    using api = new API();
    using snapshot = api.createSnapshot({
        createPrograms: [{ rootFiles: files, compilerOptions: { noResolve: true, noLib: true, types: [] } }],
    });
    const [program] = snapshot.operation.createdPrograms;
    const [issue] = program.getSyntacticDiagnostics();
    if (issue) {
        const rel = path.relative(rootDir, issue.fileName).replaceAll("\\", "/");
        const { line, character } = issue.startPosition;
        throw new Error(`[scan-diagnostics] 无法解析 ${rel}:${line + 1}:${character + 1}：${issue.text}`);
    }

    for (const file of files) {
        const rel = path.relative(rootDir, file).replaceAll("\\", "/");
        const sourceFile = program.getSourceFile(file);
        if (!sourceFile) throw new Error(`[scan-diagnostics] 无法读取 ${rel} 的语法树`);

        const scopes = [new Map()];
        const visit = node => {
            if (ts.isStringLiteralLikeNode(node) && /^[EW]_[A-Z0-9_]+$/.test(node.text)) {
                groundTruth.add(node.text);
            }

            const createsScope = ts.isFunctionLike(node) || ts.isBlock(node) || ts.isModuleBlock(node) ||
                ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isSwitchStatement(node);
            if (createsScope) {
                scopes.push(new Map());
                if (ts.isFunctionLike(node)) {
                    for (const parameter of node.parameters) {
                        if (ts.isIdentifier(parameter.name)) scopes.at(-1).set(parameter.name.text, []);
                    }
                }
            }

            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
                const values = evalStringExpression(node.initializer, scopes);
                scopes.at(-1).set(node.name.text, values);
                if (node.name.text === "DIAGNOSTICS") {
                    collectMusicXmlDiagnostics(node.initializer, scopes, rel, addEntry);
                }
            }

            if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) &&
                (node.expression.text === "ErrorDiagnostic" || node.expression.text === "WarningDiagnostic")) {
                const code = evalStringExpression(node.arguments?.[0], scopes)[0]?.text;
                const messages = evalStringExpression(node.arguments?.[1], scopes).map(value => value.text);
                if (!code || messages.length === 0) {
                    throw new Error(`[scan-diagnostics] 无法从 ${rel} 解析诊断调用：code=${code}`);
                }
                addEntry(code, node.expression.text === "ErrorDiagnostic" ? "error" : "warning", messages, rel);
            }

            ts.visitEachChild(node, visit);
            if (createsScope) {
                scopes.pop();
            }
            return node;
        };
        visit(sourceFile);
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

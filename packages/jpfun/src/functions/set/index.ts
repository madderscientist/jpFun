import { type ASTNodeBase, type BuiltinFunction, type FunctionArgs, type SourceSpan, ASTFunctionNode, type ASTFunctionClass, type FunctionDef, type paramType, primaryName, resolveArgDef, resolveSetting, type Value } from "../ASTtypes.js";
import { WarningDiagnostic } from "../../diagnostic.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { formatLength } from "../../parser/parse-utils/length-utils.js";
import { ParserContext } from "../../parser/parserContext.js";
import { IDENT_RE, evalArg, isContentValue } from "../../parser/evalExpr.js";
import type { GrammarArgument } from "../../parser/grammarType.js";

export class SetNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["set"],
        description: "设置局部默认值",
        details: `\
~~~jpfun
@set(fontsize=20, strict=true)
{ @set(note.octave=5, note.color=#f00) C D E }
~~~
接受命名参数，可一次设置多项：
- **系统选项**：如 \`fontsize=20\` 将字号设为 20px，\`strict=true\` 开启严格模式；右值留空（如 \`fontsize=\`）恢复内置默认值
- **函数默认参数**：按 \`函数主名.参数名=值\` 书写，例如 \`note.octave=5\`、\`note.color=#f00\`；显式传参优先；右值留空（如 \`note.color=\`）恢复内置默认值
- **自定义变量**按表达式取值，如 \`@set(gap=2em, motif={1 2 3}, part=@gap / 1em)\`，之后可写 \`@text("第" + @part + "段")\`

设置从当前位置起生效，限于当前作用域及其子作用域；离开内容块后恢复外层设置。它按源码作用域解析，与演奏时间无关。`,
        extraArgs: "raw" as const,
        args: []
    };

    /** 静态设置按声明读取，自定义变量按表达式读取 */
    static rawArgSyntax(key: string | number, functions: ReadonlyMap<string, BuiltinFunction>): paramType {
        if (typeof key !== "string") return "any";
        if (Object.hasOwn(ParserContext.systemVariables, key)) return ParserContext.systemVariables[key].type;
        return resolveSetting(functions, key)?.[1].type ?? "any";
    }

    /** 返回规范名和声明类型。自定义变量没有声明，不能用空右值恢复默认 */
    private static resolveTarget(ctx: ParserContext, key: string, nameSpan: SourceSpan): [string, paramType?] | null {
        const dot = key.lastIndexOf(".");
        if (dot < 0 && ctx.functions.has(key)) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_SET_FUNCTION_NAME",
                '@set 的名字 "{key}" 与内置函数同名，请换个名字；将被忽略',
                nameSpan,
                { key },
            )); return null;
        }
        if (dot < 0) {
            if (Object.hasOwn(ParserContext.systemVariables, key)) return [key, ParserContext.systemVariables[key].type];
            // 表达式按词读名字，@my-var 是减法，这样的名字绑定了也读不出来
            if (IDENT_RE.test(key)) return [key];
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_SET_INVALID_NAME",
                '自定义变量名 "{key}" 须以字母或下划线开头，只含字母、数字和下划线；将被忽略',
                nameSpan,
                { key },
            )); return null;
        }

        const setting = resolveSetting(ctx.functions, key);
        if (setting) return [setting[0], setting[1].type];
        const fn = key.slice(0, dot), arg = key.slice(dot + 1);
        const def = ctx.functions.get(fn)?.def;
        ctx.diagnostics.push(new WarningDiagnostic(
            "W_SET_UNKNOWN_TARGET",
            !def ? '@set 的目标 "{key}" 无效：没有函数 @{fn}，将被忽略'
                : !resolveArgDef(def, arg, -1) ? '@set 的目标 "{key}" 无效：@{fn} 没有名为 "{arg}" 的参数，将被忽略'
                : '@set 不能为 "{key}" 设默认值（内容和标签参数不能设默认值），将被忽略',
            nameSpan,
            { key, fn, arg },
        )); return null;
    }

    /** AST 只保留设置值与序列化所需的源码位置，函数闭包和乐谱子树留在求值环境中 */
    readonly args = new Map<string, ReturnType<typeof storedValue>>();

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        for (const [key, value] of args) {
            const { info: arg, expr } = value as GrammarArgument;
            if (typeof key !== "string") {
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_SET_POSITIONAL_ARG",
                    "@set 不接收位置参数，第 {index} 个位置参数将被忽略",
                    arg.span,
                    { index: key + 1 },
                )); continue;
            }
            const target = SetNode.resolveTarget(ctx, key, arg.nameSpan ?? arg.span);
            if (target === null) continue;
            const [k, type] = target;
            if (!expr && !type) {
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_SET_INVALID_VALUE",
                    '@set 的参数 "{key}" 值解析失败，将被忽略',
                    arg.valueSpan,
                    { key },
                ));
                continue;
            }
            const v = expr && evalArg(ctx, expr, type ?? "any", false);
            if (v === null) continue;
            ctx.setVariable(k, v);
            this.args.set(k, storedValue(v, arg.valueSpan));
        }
    }

    override toString(source: string) {
        return `@set(${Array.from(this.args, ([key, value]) => {
            const text = value === undefined ? ""
                : typeof value === "string" ? quoteSourceString(value)
                : typeof value !== "object" ? value
                : "name" in value ? "@" + value.name
                : "px" in value ? formatLength(value)
                : value.braces ? `{${source.slice(value.start, value.end)}}` : source.slice(value.start, value.end);
            return `${key}=${text}`;
        }).join(", ")})`;
    }
}

function storedValue(value: Value | undefined, span: SourceSpan) {
    if (isContentValue(value)) {
        const first = value.nodes[0];
        const bound = typeof first === "object" && first.kind === "call" && !first.typed && first.info.dynamic && first.target;
        return value.params || bound ? { ...span, braces: false } : { start: value.start, end: value.end, braces: true };
    }
    if (!value || typeof value !== "object" && typeof value !== "function" || "px" in value) return value;
    const fn = value as BuiltinFunction;
    return fn.def ? { name: primaryName(fn.def) } : { ...(fn.span ?? span), braces: false };
}

SetNode satisfies ASTFunctionClass;
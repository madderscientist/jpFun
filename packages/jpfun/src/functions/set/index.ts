import { type ASTNodeBase, type BuiltinFunction, type FunctionArgs, type SourceSpan, ASTFunctionNode, type ASTFunctionClass, type FunctionDef, type LengthValue, type paramType, primaryName, resolveArgDef, resolveSetting, type Value } from "../ASTtypes.js";
import { WarningDiagnostic } from "../../diagnostic.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { formatLength } from "../../parser/parse-utils/length-utils.js";
import { ParserContext } from "../../parser/parserContext.js";
import { IDENT_RE, isContentValue, typeOf } from "../../parser/evalExpr.js";
import type { CallArgumentInfo } from "../../parser/grammarType.js";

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
- **自定义变量**：其余名字定义变量，如 \`@set(gap=2em, motif={1 2 3}, n=@gap / 1em)\`（须提供值）
- **表达式**：参数不是该类型的字面量时按表达式求值，支持 \`+ - * /\`、比较、\`&& || !\` 和括号，如 \`@set(note.octave=@note.octave + 1)\`、\`@text("第" + @n + "段")\`

设置从当前位置起生效，限于当前作用域及其子作用域；离开内容块后恢复外层设置。它按源码作用域解析，与演奏时间无关。`,
        extraArgs: "raw" as const,
        args: []
    };

    /** 值的类型由目标参数决定：`函数名.参数名` 查该函数的声明，无点号的是系统变量；自定义变量为 any，按表达式求值。第三项标明是否允许空右值恢复默认 */
    private static resolveTarget(ctx: ParserContext, key: string, nameSpan: SourceSpan): [string, Exclude<paramType, "raw">, boolean] | null {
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
            if (Object.hasOwn(ParserContext.systemVariables, key)) return [key, ParserContext.systemVariables[key].type, true];
            // 表达式按词读名字，@my-var 是减法，这样的名字绑定了也读不出来
            if (IDENT_RE.test(key)) return [key, "any", false];
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_SET_INVALID_NAME",
                '自定义变量名 "{key}" 须以字母或下划线开头，只含字母、数字和下划线；将被忽略',
                nameSpan,
                { key },
            )); return null;
        }

        const setting = resolveSetting(ctx.functions, key);
        if (setting) return [setting[0], setting[1].type as Exclude<paramType, "raw">, true];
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

    /** 内容变量的值是未展开的内容值，同时保留右侧原文区间供不可等价重建时回退；value 为 undefined 表示恢复内置默认 */
    args = new Map<string, { value: Value | undefined; span: SourceSpan }>();

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        for (const [key, value] of args) {
            const arg = value as CallArgumentInfo;
            if (typeof key !== "string") {
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_SET_POSITIONAL_ARG",
                    "@set 不接收位置参数，第 {index} 个位置参数将被忽略",
                    arg.span,
                    { index: key + 1 },
                )); continue;
            }
            const target = SetNode.resolveTarget(ctx, key.toLowerCase(), arg.nameSpan ?? arg.span);
            if (target === null) continue;
            const [k, type, resettable] = target;
            let v: Value | undefined;
            if (arg.valueSpan.start < arg.valueSpan.end) {
                const parsed = ctx.parseArgWithType(arg.valueSpan, type) as Value | null;   // resolveTarget 已排除内容、标签与 raw，得到的不是节点
                if (parsed === null) continue;
                v = parsed;
            } else if (!resettable) {
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_SET_INVALID_VALUE",
                    '@set 的参数 "{key}" 值解析失败，将被忽略',
                    arg.valueSpan,
                    { key },
                ));
                continue;
            }
            ctx.setVariable(k, v);
            this.args.set(k, { value: v, span: arg.valueSpan });
        }
    }

    override toString(source: string) {
        return `@set(${Array.from(this.args, ([key, { value, span }]) => {
            if (value === undefined) return `${key}=`;
            // 内置函数有 def；@fun 的值有 span，外部注入的函数可能没有，退回右侧原文
            const fn = value as BuiltinFunction, fnSpan = fn.span ?? span;
            const text = typeof value === "string" ? quoteSourceString(value)
                : typeOf(value) === "function" ? fn.def ? `@${primaryName(fn.def)}` : source.slice(fnSpan.start, fnSpan.end)
                : isContentValue(value) ? value.params ? source.slice(span.start, span.end) : `{${source.slice(value.start, value.end)}}`
                : typeof value !== "object" ? value
                : formatLength(value as LengthValue);
            return `${key}=${text}`;
        }).join(", ")})`;
    }
}

SetNode satisfies ASTFunctionClass;
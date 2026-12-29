import { argValues, type BuiltinFunction, type Callable, type FunctionArgDef, type Value } from "../ASTtypes.js";
import { Diagnostic } from "../../diagnostic.js";
import { evalExpr, IDENT_RE } from "../../parser/evalExpr.js";
import { ParserContext } from "../../parser/parserContext.js";

export const FunFunction: BuiltinFunction = {
    def: {
        name: ["fun"],
        description: "定义函数",
        details: `\
~~~jpfun
% 默认升高八度
@set(oct = @fun({ @set(note.octave = @note.octave + @d) @body() }, body, d=1))
C D E @oct({C D E}) @oct({C D E}, -1)
~~~
写作 \`@fun(函数体, 形参…, 形参=默认值…)\`，返回函数值，用 \`@set\` 命名后调用。
- **返回值**：没有 \`return\`，每次调用求值函数体表达式，结果即为返回值；乐谱中调用时，乐谱值就地展开，其他值警告并忽略
- **形参与作用域**：形参作为额外参数写在函数体后（默认值在定义时求值）；实参在调用处求值，自由变量与设置按调用处查找，返回的乐谱记住本次形参`,
        extraArgs: "raw",
        args: [
            { type: "any", default: null, description: "函数体表达式，每次调用时求值，结果即返回值；`{…}` 是内容值" },
        ],
    },

    rawArgSyntax: key => typeof key === "string" ? "any" : "identifier",

    evaluate(ctx, call): Callable {
        const [first, ...params] = call.args;
        const body = first?.info.name ? undefined : first?.expr;
        if (!body) throw Diagnostic.error.MissingArg(call.info.name, 0, call.span);
        const args: FunctionArgDef[] = [];
        for (const { info: { name: keyword, nameSpan, valueSpan }, expr } of params) {
            const r = nameSpan ?? valueSpan;
            const id = keyword ?? (expr && evalExpr(ctx, expr));
            const name = typeof id === "string" ? id.toLowerCase() : "";
            if (!IDENT_RE.test(name) || ctx.functions.has(name) || Object.hasOwn(ParserContext.systemVariables, name)
                || args.some(arg => arg.name === name)) throw Diagnostic.error.FunParam(name, r);
            // 命名参数是带默认值的形参，默认值在定义时求值
            if (nameSpan && !expr) throw Diagnostic.error.ExprIncomplete(valueSpan);
            args.push({ name, type: "any", default: nameSpan ? evalExpr(ctx, expr!) : null });
        }
        const def = { args };
        return {
            span: call.span,
            evaluate(callCtx, invokeCall) {
                const values = argValues(def, callCtx.resolveArgs(def, invokeCall)!, callCtx, invokeCall.info.name, invokeCall.span);
                const bound = Object.fromEntries(args.map((arg, i) => [arg.name!, values[i] as Value]));
                return evalExpr(callCtx.enter(invokeCall.span, bound), body);
            },
        };
    },
};

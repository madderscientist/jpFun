import { argValues, type BuiltinFunction, type Callable, type FunctionArgDef, type Value } from "../ASTtypes.js";
import { Diagnostic } from "../../diagnostic.js";
import { evalExpr, IDENT_RE } from "../../parser/evalExpr.js";
import { ParserContext } from "../../parser/parserContext.js";

export const FnFunction: BuiltinFunction = {
    def: {
        name: ["fn"],
        description: "定义函数",
        details: `\
~~~jpfun
@set(fact = @fn(@if(@k < 2, 1, @k * @fact(@k - 1)), k))
@text("5! = " + @fact(5))
@set(rise = @fn({ @note("" + @i) @if(@i < @to, { @rise(@i + 1, @to) }, {}) }, i, to=5))
@rise(1)
~~~
写作 \`@fn(函数体, 形参…, 形参=默认值…)\`，得到一个函数值，用 \`@set\` 起名后按名调用，如 \`@fact(5)\`。
- **函数体**在每次调用时才求值，结果就是调用的值。它是一个表达式：\`{…}\` 是内容值，在乐谱中调用时就地展开
- **形参**是位置参数，写名字本身；\`形参=默认值\` 的默认值在定义时求值。形参名的规则同 \`@set\` 的自定义变量，且不能与系统变量或其他形参同名
- **调用**时实参在调用处求值，类型不限；函数体中的名字和设置按调用处查找，函数可以按名调用自己
- 函数体中得到的乐谱记下本次的形参，存起来到别处展开时仍读到这次的实参
- 函数值可以传给形参，在函数体中写 \`@f(…)\` 调用`,
        extraArgs: "raw",
        args: [],
    },

    evaluate(ctx, call): Callable {
        const [first, ...params] = call.args;
        const body = first && !first.nameSpan ? first.valueSpan : undefined;
        if (!body || body.start >= body.end) throw Diagnostic.error.MissingArg(call.name, 0, call.span);
        const args: FunctionArgDef[] = [];
        for (const { nameSpan, valueSpan } of params) {
            const r = nameSpan ?? valueSpan;
            const name = ctx.source.slice(r.start, r.end).toLowerCase();
            if (!IDENT_RE.test(name) || ctx.functions.has(name) || Object.hasOwn(ParserContext.systemVariables, name)
                || args.some(arg => arg.name === name)) throw Diagnostic.error.FnParam(name, r);
            // 命名参数是带默认值的形参，默认值在定义时求值
            args.push({ name, type: "any", default: nameSpan ? evalExpr(ctx, valueSpan) : null });
        }
        const def = { args };
        return {
            span: call.span,
            evaluate(callCtx, invokeCall) {
                const values = argValues(def, callCtx.resolveArgs(def, invokeCall), callCtx, invokeCall.name, invokeCall.span);
                const bound = Object.fromEntries(args.map((arg, i) => [arg.name!, values[i] as Value]));
                return evalExpr(callCtx.enter(invokeCall.span, bound), body);
            },
        };
    },
};

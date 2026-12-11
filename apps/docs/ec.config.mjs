import { defineEcConfig } from "@astrojs/starlight/expressive-code";
import { jpfunLanguage, jpfunSyntaxPlugin } from "./src/jpfun-language.mjs";

export default defineEcConfig({
  shiki: { langs: [jpfunLanguage] },
  plugins: [jpfunSyntaxPlugin()],
});

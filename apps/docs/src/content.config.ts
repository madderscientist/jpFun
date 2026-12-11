import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineCollection } from "astro:content";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";

const base = docsLoader();

export const collections = {
  docs: defineCollection({
    schema: docsSchema(),
    loader: {
      name: "jpfun-docs-loader",
      async load(ctx) {
        await base.load(ctx);
        const fileURL = new URL("../../packages/jpfun/grammar.md", ctx.config.root);
        const sync = async () => {
          const rendered = await ctx.renderMarkdown(await readFile(fileURL, "utf8"), { fileURL });
          const id = "docs/reference/grammar";
          const filePath = "src/content/docs/docs/reference/grammar.md";
          const data = await ctx.parseData({ id, data: rendered.metadata?.frontmatter ?? {}, filePath });
          ctx.store.set({ id, data, filePath, rendered });
        };
        await sync();
        const realPath = fileURLToPath(fileURL);
        ctx.watcher?.add(realPath);
        ctx.watcher?.on("change", (p) => p === realPath && void sync());
      },
    },
  }),
};
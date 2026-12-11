import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
/** Classes set only as hooks (structure or queries), with no rule of their own on purpose. */
const UNSTYLED = new Set(["verso-artifact", "verso-map-edges", "verso-map-nodes", "verso-suggestion-card"]);

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

/** Static `verso-*` class names from cls:, addClass, setClass, toggleClass and classList calls. */
function classesSetInSource(): Map<string, string> {
  const site = /(?:\bcls:\s*|\b(?:addClass|setClass|toggleClass|removeClass)\(\s*|classList\.(?:add|toggle|remove)\(\s*)(["'`])((?:(?!\1)[\s\S])*)\1/g;
  const found = new Map<string, string>();
  for (const file of sourceFiles(path.join(ROOT, "src"))) {
    for (const m of fs.readFileSync(file, "utf8").matchAll(site)) {
      const literal = m[2].replace(/\$\{[^}]*\}/g, " ");
      for (const cls of literal.match(/(?<![\w-])verso-[a-z0-9-]*[a-z0-9](?![\w-])/g) ?? []) {
        if (!found.has(cls)) found.set(cls, path.relative(ROOT, file));
      }
    }
  }
  return found;
}

describe("styles.css coverage", () => {
  it("keeps a rule for every verso-* class the plugin renders", () => {
    const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
    const used = classesSetInSource();
    expect(used.size).toBeGreaterThan(80);
    const missing = [...used]
      .filter(([cls]) => !UNSTYLED.has(cls) && !new RegExp(`\\.${cls}(?![\\w-])`).test(css))
      .map(([cls, file]) => `${cls} (${file})`);
    expect(missing).toEqual([]);
  });
});

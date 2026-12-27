import { generateMarkdown, markdownFromHtml } from "../../src/generate.ts";
(globalThis as unknown as { __fromHtml: typeof markdownFromHtml }).__fromHtml = markdownFromHtml;
(globalThis as unknown as { __gen: typeof generateMarkdown }).__gen = generateMarkdown;

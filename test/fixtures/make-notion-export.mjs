// Regenerates test/fixtures/notion-export. Run: node test/fixtures/make-notion-export.mjs
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";

const root = join(dirname(fileURLToPath(import.meta.url)), "notion-export");
const hex = (n) => `0123456789abcdef0123456789abcd${n.toString(16).padStart(2, "0")}`;
const H = {
  welcome: hex(1), work: hex(2), projects: hex(3), launch: hex(4), visuals: hex(5),
  tasks: hex(6), milk: hex(7), report: hex(8), cafe: hex(9), notesWork: hex(10),
  personal: hex(11), notesPersonal: hex(12), archive: hex(13), zipped: hex(14),
};
const enc = (s) => s.split("/").map(encodeURIComponent).join("/");

// 1x1 red PNG.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

const launchPath = `Work ${H.work}/Projects ${H.projects}/Launch ${H.launch}.md`;
const picPath = `Visuals ${H.visuals}/pic.png`;

const files = {
  [`Welcome ${H.welcome}.md`]: `# Welcome

Start here.

- [Launch plan](${enc(launchPath)})
- [Café](${enc(`Café ñandú ${H.cafe}.md`)})
- [Plain](Plain%20Page.md)
- [Tasks](${enc(`Tasks ${H.tasks}.csv`)})
- [Notion](https://www.notion.so/help)
- [Mail](mailto:someone@example.com)
- [Top](#welcome)

![The picture](${enc(picPath)})

![Gone](missing.png)
`,
  [launchPath]: `# Launch

Back to [Welcome](../../${enc(`Welcome ${H.welcome}.md`)}).
`,
  [`Visuals ${H.visuals}.md`]: `# Visuals

![pic](${enc(picPath)})
`,
  [picPath]: png,
  [`Work ${H.work}/Notes ${H.notesWork}.md`]: `# Notes

Work notes.
`,
  [`Personal ${H.personal}/Notes ${H.notesPersonal}.md`]: `# Notes

Personal notes.
`,
  [`Café ñandú ${H.cafe}.md`]: `# Café ñandú

Un apunte con acentos.
`,
  "Plain Page.md": `No heading and no id in the file name.
`,
  [`Tasks ${H.tasks}.csv`]: `﻿Name,Status,Notes\r
Buy milk,Done,"Whole, not skim"\r
Write report,In progress,"Says ""draft""\nsecond line | piped"\r
`,
  [`Tasks ${H.tasks}_all.csv`]: `﻿Name,Status,Notes,Created\r
Buy milk,Done,"Whole, not skim",2026-01-01\r
Write report,In progress,x,2026-01-02\r
`,
  [`Tasks ${H.tasks}/Buy milk ${H.milk}.md`]: `# Buy milk

Status: Done
`,
  [`Tasks ${H.tasks}/Write report ${H.report}.md`]: `# Write report

Status: In progress
`,
  "Export-Part-2.zip": zipSync({
    [`Archive ${H.archive}/Zipped Page ${H.zipped}.md`]: strToU8(`# Zipped Page

From the inner zip. See [Welcome](../${enc(`Welcome ${H.welcome}.md`)}).
`),
  }, { mtime: new Date("2026-01-01T12:00:00Z") }),
};

rmSync(root, { recursive: true, force: true });
for (const [path, data] of Object.entries(files)) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
}
console.log(`Wrote ${Object.keys(files).length} files to ${root}`);

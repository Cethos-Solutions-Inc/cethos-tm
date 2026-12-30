// Trados round-trip: npx tsx smoke/sdl-roundtrip.ts
// Synthetic fixture shaped like a Trados return package (no client content).
import assert from "node:assert/strict";
import JSZip from "jszip";
import { XMLValidator } from "fast-xml-parser";
import { parseSdlPackage, rebuildSdlPackage } from "../src/lib/xliff/sdl-package";
import { parseSdlXliff } from "../src/lib/xliff/sdlxliff";
import { spliceSdlXliff } from "../src/lib/xliff/sdl-segments";

const HEAD = `\uFEFF<?xml version="1.0" encoding="utf-8"?><xliff xmlns:sdl="http://sdl.com/FileTypes/SdlXliff/1.0" xmlns="urn:oasis:names:tc:xliff:document:1.2" version="1.2">`;
const seg = (id: string, attrs = `conf="Translated" origin="mt" origin-system="X" percent="74"`) =>
  `<sdl:seg id="${id}" ${attrs}><sdl:value key="created_by">A</sdl:value></sdl:seg>`;

const DE = `${HEAD}<file original="a.docx" source-language="en-CA" target-language="de-DE"><body>
<trans-unit id="u0"><source><x id="9"/></source><seg-source><x id="9"/></seg-source><target><x id="9"/></target></trans-unit>
<trans-unit id="u1"><source><g id="1">Dear Ann,</g> Bye.</source><seg-source><mrk mtype="seg" mid="1"><g id="1">Dear Ann,</g></mrk> <mrk mtype="seg" mid="2">Bye.</mrk></seg-source><target><mrk mtype="seg" mid="1">Lieber <g id="1">Ann,</g></mrk> <mrk mtype="seg" mid="2">Tschüss.</mrk></target><sdl:seg-defs>${seg("1")}${seg("2")}</sdl:seg-defs></trans-unit>
<trans-unit id="u2"><source>The <x id="5"/> ended.</source><seg-source><mrk mtype="seg" mid="3">The <x id="5"/> ended.</mrk></seg-source><target><mrk mtype="seg" mid="3">Beendet. <x id="5"/></mrk></target><sdl:seg-defs>${seg("3")}</sdl:seg-defs></trans-unit>
<trans-unit id="u3"><source>Locked</source><seg-source><mrk mtype="seg" mid="4">Locked</mrk></seg-source><target><mrk mtype="seg" mid="4">Fest</mrk></target><sdl:seg-defs>${seg("4", `locked="true" conf="Translated"`)}</sdl:seg-defs></trans-unit>
<trans-unit id="u4"><source>One. Two.</source><seg-source><mrk mtype="seg" mid="5">One.</mrk> <mrk mtype="seg" mid="6">Two.</mrk></seg-source><target><mrk mtype="seg" mid="5"/> <mrk mtype="seg" mid="6"/></target><sdl:seg-defs><sdl:seg id="5"/><sdl:seg id="6"/></sdl:seg-defs></trans-unit>
<trans-unit id="u5"><source>No target.</source><seg-source><mrk mtype="seg" mid="7">No target.</mrk></seg-source><sdl:seg-defs><sdl:seg id="7"/></sdl:seg-defs></trans-unit>
</body></file></xliff>`;
const EN = `${HEAD}<file original="a.docx" source-language="en-CA"><body><trans-unit id="u1"><source>Dear Ann, Bye.</source><target></target></trans-unit></body></file></xliff>`;

async function main() {
  const p = parseSdlXliff(DE);
  assert.deepEqual(p.units.map((u) => u.id), ["u1_1", "u1_2", "u2_3", "u4_5", "u4_6", "u5_7"], "one row per Trados segment");
  assert.equal(p.units[0].target_text, "Lieber {1}Ann,{2}", "target tags are numbered like the source");
  assert.equal(p.units[2].source_text, "The {1} ended.");

  const rows = p.units.map((u, i) => ({ seq: i + 1, target_text: u.target_text ?? "", status: u.target_text ? "translated" : "draft" }));
  assert.equal(spliceSdlXliff(DE, (n) => rows[n - 1]).xml, DE, "no edits: identical, byte for byte");

  rows[0].target_text = "{1}Sehr geehrte Ann,{2}";
  rows[2].target_text = "Die {1} endete & \"mehr\".";
  rows[2].status = "reviewed";
  rows[4] = { seq: 5, target_text: "Zwei.", status: "translated" };
  rows[5] = { seq: 6, target_text: "Kein Ziel.", status: "translated" };

  const src = new JSZip();
  const version = (lang: string, xml: string) => `<FileVersion Size="${Buffer.byteLength(xml)}" PhysicalPath="${lang}\\a.docx.sdlxliff" />`;
  src.file("p.sdlproj", `\uFEFF<PackageProject PackageType="ReturnPackage">${version("en-CA", EN)}${version("de-DE", DE)}</PackageProject>`);
  src.file("en-CA/a.docx.sdlxliff", EN);
  src.file("de-DE/a.docx.sdlxliff", DE);
  src.file("en-CA/a.docx", "binary");
  const buf = await src.generateAsync({ type: "nodebuffer" });
  const pkg = await parseSdlPackage(buf);
  assert.deepEqual(pkg.files.map((f) => f.path), ["de-DE/a.docx.sdlxliff"], "the source language's own file is not for translation");
  assert.equal(pkg.target_lang, "de-DE");

  const out = await JSZip.loadAsync(await rebuildSdlPackage(buf, rows));
  assert.deepEqual(Object.keys(out.files).sort(), Object.keys(src.files).sort());
  assert.equal(await out.file("en-CA/a.docx.sdlxliff")!.async("string"), EN);
  const xml = await out.file("de-DE/a.docx.sdlxliff")!.async("string");
  assert.equal(
    await out.file("p.sdlproj")!.async("string"),
    `\uFEFF<PackageProject PackageType="ReturnPackage">${version("en-CA", EN)}${version("de-DE", xml)}</PackageProject>`,
    "the project file records the new size, nothing else changes",
  );
  assert.equal(XMLValidator.validate(xml.replace(/^\uFEFF/, "")), true, "still valid XML");
  const inner = (mid: number) => [...xml.matchAll(/<target>[\s\S]*?<\/target>/g)].join("").match(new RegExp(`mid="${mid}">([\\s\\S]*?)</mrk>`))![1];
  assert.equal(inner(1), `<g id="1">Sehr geehrte Ann,</g>`);
  assert.equal(inner(2), "Tschüss.", "its neighbour is untouched");
  assert.equal(inner(3), `Die <x id="5"/> endete &amp; &quot;mehr&quot;.`);
  assert.equal(inner(4), "Fest");
  assert.equal(inner(6), "Zwei.");
  assert.equal(inner(7), "Kein Ziel.", "a missing <target> is added");
  assert.match(xml, /<sdl:seg id="1" conf="Translated" origin="interactive"><sdl:value/, "status changed, details kept");
  assert.match(xml, /<sdl:seg id="2" conf="Translated" origin="mt" origin-system="X" percent="74"><sdl:value/);
  assert.match(xml, /<sdl:seg id="3" conf="ApprovedTranslation" origin="interactive"><sdl:value/);
  assert.match(xml, /<sdl:seg id="6" conf="Translated" origin="interactive"\/>/);
  assert.equal(parseSdlXliff(xml).units[4].target_text, "Zwei.");
  console.log("sdl round-trip: ok");
}
main().catch((e) => { console.error(e); process.exit(1); });

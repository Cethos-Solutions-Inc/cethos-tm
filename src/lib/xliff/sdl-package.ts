import JSZip from "jszip";
import { parseSdlXliff } from "./sdlxliff";
import { attr, bilingualFiles, spliceSdlXliff, type SdlRow } from "./sdl-segments";
import { decodeEntities } from "./tags";
import type { XliffUnit, XliffParseResult } from "./parse";

export interface SdlPackageFile {
  path: string;
  buffer: Buffer;
}

export interface SdlPackageParseResult {
  source_lang: string;
  target_lang: string;
  files: Array<{
    filename: string;
    path: string;
    units: XliffUnit[];
  }>;
  all_units: XliffUnit[];
  project_name?: string;
}

function extractProjectName(sdlprojXml: string): string | undefined {
  const m = sdlprojXml.match(/<Name>([^<]+)<\/Name>/i);
  return m ? m[1].trim() : undefined;
}

function extractProjectLanguages(sdlprojXml: string): { source?: string; target?: string } {
  const srcMatch = sdlprojXml.match(/<SourceLanguageCode>([^<]+)<\/SourceLanguageCode>/i);
  const tgtMatch = sdlprojXml.match(/<TargetLanguageCode>([^<]+)<\/TargetLanguageCode>/i);
  // Also try the Language element with CultureName attribute pattern
  const langPairSrc = sdlprojXml.match(/<SourceLanguage\b[^>]*\bCultureName\s*=\s*["']([^"']+)["']/i);
  const langPairTgt = sdlprojXml.match(/<TargetLanguage\b[^>]*\bCultureName\s*=\s*["']([^"']+)["']/i);
  return {
    source: srcMatch?.[1] ?? langPairSrc?.[1],
    target: tgtMatch?.[1] ?? langPairTgt?.[1],
  };
}

/**
 * Parse an SDL project package (.sdlppx) or return package (.sdlrpx).
 *
 * These are ZIP archives containing:
 *  - *.sdlproj — project settings XML
 *  - *.sdlxliff — bilingual files (one per source document per target language)
 *  - Optionally: *.sdltm, *.sdltb (TM/termbase — not imported here)
 *
 * Returns all translatable units from all SDLXLIFF files in the package,
 * with per-file grouping so callers can create one job per file or one
 * combined job.
 */
export async function parseSdlPackage(input: Buffer): Promise<SdlPackageParseResult> {
  const zip = await JSZip.loadAsync(input);

  // Find the .sdlproj file for metadata
  let projectName: string | undefined;
  let projSourceLang: string | undefined;
  let projTargetLang: string | undefined;

  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (path.toLowerCase().endsWith(".sdlproj")) {
      const xml = await entry.async("string");
      projectName = extractProjectName(xml);
      const langs = extractProjectLanguages(xml);
      projSourceLang = langs.source;
      projTargetLang = langs.target;
      break;
    }
  }

  // Find all .sdlxliff files
  const all: Array<{ path: string; xml: string }> = [];
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (path.toLowerCase().endsWith(".sdlxliff")) {
      all.push({ path, xml: await entry.async("string") });
    }
  }
  const sdlxliffEntries = bilingualFiles(all);

  if (sdlxliffEntries.length === 0) {
    throw new Error("SDL package contains no .sdlxliff files.");
  }

  const files: SdlPackageParseResult["files"] = [];
  let source_lang = projSourceLang ?? "";
  let target_lang = projTargetLang ?? "";

  for (const { path, xml } of sdlxliffEntries) {
    let parsed: XliffParseResult;
    try {
      parsed = parseSdlXliff(xml);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[parseSdlPackage] Skipping ${path}: ${msg}`);
      continue;
    }

    if (!source_lang && parsed.source_lang) source_lang = parsed.source_lang;
    if (!target_lang && parsed.target_lang) target_lang = parsed.target_lang;

    const filename = path.split("/").pop() ?? path;
    files.push({
      filename,
      path,
      units: parsed.units,
    });
  }

  if (files.length === 0) {
    throw new Error("No translatable content found in SDL package.");
  }

  const all_units = files.flatMap((f) => f.units);
  if (all_units.length === 0) {
    throw new Error("SDL package files contained no translatable segments.");
  }

  return {
    source_lang,
    target_lang,
    files,
    all_units,
    project_name: projectName,
  };
}

/** The original package with the rows written into its bilingual files. Every other file stays as it was. */
export async function rebuildSdlPackage(originalBuf: Buffer, segments: Array<{ seq: number } & SdlRow>): Promise<Buffer> {
  const zip = await JSZip.loadAsync(originalBuf);
  const all: Array<{ path: string; xml: string }> = [];
  for (const [path, entry] of Object.entries(zip.files)) {
    if (!entry.dir && path.toLowerCase().endsWith(".sdlxliff")) all.push({ path, xml: await entry.async("string") });
  }

  // Rows run on from one file to the next, in the order parseSdlPackage reads them.
  const bySeq = new Map(segments.map((r) => [r.seq, r]));
  const sizes = new Map<string, { old: number; now: number }>();
  let before = 0;
  for (const { path, xml } of bilingualFiles(all)) {
    const done = spliceSdlXliff(xml, (n) => bySeq.get(before + n));
    before += done.count;
    if (done.xml === xml) continue;
    // No extra folder entries: the package keeps exactly the entries it came with.
    zip.file(path, done.xml, { createFolders: false });
    sizes.set(path.replace(/\\/g, "/").toLowerCase(), { old: Buffer.byteLength(xml), now: Buffer.byteLength(done.xml) });
  }

  // The project file records each file's size in bytes. Keep it true for the changed ones.
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir || !path.toLowerCase().endsWith(".sdlproj")) continue;
    const proj = await entry.async("string");
    const next = proj.replace(/<FileVersion\b[^>]*>/gi, (tag) => {
      const size = sizes.get(decodeEntities(attr(tag, "PhysicalPath") ?? "").replace(/\\/g, "/").toLowerCase());
      return size && attr(tag, "Size") === String(size.old) ? tag.replace(/(\sSize\s*=\s*["'])\d+/i, (_m, head: string) => head + size.now) : tag;
    });
    if (next !== proj) zip.file(path, next, { createFolders: false });
  }

  return Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

import { readSdlSegments, sdlSegmentText } from "./sdl-segments";
import type { XliffUnit, XliffParseResult } from "./parse";

/**
 * Parse an SDLXLIFF file (SDL Trados variant of XLIFF 1.2).
 *
 * Key differences from plain XLIFF 1.2:
 *  - Segments are <mrk mtype="seg" mid="N"> markers in <seg-source> and
 *    <target>. Each one becomes one row. See sdl-segments.ts.
 *  - Confirmation status lives in <sdl:seg-defs>, not in <target state>.
 *  - Locked segments are left out.
 */

const SDL_CONF_MAP: Record<string, { state: string; approved: boolean }> = {
  Translated: { state: "translated", approved: false },
  ApprovedTranslation: { state: "translated", approved: true },
  ApprovedSignOff: { state: "final", approved: true },
  Draft: { state: "needs-translation", approved: false },
  RejectedTranslation: { state: "needs-translation", approved: false },
  RejectedSignOff: { state: "needs-translation", approved: false },
  Unspecified: { state: "new", approved: false },
};

export function parseSdlXliff(input: Buffer | string): XliffParseResult {
  const text = typeof input === "string" ? input : input.toString("utf8");

  // Verify it's an XLIFF file
  if (!/<xliff\b/i.test(text)) {
    throw new Error("Not an SDLXLIFF file: missing <xliff> root.");
  }

  // Extract source/target languages from <file>
  const fileMatch = text.match(/<file\b([^>]*)>/i);
  if (!fileMatch) throw new Error("SDLXLIFF: no <file> element.");
  const fileAttrs = fileMatch[1];
  const srcLangMatch = fileAttrs.match(/\bsource-language\s*=\s*["']([^"']+)["']/i);
  const tgtLangMatch = fileAttrs.match(/\btarget-language\s*=\s*["']([^"']+)["']/i);
  if (!srcLangMatch) throw new Error("SDLXLIFF: missing source-language.");
  const source_lang = srcLangMatch[1];
  const target_lang = tgtLangMatch ? tgtLangMatch[1] : "";

  const units: XliffUnit[] = readSdlSegments(text).map((seg) => {
    const t = sdlSegmentText(seg);
    const conf = seg.conf ? SDL_CONF_MAP[seg.conf] : undefined;
    return {
      id: seg.id,
      source_text: t.source,
      target_text: t.target || undefined,
      state: conf?.state ?? "new",
      approved: conf?.approved ?? false,
      source_tags: t.sourceTags.length > 0 ? t.sourceTags : undefined,
      target_tags: t.targetTags.length > 0 ? t.targetTags : undefined,
    };
  });

  return { version: "1.2", source_lang, target_lang, units };
}

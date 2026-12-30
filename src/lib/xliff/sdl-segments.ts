/**
 * Trados (SDLXLIFF) segments: one way to read them, used by both the import
 * and the export, so a job's rows always go back to the segments they came from.
 *
 * In a segmented file Trados keeps the plain text in <source> and the segments,
 * as <mrk mtype="seg" mid="N">, in <seg-source> and <target>. Units without
 * segments there hold structure only (a lone field or picture).
 */
import { extractInlineTags, findInnerXml, reinsertInlineTags, renumberTargetTags, type InlineTag } from "./tags";

const TU_RE = /<trans-unit\b([^>]*)>([\s\S]*?)<\/trans-unit>/g;

export const attr = (attrs: string, name: string): string | undefined =>
  attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"))?.slice(1).find((v) => v !== undefined);

function setAttr(attrs: string, name: string, value: string): string {
  const re = new RegExp(`((?:^|\\s)${name}\\s*=\\s*)(?:"[^"]*"|'[^']*')`, "i");
  return re.test(attrs) ? attrs.replace(re, (_m, head: string) => `${head}"${value}"`) : `${attrs.trimEnd()} ${name}="${value}"`;
}
const dropAttr = (attrs: string, name: string) => attrs.replace(new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, "i"), "");

interface Mrk { mid: string; start: number; end: number; open: string; inner: string }

/** The segment markers of a <seg-source> or <target>, with nested markers (comments, locked text) kept inside them. */
export function readMrks(xml: string): Mrk[] {
  const out: Mrk[] = [];
  const stack: Array<{ mid: string | null; start: number; innerStart: number; open: string }> = [];
  for (const m of xml.matchAll(/<mrk\b([^>]*?)(\/?)>|<\/mrk>/gi)) {
    const at = m.index;
    if (m[0].startsWith("</")) {
      const o = stack.pop();
      if (o && o.mid !== null) out.push({ mid: o.mid, start: o.start, end: at + m[0].length, open: o.open, inner: xml.slice(o.innerStart, at) });
      continue;
    }
    const mid = attr(m[1], "mtype") === "seg" ? attr(m[1], "mid") ?? null : null;
    if (m[2]) {
      if (mid !== null) out.push({ mid, start: at, end: at + m[0].length, open: `<mrk${m[1].trimEnd()}>`, inner: "" });
    } else stack.push({ mid, start: at, innerStart: at + m[0].length, open: m[0] });
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface SdlSegment {
  /** "{trans-unit id}_{mid}", or the trans-unit id when the file is not segmented. */
  id: string;
  mid: string | null;
  sourceInner: string;
  /** null when the file has no translation for it yet. */
  targetInner: string | null;
  conf?: string;
  locked: boolean;
}

/** The translatable segments of one <trans-unit>. */
function unitSegments(tuAttrs: string, body: string): SdlSegment[] {
  const tuId = attr(tuAttrs, "id");
  if (!tuId || attr(tuAttrs, "translate")?.toLowerCase() === "no") return [];

  const defs = new Map<string, { conf?: string; locked: boolean }>();
  for (const m of body.matchAll(/<sdl:seg\s([^>]*?)\/?>/gi)) {
    const id = attr(m[1], "id");
    if (id) defs.set(id, { conf: attr(m[1], "conf"), locked: attr(m[1], "locked")?.toLowerCase() === "true" });
  }

  const segSource = findInnerXml(body, "seg-source");
  const source = segSource ?? findInnerXml(body, "source");
  if (!source) return [];
  const target = findInnerXml(body, "target");
  const mrks = readMrks(source);
  const hasText = (inner: string) => inner.replace(/<[^>]+>/g, "").trim() !== "";

  if (mrks.length === 0) {
    if (segSource !== null || !hasText(source)) return [];
    return [{ id: tuId, mid: null, sourceInner: source, targetInner: target, locked: false }];
  }
  const targets = new Map(readMrks(target ?? "").map((t) => [t.mid, t.inner]));
  return mrks.filter((s) => hasText(s.inner)).map((s) => ({
    id: `${tuId}_${s.mid}`,
    mid: s.mid,
    sourceInner: s.inner,
    targetInner: targets.get(s.mid) ?? null,
    conf: defs.get(s.mid)?.conf,
    locked: defs.get(s.mid)?.locked ?? false,
  }));
}

/** Every segment a linguist works on, in file order. Row 1 of the job is the first one. */
export function readSdlSegments(xml: string): SdlSegment[] {
  return [...xml.matchAll(TU_RE)].flatMap((m) => unitSegments(m[1], m[2])).filter((s) => !s.locked);
}

/** A segment's texts as the editor shows them, tags numbered as in the source. */
export function sdlSegmentText(s: SdlSegment): { source: string; sourceTags: InlineTag[]; target: string; targetTags: InlineTag[] } {
  const src = extractInlineTags(s.sourceInner);
  const tgt = extractInlineTags(s.targetInner ?? "");
  return {
    source: src.plain_text.trim(),
    sourceTags: src.tags,
    target: renumberTargetTags(tgt.plain_text.trim(), tgt.tags, src.tags),
    targetTags: tgt.tags,
  };
}

const isTargetless = (xml: string) => !attr(xml.match(/<file\b([^>]*)>/i)?.[1] ?? "", "target-language");

/**
 * The bilingual files of a package. Trados also packs the source language's own
 * .sdlxliff, which names no target language: it is not for translation.
 */
export function bilingualFiles<T extends { xml: string }>(files: T[]): T[] {
  const both = files.filter((f) => !isTargetless(f.xml));
  return both.length > 0 ? both : files;
}

export interface SdlRow { target_text: string; status: string }

const CONF: Record<string, string> = { reviewed: "ApprovedTranslation", translated: "Translated" };
const CONFIRMED = new Set(["Translated", "ApprovedTranslation", "ApprovedSignOff"]);

/**
 * Write the job's rows into the original file. `rowAt(n)` gives the row for the
 * n-th segment (from 1). Segments whose words did not change keep their XML.
 */
export function spliceSdlXliff(xml: string, rowAt: (n: number) => SdlRow | undefined): { xml: string; count: number } {
  let n = 0;
  const out = xml.replace(TU_RE, (full, tuAttrs: string, body: string) => {
    let next = body;
    for (const s of unitSegments(tuAttrs, body)) {
      if (s.locked) continue;
      n += 1;
      const row = rowAt(n);
      // Browser forms send line breaks as \r\n; the source in these files uses \n.
      const text = row?.target_text?.replace(/\r\n?/g, "\n").trim();
      if (!row || !text) continue;

      const t = sdlSegmentText(s);
      const edited = text !== t.target;
      if (edited) next = writeTarget(next, s, rebuild(text, s, t));
      if (s.mid !== null) next = writeStatus(next, s, row.status, edited);
    }
    return next === body ? full : `<trans-unit${tuAttrs}>${next}</trans-unit>`;
  });
  return { xml: out, count: n };
}

function rebuild(text: string, s: SdlSegment, t: ReturnType<typeof sdlSegmentText>): string {
  // {tN} is a tag only the old translation had.
  const own = new Map(t.targetTags.map((x) => [`{t${x.id}}`, x.original_xml]));
  const inner = text.split(/(\{t\d+\})/).map((p) => own.get(p) ?? reinsertInlineTags(p, t.sourceTags).xml_inner).join("");
  const edge = s.sourceInner.match(/^(\s*)[\s\S]*?(\s*)$/)!;
  return edge[1] + inner + edge[2];
}

function writeTarget(body: string, s: SdlSegment, inner: string): string {
  const m = body.match(/<target\b([^>]*?)(?:\/>|>([\s\S]*?)<\/target>)/i);
  if (s.mid === null) {
    return m ? body.replace(m[0], () => `<target${m[1]}>${inner}</target>`) : body.replace(/<\/source>/i, (x) => `${x}<target>${inner}</target>`);
  }
  const old = m?.[2] ?? "";
  const at = readMrks(old).find((x) => x.mid === s.mid);
  if (at) {
    const content = old.slice(0, at.start) + at.open + inner + "</mrk>" + old.slice(at.end);
    return body.replace(m![0], () => `<target${m![1]}>${content}</target>`);
  }
  // No translation yet: start from the segmented source, so what stands between
  // the segments is kept, with the other segments still empty.
  const segSource = findInnerXml(body, "seg-source") ?? findInnerXml(body, "source") ?? "";
  let content = "";
  let pos = 0;
  const have = new Map(readMrks(old).map((x) => [x.mid, x.inner]));
  for (const x of readMrks(segSource)) {
    content += segSource.slice(pos, x.start) + x.open + (x.mid === s.mid ? inner : have.get(x.mid) ?? "") + "</mrk>";
    pos = x.end;
  }
  const target = `<target${m?.[1] ?? ""}>${content}${segSource.slice(pos)}</target>`;
  if (m) return body.replace(m[0], () => target);
  const after = /<\/seg-source>/i.test(body) ? /<\/seg-source>/i : /<\/source>/i;
  return body.replace(after, (x) => `${x}${target}`);
}

function writeStatus(body: string, s: SdlSegment, status: string, edited: boolean): string {
  return body.replace(/<sdl:seg(\s[^>]*?)(\/?)>/gi, (full, attrs: string, selfClosing: string) => {
    if (attr(attrs, "id") !== s.mid) return full;
    const conf = CONF[status] ?? "Draft";
    let next = attrs;
    if (edited || !(status === "translated" && CONFIRMED.has(s.conf ?? ""))) next = setAttr(next, "conf", conf);
    if (edited) {
      // It is no longer the machine translation or memory match it came as.
      for (const a of ["origin-system", "percent", "text-match", "struct-match"]) next = dropAttr(next, a);
      next = setAttr(next, "origin", "interactive");
    }
    return next === attrs ? full : `<sdl:seg${next}${selfClosing ? "/" : ""}>`;
  });
}

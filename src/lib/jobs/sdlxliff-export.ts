import JSZip from "jszip";
import { getServiceClient } from "@/lib/supabase/server";
import { reinsertInlineTags, type InlineTag } from "@/lib/xliff/tags";
import { spliceSdlXliff } from "@/lib/xliff/sdl-segments";
import { rebuildSdlPackage } from "@/lib/xliff/sdl-package";

const STORAGE_BUCKET = "cat-source-files";

interface SegmentRow {
  seq: number;
  source_text: string;
  target_text: string;
  status: string;
  meta: { tags?: unknown } | null;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function statusToSdlConf(status: string): string {
  if (status === "reviewed") return "ApprovedTranslation";
  if (status === "translated") return "Translated";
  if (status === "draft") return "Draft";
  return "Draft";
}

function statusToXliffState(status: string): string {
  if (status === "reviewed" || status === "translated") return "translated";
  if (status === "draft") return "needs-translation";
  return "new";
}

/**
 * Build an SDLXLIFF document from scratch (for jobs not originally from .sdlxliff).
 * Produces a valid SDLXLIFF 1.2 with sdl:seg-defs for each segment.
 */
function buildSdlXliff({
  source_lang,
  target_lang,
  original,
  segments,
}: {
  source_lang: string;
  target_lang: string;
  original: string;
  segments: Array<{
    id: string;
    source_text: string;
    target_text: string;
    status: string;
    source_tags?: InlineTag[];
  }>;
}): string {
  const tus = segments.map((s) => {
    const conf = statusToSdlConf(s.status);
    const state = statusToXliffState(s.status);
    const sourceInner = s.source_tags && s.source_tags.length > 0
      ? reinsertInlineTags(s.source_text, s.source_tags).xml_inner
      : escapeXml(s.source_text);
    const targetInner = s.source_tags && s.source_tags.length > 0
      ? reinsertInlineTags(s.target_text || "", s.source_tags).xml_inner
      : escapeXml(s.target_text || "");
    return `    <trans-unit id="${escapeXml(s.id)}">
      <source><mrk mtype="seg" mid="0">${sourceInner}</mrk></source>
      <target state="${escapeXml(state)}"><mrk mtype="seg" mid="0">${targetInner}</mrk></target>
      <sdl:seg-defs>
        <sdl:seg id="0" conf="${conf}" />
      </sdl:seg-defs>
    </trans-unit>`;
  }).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<xliff xmlns="urn:oasis:names:tc:xliff:document:1.2" xmlns:sdl="http://sdl.com/FileTypes/SdlXliff/1.0" version="1.2" sdl:version="1.0">
  <file original="${escapeXml(original)}" source-language="${escapeXml(source_lang)}" target-language="${escapeXml(target_lang)}" datatype="plaintext">
    <body>
${tus}
    </body>
  </file>
</xliff>
`;
}

function extractTagsFromMeta(meta: { tags?: unknown } | null): InlineTag[] | null {
  if (!meta || !meta.tags) return null;
  if (!Array.isArray(meta.tags)) return null;
  return meta.tags as InlineTag[];
}

export async function exportJobAsSdlXliff(jobId: string): Promise<{
  buffer: Buffer;
  filename: string;
} | { error: string }> {
  const supabase = await getServiceClient();

  const { data: job } = await supabase
    .from("jobs")
    .select("id, reference, source_filename, source_format, source_storage_path, source_lang, target_lang")
    .eq("id", jobId)
    .maybeSingle();
  if (!job) return { error: "Job not found" };

  const { data: segs } = await supabase
    .from("segments")
    .select("seq, source_text, target_text, status, meta")
    .eq("job_id", jobId)
    .order("seq", { ascending: true });
  if (!segs || segs.length === 0) return { error: "No segments found" };

  const segments = segs as SegmentRow[];

  // If the source was SDLXLIFF, splice translations into the original envelope
  if (job.source_format === "sdlxliff" && job.source_storage_path) {
    const { data: file, error: dlErr } = await supabase.storage
      .from(STORAGE_BUCKET)
      .download(job.source_storage_path);
    if (!dlErr && file) {
      const originalXml = Buffer.from(await file.arrayBuffer()).toString("utf8");

      const bySeq = new Map(segments.map((r) => [r.seq, r]));
      const exported = spliceSdlXliff(originalXml, (n) => bySeq.get(n)).xml;
      const baseName = job.source_filename.replace(/\.sdlxliff$/i, "");
      return {
        buffer: Buffer.from(exported, "utf8"),
        filename: `${baseName}-${job.target_lang}.sdlxliff`,
      };
    }
  }

  // Fallback: build from scratch
  const xml = buildSdlXliff({
    source_lang: job.source_lang,
    target_lang: job.target_lang,
    original: job.source_filename || `${job.reference}.txt`,
    segments: segments.map((s) => ({
      id: String(s.seq),
      source_text: s.source_text,
      target_text: s.target_text,
      status: s.status,
      source_tags: extractTagsFromMeta(s.meta) ?? undefined,
    })),
  });
  const baseName = (job.source_filename || job.reference).replace(/\.[^.]+$/, "");
  return {
    buffer: Buffer.from(xml, "utf8"),
    filename: `${baseName}.sdlxliff`,
  };
}

/**
 * Export a job as an SDL return package (.sdlrpx).
 * If the source was an .sdlppx, reconstruct the package with translated .sdlxliff files.
 * Otherwise, wrap the generated .sdlxliff in a minimal package.
 */
export async function exportJobAsSdlPackage(
  jobId: string,
  packageType: "sdlppx" | "sdlrpx" = "sdlrpx",
): Promise<{
  buffer: Buffer;
  filename: string;
} | { error: string }> {
  const supabase = await getServiceClient();

  const { data: job } = await supabase
    .from("jobs")
    .select("id, reference, source_filename, source_format, source_storage_path, source_lang, target_lang")
    .eq("id", jobId)
    .maybeSingle();
  if (!job) return { error: "Job not found" };

  const { data: segs } = await supabase
    .from("segments")
    .select("seq, source_text, target_text, status, meta")
    .eq("job_id", jobId)
    .order("seq", { ascending: true });
  if (!segs || segs.length === 0) return { error: "No segments found" };

  const segments = segs as SegmentRow[];
  const ext = packageType === "sdlppx" ? "sdlppx" : "sdlrpx";

  // If the source was an SDL package, reconstruct from original
  if (job.source_format === "sdlppx" && job.source_storage_path) {
    const { data: file, error: dlErr } = await supabase.storage
      .from(STORAGE_BUCKET)
      .download(job.source_storage_path);
    if (!dlErr && file) {
      const originalBuf = Buffer.from(await file.arrayBuffer());
      const result = await rebuildSdlPackage(originalBuf, segments);
      const baseName = job.source_filename.replace(/\.(sdlppx|sdlrpx)$/i, "");
      return {
        buffer: result,
        // Trados matches a return package to its project by content, and clients
        // file it by name: keep the name it came with.
        filename: `${baseName}.${ext}`,
      };
    }
  }

  // Fallback: build from the SDLXLIFF export wrapped in a ZIP
  const sdlxliffResult = await exportJobAsSdlXliff(jobId);
  if ("error" in sdlxliffResult) return sdlxliffResult;

  const zip = new JSZip();
  const sdlxliffFilename = sdlxliffResult.filename;
  zip.file(sdlxliffFilename, sdlxliffResult.buffer);

  // Generate a minimal .sdlproj
  const projXml = buildMinimalSdlProj({
    source_lang: job.source_lang,
    target_lang: job.target_lang,
    projectName: job.reference,
    files: [sdlxliffFilename],
  });
  zip.file(`${job.reference}.sdlproj`, projXml);

  const buffer = Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
  const baseName = (job.source_filename || job.reference).replace(/\.[^.]+$/, "");
  return {
    buffer,
    filename: `${baseName}.${ext}`,
  };
}

function buildMinimalSdlProj({
  source_lang,
  target_lang,
  projectName,
  files,
}: {
  source_lang: string;
  target_lang: string;
  projectName: string;
  files: string[];
}): string {
  const fileEntries = files.map((f) => `      <File>${escapeXml(f)}</File>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<Project xmlns="http://sdl.com/ProjectApi/2.0">
  <Name>${escapeXml(projectName)}</Name>
  <SourceLanguageCode>${escapeXml(source_lang)}</SourceLanguageCode>
  <TargetLanguageCode>${escapeXml(target_lang)}</TargetLanguageCode>
  <Files>
${fileEntries}
  </Files>
</Project>
`;
}

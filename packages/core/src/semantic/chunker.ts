import { createHash } from "node:crypto";
import type { Concept } from "../okf/types.js";

/** Bump when the chunking or embedding text changes, so existing indexes rebuild. */
export const CHUNKER_VERSION = 1;

const SNIPPET_CHARS = 200;

export interface Chunk {
  path: string;
  /** Heading trail, e.g. "Schema > Columns". Empty for text before the first heading. */
  heading: string;
  /** The exact text that gets embedded. */
  embedText: string;
  /** Short body excerpt shown as the hit snippet. */
  snippet: string;
  /** sha256 of embedText; unchanged chunks keep their vector. */
  hash: string;
  type: string;
  title?: string;
  description?: string;
  tags: string[];
}

interface Section {
  heading: string;
  lines: string[];
}

/** Splits a markdown body into heading sections, ignoring headings inside code fences. */
function splitSections(body: string): Section[] {
  const sections: Section[] = [{ heading: "", lines: [] }];
  const trail: { level: number; title: string }[] = [];
  let inFence = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = inFence ? null : line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (m) {
      const level = m[1].length;
      while (trail.length && trail[trail.length - 1].level >= level) trail.pop();
      trail.push({ level, title: m[2] });
      sections.push({ heading: trail.map((t) => t.title).join(" > "), lines: [line] });
    } else {
      sections[sections.length - 1].lines.push(line);
    }
  }
  return sections;
}

/** Groups paragraphs into pieces of at most maxChars; oversize paragraphs are hard-split. */
function packParagraphs(text: string, maxChars: number): string[] {
  const paragraphs = text.split(/\n{2,}/).flatMap((p) => {
    const out: string[] = [];
    for (let i = 0; i < p.length; i += maxChars) out.push(p.slice(i, i + maxChars));
    return out;
  });
  const pieces: string[] = [];
  let current = "";
  for (const p of paragraphs) {
    const candidate = current ? `${current}\n\n${p}` : p;
    if (candidate.length > maxChars && current) {
      pieces.push(current);
      current = p;
    } else {
      current = candidate;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * One chunk per heading section (split further when a section exceeds the
 * budget). Every chunk carries the concept's title, type, summary, tags and
 * path, so it can be matched on its own.
 */
export function chunkConcept(concept: Concept, chunkTokens: number): Chunk[] {
  const fm = concept.frontmatter;
  const title = fm.title?.toString() || undefined;
  const description = fm.description?.toString() || undefined;
  const type = fm.type?.toString() ?? "unknown";
  const tags = (Array.isArray(fm.tags) ? fm.tags : []).map(String);
  const maxChars = chunkTokens * 4;

  let sections = splitSections(concept.body);
  // Drop the empty preamble when the body starts with a heading.
  if (sections.length > 1 && sections[0].lines.every((l) => l.trim() === "")) sections = sections.slice(1);
  if (sections.length === 0) sections = [{ heading: "", lines: [] }];

  const out: Chunk[] = [];
  for (const section of sections) {
    const sectionBody = section.lines.join("\n").trim();
    if (!sectionBody && section.heading === "" && sections.length > 1) continue;
    const pieces = sectionBody ? packParagraphs(sectionBody, maxChars) : [""];
    for (const piece of pieces) {
      const header = [
        `Concept: ${title || concept.path}`,
        `Path: ${concept.path}`,
        `Type: ${type}`,
        description && `Summary: ${description}`,
        tags.length && `Tags: ${tags.join(", ")}`,
        section.heading && `Section: ${section.heading}`,
      ]
        .filter(Boolean)
        .join("\n");
      const embedText = piece ? `${header}\n\n${piece}` : header;
      out.push({
        path: concept.path,
        heading: section.heading,
        embedText,
        snippet: piece
          .replace(/^#{1,6}\s+.*\n?/, "") // the heading is shown separately
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, SNIPPET_CHARS),
        hash: sha256(embedText),
        type,
        title,
        description,
        tags,
      });
    }
  }
  return out;
}

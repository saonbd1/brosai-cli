import { inflateRawSync } from "node:zlib";

const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 2_000;
const MAX_SLIDES = 100;
const CRC32_TABLE = new Uint32Array(256);
for (let index = 0; index < CRC32_TABLE.length; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  CRC32_TABLE[index] = value >>> 0;
}

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

function checksum(buffer: Buffer): number {
  let value = 0xffffffff;
  for (const byte of buffer) value = CRC32_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

export class OfficePreviewError extends Error {}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[ch]!);
}

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, token: string) => {
    if (token[0] !== "#") {
      return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[token.toLowerCase()] ?? entity;
    }
    const point = token[1]?.toLowerCase() === "x"
      ? Number.parseInt(token.slice(2), 16)
      : Number.parseInt(token.slice(1), 10);
    return Number.isInteger(point) && point >= 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point)
      : "\uFFFD";
  });
}

function centralDirectory(buffer: Buffer): ZipEntry[] {
  if (buffer.length < 22 || buffer.length > MAX_ARCHIVE_BYTES) {
    throw new OfficePreviewError("Office file size is outside the preview limit.");
  }

  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  let end = -1;
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) <= buffer.length) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new OfficePreviewError("This is not a supported Office Open XML file.");

  const disk = buffer.readUInt16LE(end + 4);
  const directoryDisk = buffer.readUInt16LE(end + 6);
  const diskEntries = buffer.readUInt16LE(end + 8);
  const totalEntries = buffer.readUInt16LE(end + 10);
  const directorySize = buffer.readUInt32LE(end + 12);
  const directoryOffset = buffer.readUInt32LE(end + 16);
  if (disk || directoryDisk || diskEntries !== totalEntries || totalEntries > MAX_ENTRIES ||
      totalEntries === 0xffff || directoryOffset === 0xffffffff ||
      directoryOffset + directorySize > end) {
    throw new OfficePreviewError("This Office archive uses an unsupported ZIP layout.");
  }

  const entries: ZipEntry[] = [];
  let offset = directoryOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > directoryOffset + directorySize || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new OfficePreviewError("This Office archive has a damaged file directory.");
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc32 = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const recordEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > directoryOffset + directorySize || localOffset === 0xffffffff) {
      throw new OfficePreviewError("This Office archive has an invalid file entry.");
    }
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength).replace(/\\/g, "/");
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_BYTES) {
      throw new OfficePreviewError("Office archive expands beyond the preview limit.");
    }
    entries.push({ name, method, flags, crc32, compressedSize, uncompressedSize, localOffset });
    offset = recordEnd;
  }
  return entries;
}

function readZipEntry(buffer: Buffer, entry: ZipEntry): string {
  if (entry.flags & 1) throw new OfficePreviewError("Password-protected Office files cannot be previewed.");
  if (entry.uncompressedSize > MAX_ENTRY_BYTES) throw new OfficePreviewError("Office XML is too large to preview.");
  const offset = entry.localOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) {
    throw new OfficePreviewError("This Office archive has an invalid file header.");
  }
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const localName = buffer.toString("utf8", offset + 30, offset + 30 + nameLength).replace(/\\/g, "/");
  if (localName !== entry.name || buffer.readUInt16LE(offset + 8) !== entry.method) {
    throw new OfficePreviewError("This Office archive has mismatched file headers.");
  }
  const dataOffset = offset + 30 + nameLength + extraLength;
  const dataEnd = dataOffset + entry.compressedSize;
  if (dataEnd > buffer.length) throw new OfficePreviewError("This Office archive has a truncated file.");
  const compressed = buffer.subarray(dataOffset, dataEnd);
  let result: Buffer;
  try {
    if (entry.method === 0) result = Buffer.from(compressed);
    else if (entry.method === 8) result = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
    else throw new OfficePreviewError("This Office archive uses an unsupported compression method.");
  } catch (error) {
    if (error instanceof OfficePreviewError) throw error;
    throw new OfficePreviewError("Could not decompress Office document content.");
  }
  if (result.length !== entry.uncompressedSize) throw new OfficePreviewError("This Office archive has an invalid file size.");
  if (checksum(result) !== entry.crc32) throw new OfficePreviewError("This Office archive failed its integrity check.");
  return result.toString("utf8");
}

function xmlText(xml: string, prefix: "w" | "a"): string {
  const tag = prefix === "w" ? "w:t" : "a:t";
  const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>|<w:tab\\b[^>]*\\/>|<w:br\\b[^>]*\\/>`, "g");
  let text = "";
  for (const match of xml.matchAll(pattern)) {
    if (match[1] !== undefined) text += decodeXml(match[1]);
    else if (match[0].startsWith("<w:tab")) text += "\t";
    else text += "\n";
  }
  return text;
}

function renderWord(xml: string): string {
  const blocks: string[] = [];
  for (const match of xml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)) {
    const paragraph = match[0];
    const text = xmlText(paragraph, "w");
    if (!text.trim()) continue;
    const style = paragraph.match(/<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/)?.[1] ?? "";
    const heading = /^Heading([1-6])$/i.exec(style);
    const tag = /^Title$/i.test(style) ? "h1" : heading ? `h${heading[1]}` : "p";
    const content = escapeHtml((/<w:numPr\b/.test(paragraph) ? "• " : "") + text).replace(/\n/g, "<br>");
    blocks.push(`<${tag}>${content}</${tag}>`);
  }
  return blocks.length ? blocks.join("\n") : "<p class=\"empty\">No readable text found in this document.</p>";
}

function renderSlide(xml: string, index: number): string {
  const shapes = [...xml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)].map((match) => match[0]);
  const titleShape = shapes.find((shape) => /<p:ph\b[^>]*\btype=["'](?:title|ctrTitle)["']/.test(shape));
  const titleText = titleShape
    ? [...titleShape.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)].map((match) => xmlText(match[0], "a")).filter((text) => text.trim()).join(" ")
    : "";
  const textShapes = shapes.filter((shape) => shape !== titleShape);
  let paragraphs = textShapes.flatMap((shape) =>
    [...shape.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)]
      .map((match) => xmlText(match[0], "a"))
      .filter((text) => text.trim()));
  if (!paragraphs.length && !titleText) {
    paragraphs = [...xml.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)]
      .map((match) => xmlText(match[0], "a"))
      .filter((text) => text.trim());
  }
  const heading = titleText || paragraphs.shift() || "";
  const body = paragraphs.map((text) => `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>`).join("\n");
  return `<article class="slide"><div class="slide-number">Slide ${index + 1}</div>${heading ? `<h2>${escapeHtml(heading)}</h2>` : ""}${body || (!heading ? "<p class=\"empty\">No readable text found on this slide.</p>" : "")}</article>`;
}

function page(title: string, kind: "document" | "presentation", content: string, note: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>
    *{box-sizing:border-box}body{margin:0;padding:18px;background:#e8ebf0;color:#20242a;font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
    .note{max-width:900px;margin:0 auto 12px;color:#56606d;font-size:12px}
    .document{max-width:820px;margin:0 auto;padding:clamp(22px,5vw,64px);background:#fff;box-shadow:0 2px 14px #18223020;min-height:80vh}
    .document h1,.document h2,.document h3,.document h4,.document h5,.document h6{line-height:1.25;margin:1.15em 0 .45em}
    .document h1:first-child,.document h2:first-child,.document p:first-child{margin-top:0}
    .presentation{max-width:1000px;margin:0 auto}.slide{position:relative;aspect-ratio:16/9;min-height:330px;max-height:760px;overflow:auto;margin:0 auto 18px;padding:6% 7%;background:#fff;box-shadow:0 2px 14px #18223020}
    .slide h2{font-size:clamp(19px,3vw,34px);line-height:1.2;margin:0 0 5%;color:#172b4d}
    .slide p{font-size:clamp(13px,1.7vw,20px);margin:.55em 0}.slide-number{position:absolute;top:10px;right:14px;color:#78818d;font-size:11px}
    .empty{color:#75808d;font-style:italic}
    @media(max-width:600px){body{padding:8px}.document{padding:22px;min-height:0}.slide{min-height:250px;padding:38px 24px 24px}}
  </style></head><body><p class="note">${escapeHtml(note)}</p><main class="${kind}">${content}</main></body></html>`;
}

export function renderOfficePreview(filename: string, buffer: Buffer): string {
  const ext = filename.toLowerCase().split(".").pop();
  const entries = centralDirectory(buffer);
  if (ext === "docx") {
    const document = entries.find((entry) => entry.name === "word/document.xml");
    if (!document) throw new OfficePreviewError("No Word document content was found.");
    return page(filename, "document", renderWord(readZipEntry(buffer, document)), "Word content preview · formatting and embedded media may differ from the original.");
  }
  if (ext === "pptx") {
    const slides = entries
      .filter((entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry.name))
      .sort((a, b) => Number(/slide(\d+)/.exec(a.name)?.[1]) - Number(/slide(\d+)/.exec(b.name)?.[1]));
    if (!slides.length) throw new OfficePreviewError("No presentation slides were found.");
    const shown = slides.slice(0, MAX_SLIDES);
    const content = shown.map((slide, index) => renderSlide(readZipEntry(buffer, slide), index)).join("\n");
    const note = slides.length > MAX_SLIDES
      ? `Slide text preview · first ${MAX_SLIDES} of ${slides.length} slides · visual formatting and embedded media may differ.`
      : "Slide text preview · visual formatting, animations, and embedded media may differ from the original.";
    return page(filename, "presentation", content, note);
  }
  throw new OfficePreviewError("Only .docx and .pptx files can be previewed.");
}

export function officePreviewErrorHtml(filename: string, message: string): string {
  return page(filename, "document", `<p class="empty">${escapeHtml(message)}</p>`, "Preview unavailable");
}

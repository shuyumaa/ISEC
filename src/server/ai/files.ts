import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import mammoth from "mammoth";
import sharp from "sharp";
import { extractText as pdfText, getDocumentProxy } from "unpdf";
import { FormError } from "../forms";

/*
 * Files the admin gives the assistant (chat uploads, pictures fetched from the
 * web or Google Drive, images it edits, spreadsheets it makes). Kept per admin
 * for 30 days under DATA_DIR/assistant-files, never served publicly: only the
 * owner can open them through /api/admin/files/<id>.
 *
 * The type comes from the bytes (plus the extension for plain text), never
 * from the browser. Documents are turned into text the model can read;
 * images go to the model as images.
 */
export const FILE_DIR = resolve(process.env.DATA_DIR ?? "./data", "assistant-files");
mkdirSync(FILE_DIR, { recursive: true, mode: 0o700 });

export const MAX_FILE = 15 * 1024 * 1024;
const KEEP_DAYS = 30;
export type FileKind = "image" | "sheet" | "doc" | "slides" | "pdf" | "text";
export interface FileMeta {
  id: string;
  owner: string;
  name: string;
  kind: FileKind;
  /** Served type (images: their real type; documents: for the download). */
  type: string;
  size: number;
  /** Image size in pixels. */
  width?: number;
  height?: number;
  from: "upload" | "web" | "drive" | "edit" | "made";
  createdAt: string;
}
const ID = /^[a-f0-9]{16}$/;
export const isFileId = (v: unknown): v is string => typeof v === "string" && ID.test(v);

const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
const TEXT_EXT = /\.(csv|tsv|txt|md|json)$/i;

function sniffImage(b: Uint8Array): string | undefined {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP") return "webp";
  if (String.fromCharCode(...b.subarray(0, 4)) === "GIF8") return "gif";
  return undefined;
}

async function classify(b: Buffer, name: string): Promise<{ kind: FileKind; type: string }> {
  const img = sniffImage(b);
  if (img) return { kind: "image", type: IMAGE_TYPES[img]! };
  if (b.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf", type: "application/pdf" };
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    const zip = await JSZip.loadAsync(b).catch(() => undefined);
    const names = zip ? Object.keys(zip.files) : [];
    if (names.some((n) => n.startsWith("xl/"))) return { kind: "sheet", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
    if (names.some((n) => n.startsWith("word/"))) return { kind: "doc", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
    if (names.some((n) => n.startsWith("ppt/"))) return { kind: "slides", type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" };
  }
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0)
    throw new FormError(`"${name}" is an old Office file (.xls/.doc/.ppt). Save it as .xlsx, .docx or .pptx and attach it again.`);
  if (TEXT_EXT.test(name) && !b.subarray(0, 4096).includes(0)) return { kind: /\.(csv|tsv)$/i.test(name) ? "sheet" : "text", type: "text/plain; charset=utf-8" };
  throw new FormError(`"${name}" isn't a file the assistant can read. Use images, Excel (.xlsx/.csv), Word (.docx), PowerPoint (.pptx), PDF or text.`);
}

const metaPath = (id: string) => join(FILE_DIR, `${id}.json`);
const dataPath = (id: string) => join(FILE_DIR, `${id}.bin`);
const safeName = (n: string) => n.replace(/[\\/\u0000-\u001f]/g, "_").trim().slice(0, 120) || "file";

let lastSweep = 0;
async function sweep() {
  if (Date.now() - lastSweep < 3600_000) return;
  lastSweep = Date.now();
  const cutoff = Date.now() - KEEP_DAYS * 86400_000;
  for (const f of await readdir(FILE_DIR).catch(() => [] as string[])) {
    const p = join(FILE_DIR, f);
    const s = await stat(p).catch(() => undefined);
    if (s && s.mtimeMs < cutoff) await unlink(p).catch(() => {});
  }
}

/** Store bytes for an admin; the same file from the same admin gets the same id. */
export async function storeFile(owner: string, bytes: Buffer, name: string, from: FileMeta["from"]): Promise<FileMeta> {
  if (bytes.length === 0) throw new FormError(`"${name}" is empty.`);
  if (bytes.length > MAX_FILE) throw new FormError(`"${name}" is larger than 15 MB.`);
  const id = createHash("sha256").update(owner).update("\0").update(bytes).digest("hex").slice(0, 16);
  const existing = await getFile(id, owner);
  if (existing) return existing;
  const { kind, type } = await classify(bytes, name);
  let width: number | undefined;
  let height: number | undefined;
  if (kind === "image") {
    const m = await sharp(bytes, { animated: false }).metadata().catch(() => undefined);
    if (!m?.width) throw new FormError(`"${name}" looks like a damaged image.`);
    width = m.width;
    height = m.height;
  }
  const meta: FileMeta = { id, owner, name: safeName(name), kind, type, size: bytes.length, width, height, from, createdAt: new Date().toISOString() };
  await writeFile(dataPath(id), bytes, { mode: 0o600 });
  await writeFile(metaPath(id), JSON.stringify(meta), { mode: 0o600 });
  void sweep();
  return meta;
}

export async function getFile(id: string, owner: string): Promise<FileMeta | undefined> {
  if (!isFileId(id)) return undefined;
  const raw = await readFile(metaPath(id), "utf8").catch(() => undefined);
  if (!raw) return undefined;
  const meta = JSON.parse(raw) as FileMeta;
  return meta.owner === owner ? meta : undefined;
}

/** The file, or an error the model can act on. */
export async function needFile(id: string, owner: string, kind?: FileKind): Promise<FileMeta> {
  const f = await getFile(id, owner);
  if (!f) throw new FormError(`No file with id "${id}". Use the id shown next to the attachment.`);
  if (kind && f.kind !== kind) throw new FormError(`"${f.name}" is a ${f.kind} file, not ${kind === "image" ? "an image" : `a ${kind}`}.`);
  return f;
}

export const fileBytes = (f: FileMeta) => readFile(dataPath(f.id));

export async function listFiles(owner: string, limit = 30): Promise<FileMeta[]> {
  const out: FileMeta[] = [];
  for (const n of await readdir(FILE_DIR).catch(() => [] as string[])) {
    if (!n.endsWith(".json")) continue;
    const m = await getFile(n.slice(0, -5), owner);
    if (m) out.push(m);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

/** Short line the model sees for each file. */
export const describe = (f: FileMeta) =>
  `[file ${f.id}: "${f.name}", ${f.kind}${f.width ? ` ${f.width}×${f.height}px` : ""}, ${Math.max(1, Math.round(f.size / 1024))} KB]`;

/* ------------------------------ Reading text ----------------------------- */

/** UTF-8, or GBK (Chinese Excel exports) when UTF-8 doesn't decode cleanly. */
function decodeText(b: Buffer) {
  const utf = new TextDecoder("utf-8").decode(b).replace(/^﻿/, "");
  if (!utf.includes("�")) return utf;
  try {
    return new TextDecoder("gbk").decode(b);
  } catch {
    return utf;
  }
}

function parseCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"', i++);
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) (row.push(cell), (cell = ""));
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) (row.push(cell), rows.push(row));
  return rows;
}

export interface SheetTable {
  name: string;
  rows: string[][];
}

export async function readSheets(f: FileMeta, buf?: Buffer): Promise<SheetTable[]> {
  const b = buf ?? (await fileBytes(f));
  if (f.type.startsWith("text/")) {
    const text = decodeText(b);
    return [{ name: f.name, rows: parseCsv(text, /\.tsv$/i.test(f.name) || (!text.includes(",") && text.includes("\t")) ? "\t" : ",") }];
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(b as unknown as ArrayBuffer);
  return wb.worksheets.map((ws) => {
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: true }, (r, n) => {
      const cells: string[] = [];
      for (let c = 1; c <= ws.actualColumnCount || c <= r.cellCount; c++) cells.push(String(r.getCell(c).text ?? "").replace(/\s+/g, " ").trim());
      rows[n - 1] = cells;
    });
    return { name: ws.name, rows: Array.from(rows, (r) => r ?? []) };
  });
}

/** A slice of a table as tab-separated lines with row numbers (1 = first row). */
export function tableText(t: SheetTable, start = 1, max = 200) {
  const slice = t.rows.slice(start - 1, start - 1 + max);
  const lines = slice.map((r, i) => `${start + i}\t${r.join("\t")}`);
  const more = t.rows.length > start - 1 + max;
  return `Sheet "${t.name}" (${t.rows.length} rows) rows ${start}–${start + slice.length - 1}:\n${lines.join("\n")}${more ? `\n… ${t.rows.length - (start - 1 + max)} more rows (read again with startRow ${start + max}).` : ""}`;
}

async function docText(f: FileMeta): Promise<string> {
  const b = await fileBytes(f);
  switch (f.kind) {
    case "doc":
      return (await mammoth.extractRawText({ buffer: b })).value;
    case "slides": {
      const zip = await JSZip.loadAsync(b);
      const slides = Object.keys(zip.files)
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .sort((a, b2) => Number(a.match(/\d+/g)!.at(-1)) - Number(b2.match(/\d+/g)!.at(-1)));
      const out: string[] = [];
      for (const [i, n] of slides.entries()) {
        const xml = await zip.file(n)!.async("string");
        const texts = [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => m[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"));
        out.push(`Slide ${i + 1}: ${texts.join(" ")}`);
      }
      return out.join("\n");
    }
    case "pdf": {
      const pdf = await getDocumentProxy(new Uint8Array(b));
      const { text } = await pdfText(pdf, { mergePages: false });
      return (text as string[]).map((t, i) => `--- Page ${i + 1} ---\n${t}`).join("\n");
    }
    case "text":
      return decodeText(b);
    default:
      return "";
  }
}

/**
 * What the model reads for a document: a page of its text (by character
 * offset), or for spreadsheets a block of rows of one sheet.
 */
export async function readForModel(f: FileMeta, opt: { sheet?: string; startRow?: number; maxRows?: number; offset?: number } = {}): Promise<string> {
  if (f.kind === "image") return `${describe(f)} is an image; you can see it when it's attached, or edit it with editImage.`;
  if (f.kind === "sheet") {
    const sheets = await readSheets(f);
    const pick = opt.sheet ? sheets.find((s) => s.name.toLowerCase() === opt.sheet!.toLowerCase()) : undefined;
    if (opt.sheet && !pick) throw new FormError(`No sheet "${opt.sheet}". Sheets: ${sheets.map((s) => s.name).join(", ")}`);
    const list = pick ? [pick] : sheets;
    const per = Math.max(20, Math.floor((opt.maxRows ?? 200) / (pick ? 1 : Math.min(list.length, 4))));
    return `${describe(f)} sheets: ${sheets.map((s) => `"${s.name}" (${s.rows.length} rows)`).join(", ")}\n\n${list
      .slice(0, 4)
      .map((s) => tableText(s, opt.startRow ?? 1, per))
      .join("\n\n")}${!pick && sheets.length > 4 ? "\n\n(More sheets: read them by name.)" : ""}`;
  }
  const text = (await docText(f)).replace(/\n{3,}/g, "\n\n");
  const from = Math.max(0, opt.offset ?? 0);
  const page = text.slice(from, from + 24_000);
  const more = text.length > from + page.length;
  return `${describe(f)} text (characters ${from}–${from + page.length} of ${text.length}):\n${page}${more ? `\n… more text: read again with offset ${from + page.length}.` : ""}`;
}

/* ------------------------------ Making files ----------------------------- */

/** A new .xlsx from rows (first row bold, columns sized to fit). */
export async function makeSpreadsheet(owner: string, name: string, sheets: { name: string; rows: (string | number | null)[][] }[]): Promise<FileMeta> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ISEC";
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31) || "Sheet");
    for (const r of s.rows) ws.addRow(r.map((v) => (v === null ? "" : v)));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: "frozen", ySplit: 1 }];
    ws.columns.forEach((col) => {
      let w = 8;
      col.eachCell?.({ includeEmpty: false }, (c) => (w = Math.max(w, Math.min(50, String(c.value ?? "").length + 2))));
      col.width = w;
    });
  }
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const file = name.toLowerCase().endsWith(".xlsx") ? name : `${name}.xlsx`;
  return storeFile(owner, buf, file, "made");
}

/* ----------------------------- Editing images ---------------------------- */

export type ImageStep =
  | { op: "crop"; left: number; top: number; width: number; height: number }
  | { op: "cropSquare"; focus?: "center" | "subject" }
  | { op: "resize"; width?: number; height?: number; fit?: "contain" | "cover" | "inside" }
  | { op: "rotate"; degrees: number }
  | { op: "flip"; direction: "horizontal" | "vertical" }
  | { op: "adjust"; brightness?: number; saturation?: number; contrast?: number; hue?: number }
  | { op: "grayscale" }
  | { op: "sharpen" }
  | { op: "blur"; sigma?: number }
  | { op: "trim" }
  | { op: "removeBackground"; color?: string; tolerance?: number }
  | { op: "pad"; size?: number; background?: string }
  | { op: "background"; color: string };

const hex = (c: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(c.trim());
  if (!m) throw new FormError(`"${c}" isn't a colour like #ffffff.`);
  const n = parseInt(m[1]!, 16);
  return { r: n >> 16, g: (n >> 8) & 255, b: n & 255 };
};

/**
 * Make the plain background around a logo or cut-out transparent: pixels
 * close to the background colour that are connected to the image edge
 * (a flood fill), so the same colour inside the subject stays.
 */
type Img = ReturnType<typeof sharp>;
async function knockOut(img: Img, color: string | undefined, tolerance: number): Promise<Img> {
  const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const px = (i: number) => [data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!];
  const target = color && color !== "auto" ? hex(color) : (() => {
    const [r, g, b] = px(0);
    return { r, g, b };
  })();
  const limit = (Math.max(0, Math.min(100, tolerance)) / 100) * 441;
  const near = (i: number) => {
    const [r, g, b] = px(i);
    return Math.hypot(r - target.r, g - target.g, b - target.b) <= limit;
  };
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1);
  while (stack.length) {
    const i = stack.pop()!;
    if (seen[i] || !near(i)) continue;
    seen[i] = 1;
    data[i * 4 + 3] = 0;
    const x = i % w;
    if (x > 0) stack.push(i - 1);
    if (x < w - 1) stack.push(i + 1);
    if (i >= w) stack.push(i - w);
    if (i < w * (h - 1)) stack.push(i + w);
  }
  return sharp(data, { raw: { width: w, height: h, channels: 4 } });
}

/** Apply steps in order; the result is a new file (the original stays). */
export async function editImage(owner: string, source: FileMeta, steps: ImageStep[], format: "png" | "jpg" | "webp" = "png"): Promise<FileMeta> {
  if (source.kind !== "image") throw new FormError(`"${source.name}" isn't an image.`);
  // Work at a sane size: very large photos are scaled to fit 2048 px first.
  let img = sharp(await fileBytes(source), { animated: false }).rotate().resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true });
  const round = (n: number) => Math.max(1, Math.round(n));
  for (const s of steps) {
    const cur = await img.toBuffer({ resolveWithObject: true });
    const { width: w, height: h } = cur.info;
    img = sharp(cur.data);
    switch (s.op) {
      case "crop": {
        const left = Math.max(0, Math.round(s.left));
        const top = Math.max(0, Math.round(s.top));
        img = img.extract({ left, top, width: Math.min(round(s.width), w - left), height: Math.min(round(s.height), h - top) });
        break;
      }
      case "cropSquare": {
        const side = Math.min(w, h);
        img = img.resize(side, side, { fit: "cover", position: s.focus === "subject" ? sharp.strategy.attention : "centre" });
        break;
      }
      case "resize":
        img = img.resize(s.width ? round(Math.min(s.width, 4096)) : undefined, s.height ? round(Math.min(s.height, 4096)) : undefined, { fit: s.fit ?? "inside", background: { r: 0, g: 0, b: 0, alpha: 0 } });
        break;
      case "rotate":
        img = img.rotate(s.degrees, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
        break;
      case "flip":
        img = s.direction === "vertical" ? img.flip() : img.flop();
        break;
      case "adjust":
        img = img.modulate({ brightness: s.brightness ?? 1, saturation: s.saturation ?? 1, hue: s.hue ?? 0 });
        if (s.contrast && s.contrast !== 1) img = sharp(await img.toBuffer()).linear(s.contrast, 128 * (1 - s.contrast));
        break;
      case "grayscale":
        img = img.grayscale();
        break;
      case "sharpen":
        img = img.sharpen();
        break;
      case "blur":
        img = img.blur(Math.min(Math.max(s.sigma ?? 3, 0.3), 50));
        break;
      case "trim":
        img = img.trim();
        break;
      case "removeBackground":
        img = await knockOut(img, s.color, s.tolerance ?? 12);
        break;
      case "pad": {
        const side = Math.max(w, h, s.size ?? 0);
        const bg = s.background ? { ...hex(s.background), alpha: 1 } : { r: 0, g: 0, b: 0, alpha: 0 };
        img = img.resize(side, side, { fit: "contain", background: bg });
        break;
      }
      case "background":
        img = img.flatten({ background: hex(s.color) });
        break;
    }
  }
  const out = format === "jpg" ? img.flatten({ background: "#ffffff" }).jpeg({ quality: 90 }) : format === "webp" ? img.webp({ quality: 90 }) : img.png();
  const buf = await out.toBuffer();
  const base = source.name.replace(/\.[a-z0-9]+$/i, "");
  return storeFile(owner, buf, `${base}-edited.${format}`, "edit");
}

/** PNG/JPEG/WebP bytes ready for the site's upload pipeline (GIFs become PNG). */
export async function siteImageBytes(f: FileMeta): Promise<Buffer> {
  const b = await fileBytes(f);
  return f.type === "image/gif" ? sharp(b, { animated: false }).png().toBuffer() : b;
}

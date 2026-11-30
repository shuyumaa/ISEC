import { createHash, randomBytes } from "node:crypto";
import { actor } from "../actor";
import { readDoc, transaction } from "../db";
import { FormError, text } from "../forms";
import { open, seal } from "../secret";
import { storeFile, type FileMeta } from "./files";

/*
 * Google Drive, Sheets, Docs and Forms for the assistant, read-only. The
 * admin brings their own OAuth client (Google Cloud console); the refresh
 * token is stored encrypted and never leaves the server. Scopes are
 * read-only: the assistant can read files and form responses, never change
 * or delete anything in Google.
 */
export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
  "https://www.googleapis.com/auth/forms.body.readonly",
  "https://www.googleapis.com/auth/forms.responses.readonly",
];
export const CALLBACK_PATH = "/admin/assistant/google/callback/";

export interface GoogleConfig {
  clientId: string;
  secretSealed: string;
  refreshSealed?: string;
  email?: string;
  connectedAt?: string;
  updatedAt: string;
}
export const getGoogleConfig = () => readDoc<GoogleConfig>("ai", "google");

export function saveGoogleClient(form: FormData) {
  const clientId = text(form, "googleClientId", { required: true, max: 200, label: "Client ID" });
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new FormError("The client ID ends in .apps.googleusercontent.com.", "googleClientId");
  const secret = String(form.get("googleSecret") ?? "").trim();
  const before = getGoogleConfig();
  if (!secret && !before?.secretSealed) throw new FormError("Paste the client secret.", "googleSecret");
  if (secret && (secret.length < 10 || /\s/.test(secret))) throw new FormError("That doesn't look like a client secret.", "googleSecret");
  const same = before?.clientId === clientId && !secret;
  const cfg: GoogleConfig = {
    clientId,
    secretSealed: secret ? seal(secret) : before!.secretSealed,
    // A new client means a new sign-in.
    refreshSealed: same ? before?.refreshSealed : undefined,
    email: same ? before?.email : undefined,
    connectedAt: same ? before?.connectedAt : undefined,
    updatedAt: new Date().toISOString(),
  };
  transaction((tx) => tx.put("ai", "google", cfg), actor(), "set Google client");
}

export async function disconnectGoogle() {
  const c = getGoogleConfig();
  const token = c?.refreshSealed ? open(c.refreshSealed) : undefined;
  if (token) await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: "POST", signal: AbortSignal.timeout(8000) }).catch(() => {});
  transaction((tx) => tx.remove("ai", "google"), actor(), "disconnect Google");
  cached = undefined;
}

export const googleReady = () => !!getGoogleConfig()?.refreshSealed;

/* ---------------------------------- OAuth --------------------------------- */

const b64url = (b: Buffer) => b.toString("base64url");
export function startAuth(origin: string) {
  const c = getGoogleConfig();
  if (!c) throw new FormError("Save the Google client ID and secret first.");
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: origin + CALLBACK_PATH,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return { url: url.toString(), state, verifier };
}

export async function finishAuth(origin: string, code: string, verifier: string) {
  const c = getGoogleConfig();
  const secret = c ? open(c.secretSealed) : undefined;
  if (!c || !secret) throw new FormError("The Google client settings are missing. Save them again.");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: c.clientId, client_secret: secret, redirect_uri: origin + CALLBACK_PATH, grant_type: "authorization_code", code_verifier: verifier }),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await r.json().catch(() => ({}))) as { refresh_token?: string; access_token?: string; expires_in?: number; id_token?: string; error_description?: string };
  if (!r.ok || !j.refresh_token) throw new FormError(`Google didn't connect: ${j.error_description ?? `HTTP ${r.status}`}.`);
  // The email from the ID token (came straight from Google over TLS, so no signature check is needed here).
  let email: string | undefined;
  try {
    email = JSON.parse(Buffer.from(j.id_token!.split(".")[1]!, "base64url").toString()).email;
  } catch {}
  cached = j.access_token ? { token: j.access_token, until: Date.now() + (j.expires_in ?? 3000) * 1000 - 60_000 } : undefined;
  transaction((tx) => tx.put("ai", "google", { ...c, refreshSealed: seal(j.refresh_token!), email, connectedAt: new Date().toISOString() }), actor(), "connect Google");
}

let cached: { token: string; until: number } | undefined;
async function accessToken(): Promise<string> {
  if (cached && cached.until > Date.now()) return cached.token;
  const c = getGoogleConfig();
  const refresh = c?.refreshSealed ? open(c.refreshSealed) : undefined;
  const secret = c ? open(c.secretSealed) : undefined;
  if (!c || !refresh || !secret) throw new FormError("Google isn't connected (AI settings → Google Drive & Forms).");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: c.clientId, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!r.ok || !j.access_token) throw new FormError(j.error === "invalid_grant" ? "Google access was withdrawn or expired. Connect Google again in AI settings." : `Google refused (HTTP ${r.status}).`);
  cached = { token: j.access_token, until: Date.now() + (j.expires_in ?? 3000) * 1000 - 60_000 };
  return cached.token;
}

async function g(url: string, as: "json" | "bytes" | "text" = "json") {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken()}` }, signal: AbortSignal.timeout(30_000) });
  if (r.status === 404) throw new FormError("Google says that file doesn't exist, or this account can't see it.");
  if (r.status === 403) throw new FormError("Google refused: the connected account can't open it, or that Google API isn't enabled in your Cloud project.");
  if (!r.ok) throw new FormError(`Google answered HTTP ${r.status}.`);
  if (as === "bytes") {
    const len = Number(r.headers.get("content-length") ?? 0);
    if (len > 15 * 1024 * 1024) throw new FormError("That file is larger than 15 MB.");
    return Buffer.from(await r.arrayBuffer());
  }
  return as === "text" ? r.text() : r.json();
}

/* ---------------------------------- Drive --------------------------------- */

const TYPES: Record<string, string> = {
  sheet: "mimeType='application/vnd.google-apps.spreadsheet' or mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' or mimeType='text/csv'",
  doc: "mimeType='application/vnd.google-apps.document' or mimeType='application/vnd.openxmlformats-officedocument.wordprocessingml.document'",
  form: "mimeType='application/vnd.google-apps.form'",
  slides: "mimeType='application/vnd.google-apps.presentation' or mimeType='application/vnd.openxmlformats-officedocument.presentationml.presentation'",
  pdf: "mimeType='application/pdf'",
  image: "mimeType contains 'image/'",
  folder: "mimeType='application/vnd.google-apps.folder'",
};
export type DriveType = keyof typeof TYPES | "any";

export interface DriveFile {
  id: string;
  name: string;
  type: string;
  modified: string;
  owner?: string;
  link?: string;
}

export async function driveSearch(query: string, type: DriveType = "any", folderId?: string): Promise<DriveFile[]> {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const parts = ["trashed=false"];
  if (query.trim()) parts.push(`(name contains '${esc(query.trim())}' or fullText contains '${esc(query.trim())}')`);
  if (type !== "any") parts.push(`(${TYPES[type]})`);
  if (folderId) parts.push(`'${esc(folderId)}' in parents`);
  const url = new URL("https://www.googleapis.com/drive/v3/files");
  url.search = new URLSearchParams({
    q: parts.join(" and "),
    pageSize: "25",
    orderBy: query.trim() ? "" : "modifiedTime desc",
    fields: "files(id,name,mimeType,modifiedTime,owners(displayName),webViewLink)",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  }).toString().replace("orderBy=&", "");
  const j = (await g(url.toString())) as { files: { id: string; name: string; mimeType: string; modifiedTime: string; owners?: { displayName: string }[]; webViewLink?: string }[] };
  return j.files.map((f) => ({ id: f.id, name: f.name, type: f.mimeType.replace("application/vnd.google-apps.", "google-"), modified: f.modifiedTime.slice(0, 10), owner: f.owners?.[0]?.displayName, link: f.webViewLink }));
}

const idOf = (v: string) => /\/d\/([\w-]{10,})/.exec(v)?.[1] ?? /[?&]id=([\w-]{10,})/.exec(v)?.[1] ?? v.trim();

export type DriveRead = { kind: "text"; name: string; text: string } | { kind: "file"; name: string; file: FileMeta };

/**
 * Read a Drive file by id or link. Google Sheets come back as tables, Docs
 * and Slides as text, Forms as their questions and responses; any other file
 * (Excel, Word, PDF, images) is copied into the assistant's files to be read
 * or used like an attachment.
 */
export async function driveRead(owner: string, ref: string, opt: { sheet?: string; maxRows?: number } = {}): Promise<DriveRead> {
  const id = idOf(ref);
  if (!/^[\w-]{10,}$/.test(id)) throw new FormError("That isn't a Google Drive file id or link.");
  const meta = (await g(`https://www.googleapis.com/drive/v3/files/${id}?fields=id,name,mimeType,size&supportsAllDrives=true`)) as { name: string; mimeType: string; size?: string };
  const t = meta.mimeType;
  if (t === "application/vnd.google-apps.spreadsheet") return { kind: "text", name: meta.name, text: await sheetText(id, opt.sheet, opt.maxRows ?? 200) };
  if (t === "application/vnd.google-apps.form") return { kind: "text", name: meta.name, text: await formText(id) };
  if (t === "application/vnd.google-apps.document" || t === "application/vnd.google-apps.presentation") {
    const txt = (await g(`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=text/plain`, "text")) as string;
    return { kind: "text", name: meta.name, text: txt.length > 30_000 ? `${txt.slice(0, 30_000)}\n… (cut at 30,000 characters)` : txt };
  }
  if (t.startsWith("application/vnd.google-apps.")) throw new FormError(`"${meta.name}" is a ${t.replace("application/vnd.google-apps.", "Google ")} file, which can't be read.`);
  if (Number(meta.size ?? 0) > 15 * 1024 * 1024) throw new FormError(`"${meta.name}" is larger than 15 MB.`);
  const bytes = (await g(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, "bytes")) as Buffer;
  return { kind: "file", name: meta.name, file: await storeFile(owner, bytes, meta.name, "drive") };
}

async function sheetText(id: string, sheet: string | undefined, maxRows: number) {
  const info = (await g(`https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=properties.title,sheets.properties(title,gridProperties.rowCount)`)) as { properties: { title: string }; sheets: { properties: { title: string; gridProperties?: { rowCount?: number } } }[] };
  const titles = info.sheets.map((s) => s.properties.title);
  const pick = sheet ? titles.filter((t) => t.toLowerCase() === sheet.toLowerCase()) : titles.slice(0, 4);
  if (sheet && !pick.length) throw new FormError(`No sheet "${sheet}". Sheets: ${titles.join(", ")}`);
  const ranges = pick.map((t) => `ranges=${encodeURIComponent(`'${t.replace(/'/g, "''")}'!A1:ZZ${maxRows}`)}`).join("&");
  const j = (await g(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchGet?${ranges}&valueRenderOption=FORMATTED_VALUE`)) as { valueRanges: { range: string; values?: string[][] }[] };
  const blocks = j.valueRanges.map((v, i) => {
    const rows = v.values ?? [];
    return `Sheet "${pick[i]}" (first ${rows.length} rows):\n${rows.map((r, n) => `${n + 1}\t${r.join("\t")}`).join("\n")}`;
  });
  return `Google Sheet "${info.properties.title}" — sheets: ${titles.join(", ")}\n\n${blocks.join("\n\n")}`;
}

async function formText(id: string) {
  const form = (await g(`https://forms.googleapis.com/v1/forms/${id}`)) as { info: { title: string }; items?: { title?: string; questionItem?: { question: { questionId: string } } }[] };
  const qs = (form.items ?? []).filter((i) => i.questionItem).map((i) => ({ id: i.questionItem!.question.questionId, title: i.title ?? "Question" }));
  const all: { createTime: string; respondentEmail?: string; answers?: Record<string, { textAnswers?: { answers: { value: string }[] } }> }[] = [];
  let page: string | undefined;
  do {
    const j = (await g(`https://forms.googleapis.com/v1/forms/${id}/responses?pageSize=500${page ? `&pageToken=${page}` : ""}`)) as { responses?: typeof all; nextPageToken?: string };
    all.push(...(j.responses ?? []));
    page = j.nextPageToken;
  } while (page && all.length < 2000);
  const header = ["#", "Submitted", "Email", ...qs.map((q) => q.title)];
  const rows = all
    .sort((a, b) => a.createTime.localeCompare(b.createTime))
    .slice(0, 300)
    .map((r, n) => [String(n + 1), r.createTime.slice(0, 16).replace("T", " "), r.respondentEmail ?? "", ...qs.map((q) => r.answers?.[q.id]?.textAnswers?.answers.map((a) => a.value).join("; ") ?? "")]);
  return `Google Form "${form.info.title}" — ${all.length} responses${all.length > 300 ? " (first 300 shown)" : ""}.\nQuestions: ${qs.map((q, i) => `${i + 1}. ${q.title}`).join(" | ")}\n\n${[header, ...rows].map((r) => r.map((c) => c.replace(/\s+/g, " ")).join("\t")).join("\n")}`;
}

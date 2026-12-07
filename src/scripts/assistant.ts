import "./zod-jitless";
import {
  AbstractChat,
  DefaultChatTransport,
  lastAssistantMessageIsCompleteWithApprovalResponses,
  type ChatState,
  type ChatStatus,
  type FileUIPart,
  type UIMessage,
} from "ai";

/*
 * Admin assistant chat (vanilla AbstractChat, no framework). Everything is
 * rendered with textContent / createElement, never innerHTML, so model output
 * can't inject markup (and Trusted Types stays happy). Write tools arrive as
 * "approval-requested" tool parts and render as confirmation cards.
 */

const root = document.querySelector<HTMLElement>("[data-assistant]");
// CSRF token for requests that change something (server/csrf.ts).
const csrf = () => document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";

/* ------------------------------ Labels ------------------------------ */

const TOOL_LABELS: Record<string, [string, string]> = {
  search: ["Searched", "Searching"],
  listTeams: ["Looked at teams", "Looking at teams"],
  getTeam: ["Opened team", "Opening team"],
  getPlayer: ["Opened player", "Opening player"],
  listEvents: ["Looked at events", "Looking at events"],
  getEvent: ["Opened event", "Opening event"],
  getMatch: ["Opened match", "Opening match"],
  createEvent: ["Create event", ""],
  updateEvent: ["Update event", ""],
  createTeam: ["Create team", ""],
  updateTeam: ["Update team", ""],
  createPlayer: ["Add player", ""],
  updatePlayer: ["Update player", ""],
  setPlayerStatus: ["Roster move", ""],
  scheduleMatch: ["Schedule match", ""],
  scheduleMatches: ["Schedule matches", ""],
  createBracket: ["Create bracket", ""],
  setMapResult: ["Set map score", ""],
  recordMapStats: ["Record player stats", ""],
  setMatchStatus: ["Set match status", ""],
  getSettings: ["Looked at site settings", "Looking at site settings"],
  deleteMatches: ["Delete matches", ""],
  deleteEvent: ["Delete event", ""],
  deleteTeam: ["Delete team", ""],
  deletePlayer: ["Delete player", ""],
  updateSettings: ["Change site settings", ""],
  listFiles: ["Looked at files", "Looking at files"],
  readFile: ["Read file", "Reading file"],
  editImage: ["Edited image", "Editing image"],
  createSpreadsheet: ["Made spreadsheet", "Making spreadsheet"],
  exportData: ["Exported", "Exporting"],
  loadSkill: ["Loaded skill", "Loading skill"],
  openWebPage: ["Opened web page", "Opening web page"],
  downloadImage: ["Downloaded picture", "Downloading picture"],
  webSearch: ["Searched the web", "Searching the web"],
  googleDriveSearch: ["Searched Google Drive", "Searching Google Drive"],
  googleDriveRead: ["Read from Google Drive", "Reading from Google Drive"],
  listNews: ["Looked at news", "Looking at news"],
  getNews: ["Opened article", "Opening article"],
  listTeamRequests: ["Looked at team requests", "Looking at team requests"],
  setPlayerPhoto: ["Set player photo", ""],
  setTeamLogo: ["Set team logo", ""],
  setEventImage: ["Set event picture", ""],
  removePicture: ["Remove picture", ""],
  saveNews: ["Publish news", ""],
  deleteNews: ["Delete article", ""],
  adjustRanking: ["Adjust ranking", ""],
  decideTeamRequest: ["Decide team request", ""],
  deleteTransfer: ["Remove transfer", ""],
  updateSiteText: ["Change site wording", ""],
  getRanking: ["Looked at the ranking", "Looking at the ranking"],
  getPlayerStats: ["Looked at player stats", "Looking at player stats"],
  listMatches: ["Looked at matches", "Looking at matches"],
  listTransfers: ["Looked at transfers", "Looking at transfers"],
  getAuditLog: ["Looked at the change log", "Looking at the change log"],
  listSeasons: ["Looked at seasons", "Looking at seasons"],
  createTeams: ["Create teams", ""],
  createPlayers: ["Add players", ""],
  updateMatchDetails: ["Edit match", ""],
  setVeto: ["Set veto", ""],
  saveSeason: ["Save season", ""],
  setServerDelay: ["Server delay", ""],
};
/** Write tools whose approval card is styled as destructive. */
const DANGER = new Set(["deleteMatches", "deleteEvent", "deleteTeam", "deletePlayer", "deleteNews", "removePicture", "deleteTransfer"]);
/** Assistant files are stored on the server; chats refer to them as isec-file:<id>. */
const FILE_REF = "isec-file:";
const fileUrl = (id: string) => `/api/admin/files/${encodeURIComponent(id)}`;
const KIND_LABEL: Record<string, string> = { sheet: "Spreadsheet", doc: "Word", slides: "Slides", pdf: "PDF", text: "Text", image: "Image" };
const kindOf = (mediaType: string, name = "") =>
  mediaType.startsWith("image/") ? "image" : /sheet|csv|excel/.test(mediaType) || /\.(xlsx|csv|tsv)$/i.test(name) ? "sheet" : /word/.test(mediaType) ? "doc" : /presentation/.test(mediaType) ? "slides" : /pdf/.test(mediaType) ? "pdf" : "text";
const FIELD: Record<string, string> = {
  slug: "Record",
  matchId: "Match",
  mapIndex: "Map #",
  teamA: "Team A",
  teamB: "Team B",
  bestOf: "Best of",
  startDate: "Starts",
  endDate: "Ends",
  timeZone: "Time zone",
  prizePool: "Prize pool",
  countryCode: "Country",
  role2: "Second role",
  scoreA: "Team A rounds",
  scoreB: "Team B rounds",
  fileId: "File",
  url: "Address",
  query: "Search",
};
const label = (k: string) => FIELD[k] ?? k.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase());

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Minimal, safe formatting: paragraphs, "- " bullet lists, **bold**. */
function renderText(text: string) {
  const frag = document.createDocumentFragment();
  let list: HTMLUListElement | undefined;
  for (const raw of text.split(/\n/)) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    if (bullet) {
      list ??= frag.appendChild(el("ul"));
      list.appendChild(inline(el("li"), bullet[1]!));
      continue;
    }
    list = undefined;
    if (line.trim()) frag.appendChild(inline(el("p"), line));
  }
  return frag;
}
function inline(target: HTMLElement, s: string) {
  s.split(/(\*\*[^*]+\*\*|`[^`]+`)/).forEach((chunk) => {
    if (/^\*\*[^*]+\*\*$/.test(chunk)) target.appendChild(el("strong", undefined, chunk.slice(2, -2)));
    else if (/^`[^`]+`$/.test(chunk)) target.appendChild(el("code", undefined, chunk.slice(1, -1)));
    else if (chunk) target.appendChild(document.createTextNode(chunk));
  });
  return target;
}

/** A tool's input as label/value rows (nested objects flattened one level). */
function inputRows(input: unknown): [string, string][] {
  if (!input || typeof input !== "object") return [];
  const rows: [string, string][] = [];
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (v === undefined || v === "") continue;
    if (k === "matches" && Array.isArray(v)) {
      for (const x of v as Record<string, unknown>[]) rows.push([String(x.stage), `${String(x.start ?? "").replace("T", " ")} · Bo${x.bestOf} · ${x.teamA ?? "TBD"} vs ${x.teamB ?? "TBD"}`]);
    } else if (k === "players" && Array.isArray(v) && typeof v[0] === "object" && "kills" in (v[0] as object)) {
      for (const p of v as Record<string, unknown>[]) rows.push([String(p.player), `${p.kills}–${p.deaths}${p.assists !== undefined ? `–${p.assists}` : ""}${p.adr !== undefined ? ` · ADR ${p.adr}` : ""}${p.rating !== undefined ? ` · ${p.rating}` : ""}`]);
    } else if (k === "steps" && Array.isArray(v) && typeof v[0] === "object" && "action" in (v[0] as object)) {
      for (const s of v as { team?: string; action: string; map: string }[]) rows.push([s.team ? `Team ${s.team}` : "—", `${s.action} ${s.map}`]);
    } else if (k === "steps" && Array.isArray(v)) {
      for (const s of v as Record<string, unknown>[]) rows.push([label(String(s.op)), Object.entries(s).filter(([n]) => n !== "op").map(([n, x]) => `${n} ${x}`).join(", ") || "yes"]);
    } else if (k === "sheets" && Array.isArray(v)) {
      for (const s of v as { name: string; rows: unknown[] }[]) rows.push([`Sheet ${s.name}`, `${s.rows.length} rows`]);
    } else if (k === "teams" && Array.isArray(v) && typeof v[0] === "object") {
      for (const t of v as { name: string; tag: string; school?: string }[]) rows.push([t.tag, `${t.name}${t.school ? ` · ${t.school}` : ""}`]);
    } else if (k === "players" && Array.isArray(v) && typeof v[0] === "object" && "nickname" in (v[0] as object)) {
      for (const p of v as { nickname: string; team?: string; role?: string }[]) rows.push([p.nickname, `${p.team ?? "free agent"} · ${p.role ?? "Rifler"}`]);
    } else if (k === "top" && Array.isArray(v)) {
      (v as { player: string }[]).forEach((t, i) => rows.push([`#${i + 1}`, t.player]));
    } else if (k === "changes" && Array.isArray(v)) {
      for (const c of v as { team: string; adjust: number }[]) rows.push([c.team, `${c.adjust >= 0 ? "+" : ""}${c.adjust}`]);
    } else if (k === "body" && Array.isArray(v)) {
      const t = (v as string[]).join(" ");
      rows.push(["Text", t.length > 160 ? `${t.slice(0, 159)}…` : t]);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) if (v2 !== undefined) rows.push([label(k2), v2 === null ? "—" : Array.isArray(v2) ? v2.join(", ") : String(v2)]);
    } else rows.push([label(k), Array.isArray(v) ? v.join(", ") : v === null ? "—" : String(v)]);
  }
  return rows;
}

/* ------------------------------ Chat state ------------------------------ */

class State implements ChatState<UIMessage> {
  status: ChatStatus = "ready";
  error: Error | undefined;
  messages: UIMessage[];
  constructor(
    initial: UIMessage[],
    private onChange: () => void,
  ) {
    this.messages = initial;
  }
  pushMessage = (m: UIMessage) => {
    this.messages = [...this.messages, m];
    this.onChange();
  };
  popMessage = () => {
    this.messages = this.messages.slice(0, -1);
    this.onChange();
  };
  replaceMessage = (i: number, m: UIMessage) => {
    this.messages = this.messages.map((x, j) => (j === i ? m : x));
    this.onChange();
  };
  snapshot = <T,>(x: T): T => structuredClone(x);
}

class Chat extends AbstractChat<UIMessage> {
  constructor(state: State, id: string) {
    super({
      id,
      state,
      transport: new DefaultChatTransport({ api: "/api/admin/assistant", credentials: "same-origin", headers: () => ({ "X-CSRF-Token": csrf() }) }),
      sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
      onError: () => render(),
      // Saved on the server when the answer ends: refresh the history list.
      onFinish: () => void afterTurn(),
    });
  }
  protected override setStatus(o: { status: ChatStatus; error?: Error }) {
    super.setStatus(o);
    render();
  }
}

/* ------------------------------ History ------------------------------ */

/*
 * Conversations live on the server (one list per admin). The sidebar is
 * rendered by the page and refreshed here after every answer.
 */
interface Summary {
  id: string;
  title: string;
  updatedAt: string;
}
const historyList = root?.querySelector<HTMLOListElement>(".history-list");
const historyEmpty = root?.querySelector<HTMLElement>(".history-empty");
const newId = () => crypto.randomUUID();
let chatId = new URLSearchParams(location.search).get("chat") ?? newId();

const when = (iso: string) => {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" });
};

function historyItem(c: Summary) {
  const li = el("li", "history-item");
  li.dataset.id = c.id;
  const open = el("button", "history-open");
  open.type = "button";
  open.append(el("span", "history-title", c.title), el("time", "history-time", when(c.updatedAt)));
  (open.lastChild as HTMLTimeElement).dateTime = c.updatedAt;
  open.addEventListener("click", () => void openChat(c.id));
  const del = el("button", "history-del", "Delete");
  del.type = "button";
  del.setAttribute("aria-label", `Delete chat “${c.title}”`);
  // Two steps: the first click asks, the second deletes.
  del.addEventListener("click", async () => {
    if (!del.classList.contains("confirm")) {
      del.classList.add("confirm");
      del.textContent = "Delete?";
      setTimeout(() => {
        del.classList.remove("confirm");
        del.textContent = "Delete";
      }, 4000);
      return;
    }
    const r = await fetch(`/api/admin/chats/${encodeURIComponent(c.id)}`, { method: "DELETE", headers: { "X-CSRF-Token": csrf() } });
    if (!r.ok) return;
    if (c.id === chatId) startNew();
    await refreshHistory();
  });
  li.append(open, del);
  return li;
}

function markActive() {
  for (const li of historyList?.children ?? []) {
    const btn = li.querySelector(".history-open");
    if ((li as HTMLElement).dataset.id === chatId) btn?.setAttribute("aria-current", "true");
    else btn?.removeAttribute("aria-current");
  }
}

async function refreshHistory() {
  if (!historyList) return;
  try {
    const r = await fetch("/api/admin/chats", { headers: { Accept: "application/json" } });
    if (!r.ok) return;
    const list = (await r.json()) as Summary[];
    historyList.replaceChildren(...list.map(historyItem));
    if (historyEmpty) historyEmpty.hidden = list.length > 0;
    markActive();
  } catch {
    /* offline: keep the list we have */
  }
}

function setUrl() {
  const url = new URL(location.href);
  if (chat.messages.length) url.searchParams.set("chat", chatId);
  else url.searchParams.delete("chat");
  history.replaceState(null, "", url);
}

async function afterTurn() {
  setUrl();
  await refreshHistory();
}

function use(messages: UIMessage[], id: string) {
  void chat?.stop();
  chatId = id;
  rendered.clear();
  log?.replaceChildren();
  chat = new Chat(new State(messages, render), id);
  follow = true;
  render();
  setUrl();
  markActive();
}

function startNew() {
  use([], newId());
  input?.focus();
}

async function openChat(id: string) {
  if (id === chatId && chat.messages.length) return;
  const r = await fetch(`/api/admin/chats/${encodeURIComponent(id)}`, { headers: { Accept: "application/json" } });
  if (!r.ok) {
    startNew();
    return;
  }
  const c = (await r.json()) as { messages: UIMessage[] };
  use(c.messages, id);
}

/* ------------------------------ Rendering ------------------------------ */

let chat: Chat;
const log = root?.querySelector<HTMLOListElement>(".chat-log");
const scroller = root?.querySelector<HTMLElement>(".chat-scroll");
const statusLine = root?.querySelector<HTMLElement>(".chat-status");
const form = root?.querySelector<HTMLFormElement>(".composer");
const input = root?.querySelector<HTMLTextAreaElement>("#prompt");
const filesInput = root?.querySelector<HTMLInputElement>("#attach");
const preview = root?.querySelector<HTMLElement>(".attach-preview");
const sendBtn = root?.querySelector<HTMLButtonElement>(".send");
const stopBtn = root?.querySelector<HTMLButtonElement>(".stop");
const empty = root?.querySelector<HTMLElement>(".chat-empty");
const jump = root?.querySelector<HTMLButtonElement>(".jump-latest");
const approveBar = root?.querySelector<HTMLElement>(".approve-bar");

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;
const pendingApprovals = (): string[] =>
  chat.messages
    .at(-1)
    ?.parts.flatMap((p) => ("toolCallId" in p && p.state === "approval-requested" && p.approval && !p.approval.isAutomatic ? [p.approval.id] : [])) ?? [];

const toolName = (part: ToolPart) => (part.type === "dynamic-tool" ? part.toolName : part.type.slice(5));
/** MCP tools are named mcp_<server>_<tool>; show them as "server · tool". */
const mcpLabel = (name: string): [string, string] | undefined => {
  const m = /^mcp_([a-z0-9_]+?)_(.+)$/.exec(name);
  return m ? [`${m[1]!.replace(/_/g, "-")} · ${m[2]!.replace(/_/g, " ")}`, ""] : undefined;
};
const labelFor = (name: string) => TOOL_LABELS[name] ?? mcpLabel(name) ?? [name, name];
// Changes (and anything waiting for approval, e.g. MCP tools) get a full card.
const isWrite = (part: ToolPart) => labelFor(toolName(part))[1] === "" || part.state === "approval-requested";
const isPending = (part: ToolPart) => part.state === "approval-requested" && !!part.approval && !part.approval.isAutomatic;

function approveButtons(ids: string[], danger: boolean, all: boolean) {
  const actions = el("div", "tool-actions");
  const ok = el("button", `btn small${danger ? " danger" : ""}`, all ? `${danger ? "Delete" : "Approve"} all (${ids.length})` : danger ? "Delete" : "Approve");
  const no = el("button", "btn ghost small", all ? "Decline all" : "Decline");
  ok.type = no.type = "button";
  ok.addEventListener("click", () => ids.forEach((id) => void chat.addToolApprovalResponse({ id, approved: true })));
  no.addEventListener("click", () => ids.forEach((id) => void chat.addToolApprovalResponse({ id, approved: false, reason: "The admin declined" })));
  actions.append(ok, no);
  return actions;
}

/**
 * Several changes in a row (e.g. "schedule these 12 matches" done as single
 * calls) become one stack: a line per change, details on demand, and one
 * Approve all / Decline all for everything still waiting.
 */
function toolStack(parts: ToolPart[]) {
  const box = el("div", "tool-stack");
  const pending = parts.filter(isPending);
  const n = (f: (p: ToolPart) => boolean) => parts.filter(f).length;
  const done = n((p) => p.state === "output-available");
  const failed = n((p) => p.state === "output-error");
  const declined = n((p) => p.state === "output-denied" || (p.state === "approval-responded" && !p.approval?.approved));
  const names = [...new Set(parts.map((p) => labelFor(toolName(p))[0]))];
  const head = el("div", "stack-head");
  const title = el("div", "stack-title");
  title.append(el("strong", undefined, `${parts.length} changes`), el("span", "muted", names.join(", ")));
  head.appendChild(title);
  const tally = [pending.length && `${pending.length} waiting`, done && `${done} done`, failed && `${failed} failed`, declined && `${declined} declined`].filter(Boolean).join(" · ");
  head.appendChild(el("span", "stack-tally", tally));
  box.appendChild(head);
  if (pending.length) {
    box.dataset.pending = String(pending.length);
    box.appendChild(approveButtons(pending.map((p) => p.approval!.id), pending.every((p) => DANGER.has(toolName(p))), true));
  }
  const list = el("ol", "stack-list");
  for (const p of parts) {
    const li = el("li");
    li.appendChild(toolCard(p, true));
    list.appendChild(li);
  }
  box.appendChild(list);
  return box;
}

/** Thumbnail or download link for a file a tool made or will use. */
function filePreview(id: string, name: string, kind: string, caption?: string) {
  const fig = el("figure", "tool-file");
  if (kind === "image") {
    const a = el("a");
    a.href = fileUrl(id);
    a.target = "_blank";
    a.rel = "noopener";
    const img = el("img");
    img.src = fileUrl(id);
    img.alt = name;
    img.loading = "lazy";
    a.appendChild(img);
    fig.appendChild(a);
  } else {
    const a = el("a", "btn ghost small", `Download ${name}`);
    a.href = fileUrl(id);
    a.setAttribute("download", name);
    fig.appendChild(a);
  }
  if (caption) fig.appendChild(el("figcaption", undefined, caption));
  return fig;
}

function toolCard(part: ToolPart, compact = false) {
  const name = toolName(part);
  const [done, doing] = labelFor(name);
  const write = !doing || part.state === "approval-requested";
  const state = part.state;
  if (!write) {
    // Read tools: one quiet line.
    const li = el("div", "tool-read");
    // One readable line: image steps by name, no internal file ids.
    const inp = (part.input ?? {}) as { steps?: { op: string }[]; fileId?: string; format?: string };
    const STEP: Record<string, string> = { crop: "crop", cropSquare: "square crop", resize: "resize", rotate: "rotate", flip: "flip", adjust: "colour", grayscale: "black and white", sharpen: "sharpen", blur: "blur", trim: "trim borders", removeBackground: "transparent background", pad: "pad to square", background: "fill background" };
    const summary = inp.steps
      ? inp.steps.map((x) => STEP[x.op] ?? x.op).join(", ")
      : inputRows(part.input)
          .filter(([k]) => k !== "File")
          .map(([, v]) => v)
          .join(" · ");
    li.textContent = `${state === "output-available" || state === "output-error" ? done : doing + "…"}${summary ? ` ${summary}` : ""}`;
    if (state === "output-error") li.classList.add("failed");
    const out = state === "output-available" ? (part.output as { fileId?: string; name?: string; kind?: string; size?: string } | undefined) : undefined;
    if (out && typeof out === "object" && out.fileId) {
      const box = el("div", "tool-result");
      box.append(li, filePreview(out.fileId, out.name ?? "file", out.kind ?? "image", [out.name, out.size, `file ${out.fileId}`].filter(Boolean).join(" · ")));
      return box;
    }
    return li;
  }
  const card = el(compact ? "details" : "div", compact ? "tool-card compact" : "tool-card");
  card.dataset.state = state;
  if (DANGER.has(name)) card.classList.add("danger");
  const head = el(compact ? "summary" : "div", "tool-head");
  head.appendChild(el("strong", undefined, done));
  if (compact) {
    const line = inputRows(part.input).slice(0, 2).map(([, v]) => v).join(" · ");
    head.appendChild(el("span", "tool-line", line.length > 90 ? `${line.slice(0, 89)}…` : line));
  }
  const badge = el("span", "badge");
  const st: Record<string, [string, string]> = {
    "input-streaming": ["Preparing", ""],
    "input-available": ["Preparing", ""],
    "approval-requested": ["Needs your OK", "blue"],
    "approval-responded": [part.approval?.approved ? "Approved" : "Declined", part.approval?.approved ? "blue" : ""],
    "output-available": ["Done", "green"],
    "output-error": ["Failed", ""],
    "output-denied": ["Declined", ""],
  };
  const [text, tone] = st[state] ?? [state, ""];
  badge.textContent = text;
  if (tone) badge.classList.add(tone);
  head.appendChild(badge);
  card.appendChild(head);
  const rows = inputRows(part.input);
  if (rows.length) {
    // Long batches stay readable: the first rows, the rest behind a toggle.
    const dl = el("dl", "tool-fields");
    const add = (target: HTMLElement, [k, v]: [string, string]) => {
      const row = el("div");
      row.append(el("dt", undefined, k), el("dd", undefined, v));
      target.appendChild(row);
    };
    rows.slice(0, 8).forEach((r) => add(dl, r));
    card.appendChild(dl);
    if (rows.length > 8) {
      const more = el("details", "tool-more");
      more.appendChild(el("summary", undefined, `${rows.length - 8} more`));
      const rest = el("dl", "tool-fields");
      rows.slice(8).forEach((r) => add(rest, r));
      more.appendChild(rest);
      card.appendChild(more);
    }
  }
  // A change that puts a picture on the site shows that picture.
  const useFile = (part.input as { fileId?: string } | undefined)?.fileId;
  if (useFile && !compact) card.appendChild(filePreview(useFile, "Picture to use", "image"));
  if (state === "output-error" && part.errorText) card.appendChild(el("p", "tool-error", part.errorText));
  if (state === "output-available" && part.output && typeof part.output === "object" && "url" in part.output) {
    const a = el("a", undefined, "Open it");
    a.href = String((part.output as { url: string }).url);
    card.appendChild(a);
  }
  if (isPending(part)) {
    const actions = approveButtons([part.approval!.id], DANGER.has(name), false);
    if (!compact) card.appendChild(actions);
    else {
      // Per-row buttons sit beside the collapsible line, not inside the summary.
      const row = el("div", "tool-row");
      row.append(card, actions);
      return row;
    }
  }
  return card;
}

function messageNode(m: UIMessage) {
  const li = el("li", `msg ${m.role}`);
  for (let i = 0; i < m.parts.length; i++) {
    const part = m.parts[i]!;
    if (part.type === "text" && part.text.trim()) {
      const box = el("div", "msg-text");
      box.appendChild(renderText(part.text));
      li.appendChild(box);
    } else if (part.type === "file") {
      const kind = kindOf(part.mediaType, part.filename);
      const ref = part.url.startsWith(FILE_REF) ? part.url.slice(FILE_REF.length) : undefined;
      if (kind === "image" && (ref || part.url.startsWith("data:"))) {
        const img = el("img", "msg-img");
        img.src = ref ? fileUrl(ref) : part.url;
        img.alt = part.filename ?? "Attached picture";
        li.appendChild(img);
      } else if (ref) {
        const a = el("a", "msg-file");
        a.href = fileUrl(ref);
        a.setAttribute("download", part.filename ?? "file");
        a.append(el("span", "file-kind", KIND_LABEL[kind] ?? "File"), el("span", "file-name", part.filename ?? "file"));
        li.appendChild(a);
      } else li.appendChild(el("span", "msg-file", `${part.filename ?? "Attachment"} (not kept)`));
    } else if ("toolCallId" in part) {
      // Consecutive changes (2+) share one stack; reads and single changes stay as they are.
      const run: ToolPart[] = [];
      for (let j = i; j < m.parts.length; j++) {
        const q = m.parts[j]!;
        if (!("toolCallId" in q) || !isWrite(q as ToolPart)) break;
        run.push(q as ToolPart);
      }
      if (run.length >= 2) {
        li.appendChild(toolStack(run));
        i += run.length - 1;
      } else li.appendChild(toolCard(part));
    }
  }
  return li;
}

/*
 * Follow the conversation only while the reader is at the bottom: scrolling up
 * during an answer stops the auto-scroll, and "Jump to latest" brings it back.
 * Only the log scrolls; the page never moves.
 */
let follow = true;
const atBottom = () => !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
function toBottom() {
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}

// Messages are rebuilt only when their content changed (streaming touches the last one).
const rendered = new Map<string, { sig: string; node: HTMLLIElement }>();
const thinking = el("li", "msg assistant thinking");
thinking.append(el("span", "dots"), el("span", undefined, "Thinking"));

function render() {
  if (!log || !chat) return;
  const messages = chat.messages;
  const keep = new Set<string>();
  const nodes: HTMLElement[] = [];
  for (const m of messages) {
    keep.add(m.id);
    const sig = JSON.stringify(m.parts);
    let entry = rendered.get(m.id);
    if (!entry || entry.sig !== sig) {
      entry = { sig, node: messageNode(m) };
      rendered.set(m.id, entry);
    }
    if (entry.node.childElementCount) nodes.push(entry.node);
  }
  for (const id of rendered.keys()) if (!keep.has(id)) rendered.delete(id);
  const busy = chat.status === "submitted" || chat.status === "streaming";
  // "Thinking" until the answer starts arriving.
  const last = messages.at(-1);
  if (chat.status === "submitted" || (chat.status === "streaming" && last?.role === "assistant" && !last.parts.some((p) => p.type === "text" || "toolCallId" in p))) nodes.push(thinking);
  // Replace only what moved, so selection and focus in older messages survive.
  nodes.forEach((n, i) => {
    if (log.children[i] !== n) log.insertBefore(n, log.children[i] ?? null);
  });
  while (log.children.length > nodes.length) log.lastElementChild!.remove();

  if (statusLine) statusLine.textContent = chat.status === "error" ? (chat.error?.message?.replace(/^.*"error":"([^"]+)".*$/, "$1") ?? "Something went wrong.") : "";
  statusLine?.toggleAttribute("hidden", chat.status !== "error");
  if (sendBtn) sendBtn.hidden = busy;
  if (stopBtn) stopBtn.hidden = !busy;
  if (empty) empty.hidden = messages.length > 0;
  const pending = pendingApprovals();
  if (approveBar) {
    // Not needed when one stack already offers "Approve all" for everything waiting.
    const stacks = [...([...log.querySelectorAll(".msg:not(.thinking)")].at(-1)?.querySelectorAll<HTMLElement>(".tool-stack[data-pending]") ?? [])];
    const covered = stacks.length === 1 && Number(stacks[0]!.dataset.pending) === pending.length;
    approveBar.hidden = pending.length < 2 || covered;
    const label = approveBar.querySelector(".count");
    if (label) label.textContent = `${pending.length} changes are waiting for your OK.`;
  }
  if (follow) toBottom();
  if (jump) jump.hidden = follow || atBottom();
}

function setUploading(on: boolean) {
  if (sendBtn) {
    sendBtn.disabled = on;
    sendBtn.textContent = on ? "Uploading…" : "Send";
    sendBtn.setAttribute("aria-busy", String(on));
  }
}
function showStatus(message: string) {
  if (!statusLine) return;
  statusLine.textContent = message;
  statusLine.hidden = false;
}

/** Replace the chosen files (the input's FileList can only be rebuilt via DataTransfer). */
function setFiles(files: File[]) {
  if (!filesInput) return;
  const dt = new DataTransfer();
  for (const f of files.slice(0, 10)) dt.items.add(f);
  filesInput.files = dt.files;
  showFiles();
}
const addFiles = (more: Iterable<File>) => setFiles([...(filesInput?.files ?? []), ...more]);

function showFiles() {
  if (!preview || !filesInput) return;
  preview.replaceChildren();
  [...(filesInput.files ?? [])].forEach((f, i) => {
    const chip = el("span", "attach-chip");
    const remove = el("button", "chip-remove", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${f.name}`);
    remove.addEventListener("click", () => {
      setFiles([...(filesInput.files ?? [])].filter((_, j) => j !== i));
      input?.focus();
    });
    chip.append(el("span", "file-kind", KIND_LABEL[kindOf(f.type, f.name)] ?? "File"), el("span", "file-name", f.name), remove);
    preview.appendChild(chip);
  });
  preview.hidden = !filesInput.files?.length;
}

if (root && log && form && input) {
  chat = new Chat(new State([], render), chatId);
  render();
  // Opened with ?chat=…: load that conversation from the server.
  if (new URLSearchParams(location.search).has("chat")) void openChat(chatId).catch(() => startNew());
  markActive();

  // Any upward movement is the reader taking over (wheel, touch, keys, scrollbar);
  // following resumes once they are back at the bottom. Auto-scroll only ever
  // moves down, so it can't be mistaken for the reader.
  let lastTop = scroller?.scrollTop ?? 0;
  scroller?.addEventListener(
    "scroll",
    () => {
      const top = scroller.scrollTop;
      if (top < lastTop - 1) follow = false;
      if (atBottom()) follow = true;
      lastTop = top;
      if (jump) jump.hidden = follow;
    },
    { passive: true },
  );
  scroller?.addEventListener("wheel", (e) => e.deltaY < 0 && (follow = false), { passive: true });
  jump?.addEventListener("click", () => {
    follow = true;
    scroller?.scrollTo({ top: scroller.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    jump.hidden = true;
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    const chosen = filesInput?.files?.length ? [...filesInput.files] : [];
    if (!text && !chosen.length) return;
    let files: FileUIPart[] = [];
    if (chosen.length) {
      // Upload once; the chat then refers to each file by id (no re-sending big files every turn).
      setUploading(true);
      try {
        const body = new FormData();
        for (const f of chosen) body.append("file", f);
        const r = await fetch("/api/admin/files/", { method: "POST", body, headers: { "X-CSRF-Token": csrf() } });
        const j = (await r.json().catch(() => ({}))) as { files?: { id: string; name: string; type: string }[]; error?: string };
        if (!r.ok || !j.files) throw new Error(j.error ?? `Upload failed (HTTP ${r.status}).`);
        files = j.files.map((f) => ({ type: "file", mediaType: f.type, filename: f.name, url: FILE_REF + f.id }));
      } catch (err) {
        showStatus((err as Error).message);
        setUploading(false);
        return;
      }
      setUploading(false);
    }
    input.value = "";
    if (filesInput) filesInput.value = "";
    showFiles();
    follow = true;
    void chat.sendMessage({ text: text || (files.every((f) => f.mediaType.startsWith("image/")) ? "Take a look at this." : "Take a look at the attached file."), files });
  });
  // Enter sends, Shift+Enter makes a new line. IME-safe: Enter that confirms a
  // Chinese/Japanese/Korean candidate (isComposing, or keyCode 229 in Safari) never sends.
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    if (e.isComposing || e.keyCode === 229) return;
    form.requestSubmit();
  });
  filesInput?.addEventListener("change", showFiles);
  // Paste a screenshot straight into the message box, or drop files on the composer.
  input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });
  form.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    form.classList.add("dropping");
  });
  form.addEventListener("dragleave", (e) => {
    if (!form.contains(e.relatedTarget as Node | null)) form.classList.remove("dropping");
  });
  form.addEventListener("drop", (e) => {
    form.classList.remove("dropping");
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    addFiles(e.dataTransfer.files);
  });
  stopBtn?.addEventListener("click", () => void chat.stop());
  approveBar?.querySelector(".approve-all")?.addEventListener("click", () => {
    for (const id of pendingApprovals()) void chat.addToolApprovalResponse({ id, approved: true });
  });
  approveBar?.querySelector(".decline-all")?.addEventListener("click", () => {
    for (const id of pendingApprovals()) void chat.addToolApprovalResponse({ id, approved: false, reason: "The admin declined" });
  });
  root.querySelector(".new-chat")?.addEventListener("click", startNew);
  for (const li of historyList?.querySelectorAll<HTMLLIElement>(".history-item") ?? []) {
    li.replaceWith(historyItem({ id: li.dataset.id!, title: li.querySelector(".history-title")?.textContent ?? "", updatedAt: li.querySelector("time")?.dateTime ?? "" }));
  }
  markActive();
  for (const b of root.querySelectorAll<HTMLButtonElement>("[data-suggest]")) {
    b.addEventListener("click", () => {
      input.value = b.dataset.suggest ?? "";
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  }
}

import { tool, type Tool } from "ai";
import { z } from "zod";
import { findArticle, findEvent, findPlayer, findTeam, getArticles, getRequests, getTeams, team } from "../../data";
import { runAs } from "../actor";
import { FormError } from "../forms";
import { CATEGORIES, deleteArticle, deleteTransfer, patchSettings, saveArticle, saveRankingAdjustments, setPicture } from "../mutations";
import { decideRequest } from "../team";
import { removeUpload, saveUploadBytes } from "../uploads";
import { describe, editImage, listFiles, makeSpreadsheet, needFile, readForModel, siteImageBytes, type ImageStep } from "./files";
import { driveRead, driveSearch, googleReady } from "./google";
import { getSearchConfig, pageText, safeGet, webSearch } from "./web";
import { storeFile } from "./files";
import { snapshot } from "../db";
import { DATASETS, exportFile, toCsv } from "../exports";
import { findSkill, listSkills } from "./skills";

/*
 * The assistant's wider toolbox: files (read, edit images, make
 * spreadsheets), the internet, Google Drive/Forms, and more of the site
 * (pictures, news, ranking, team requests, transfers, more settings). Tools
 * that change the site are in MORE_WRITE_TOOLS and wait for the admin's OK.
 */

const fileId = z.string().regex(/^[a-f0-9]{16}$/, "a file id from the chat, like 3f9a0c1b2d4e5f60").describe("File id shown next to an attachment or returned by a tool");
const fileOut = (f: { id: string; name: string; kind: string; width?: number; height?: number }) => ({ fileId: f.id, name: f.name, kind: f.kind, size: f.width ? `${f.width}×${f.height}px` : undefined, preview: `/api/admin/files/${f.id}` });

const step = z.discriminatedUnion("op", [
  z.object({ op: z.literal("crop"), left: z.number(), top: z.number(), width: z.number().positive(), height: z.number().positive() }),
  z.object({ op: z.literal("cropSquare"), focus: z.enum(["center", "subject"]).optional().describe("subject = keep the most interesting part, e.g. a face") }),
  z.object({ op: z.literal("resize"), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(), fit: z.enum(["contain", "cover", "inside"]).optional() }),
  z.object({ op: z.literal("rotate"), degrees: z.number() }),
  z.object({ op: z.literal("flip"), direction: z.enum(["horizontal", "vertical"]) }),
  z.object({ op: z.literal("adjust"), brightness: z.number().min(0.2).max(3).optional(), saturation: z.number().min(0).max(3).optional(), contrast: z.number().min(0.2).max(3).optional(), hue: z.number().min(-180).max(180).optional() }),
  z.object({ op: z.literal("grayscale") }),
  z.object({ op: z.literal("sharpen") }),
  z.object({ op: z.literal("blur"), sigma: z.number().optional() }),
  z.object({ op: z.literal("trim").describe("Cut away plain borders") }),
  z.object({ op: z.literal("removeBackground"), color: z.string().optional().describe("#rrggbb, or omit to use the corner colour"), tolerance: z.number().min(0).max(100).optional() }).describe("Make a plain background transparent (logos, cut-outs). Not for busy photo backgrounds."),
  z.object({ op: z.literal("pad"), size: z.number().int().optional(), background: z.string().optional() }).describe("Centre on a square canvas (transparent unless background is given)"),
  z.object({ op: z.literal("background"), color: z.string() }).describe("Fill transparent areas with a colour"),
]);

export function moreTools(actorName: string) {
  const owner = actorName;
  const as = <T>(fn: () => T) => runAs(`${actorName} (assistant)`, fn);
  const tools = {
    /* ------------------------------- Skills ------------------------------- */
    loadSkill: tool({
      description: "Load a skill's step-by-step instructions before doing a task it covers (see the skill list in your instructions).",
      inputSchema: z.object({ name: z.string().min(1).max(40) }),
      execute: ({ name }) => {
        const s = findSkill(name);
        if (!s) throw new FormError(`No skill "${name}". Skills: ${listSkills().map((x) => x.name).join(", ")}`);
        return `Skill ${s.name}:\n${s.body}`;
      },
    }),

    /* ------------------------------- Files -------------------------------- */
    listFiles: tool({
      description: "Files in the admin's assistant library (uploads, downloads, edits, made files), newest first.",
      inputSchema: z.object({}),
      execute: async () => (await listFiles(owner)).map((f) => ({ ...fileOut(f), from: f.from, added: f.createdAt.slice(0, 16) })),
    }),
    readFile: tool({
      description: "Read a document file: Excel/CSV sheets as rows, Word, PowerPoint, PDF or text as text. Use sheet/startRow/maxRows or offset to page through big files.",
      inputSchema: z.object({ fileId, sheet: z.string().max(100).optional(), startRow: z.number().int().min(1).optional(), maxRows: z.number().int().min(1).max(500).optional(), offset: z.number().int().min(0).optional() }),
      execute: async ({ fileId: id, ...opt }) => readForModel(await needFile(id, owner), opt),
    }),
    editImage: tool({
      description: "Edit an image like a photo editor: crop, square crop, resize, rotate, flip, brightness/contrast/saturation, grayscale, sharpen, blur, trim borders, make a plain background transparent, pad to square, fill background. Steps run in order and make a NEW file (the original stays); show the admin the result before using it on the site.",
      inputSchema: z.object({ fileId, steps: z.array(step).min(1).max(12), format: z.enum(["png", "jpg", "webp"]).optional().describe("png keeps transparency (logos); jpg for photos") }),
      execute: async ({ fileId: id, steps, format }) => fileOut(await editImage(owner, await needFile(id, owner, "image"), steps as ImageStep[], format)),
    }),
    exportData: tool({
      description: `Instant download of site data as CSV or Excel, built on the server (use this for any export of ${Object.keys(DATASETS).join(", ")}; never type the rows yourself). Optional filters: event slug, team slug.`,
      inputSchema: z.object({
        dataset: z.enum(Object.keys(DATASETS) as [keyof typeof DATASETS, ...(keyof typeof DATASETS)[]]),
        format: z.enum(["csv", "xlsx"]).default("csv"),
        event: z.string().max(80).optional(),
        team: z.string().max(80).optional(),
      }),
      execute: async ({ dataset, format, event, team }) => {
        const f = await exportFile(dataset, format, { event, team });
        return { ...fileOut(await storeFile(owner, f.body, f.name, "made")), rows: f.rows, download: true };
      },
    }),
    createSpreadsheet: tool({
      description: "Make a custom CSV or Excel file from rows you provide (only for data that exportData can't produce, e.g. a table you computed). First row is the header.",
      inputSchema: z.object({
        format: z.enum(["xlsx", "csv"]).default("xlsx"),
        name: z.string().min(1).max(80),
        sheets: z.array(z.object({ name: z.string().min(1).max(31), rows: z.array(z.array(z.union([z.string().max(2000), z.number(), z.null()])).max(60)).min(1).max(5000) })).min(1).max(10),
      }),
      execute: async ({ format, name, sheets }) => {
        if (format === "csv") {
          const base = name.replace(/\.(csv|xlsx)$/i, "");
          return { ...fileOut(await storeFile(owner, toCsv(sheets[0]!.rows.map((r) => r.map((v) => v ?? ""))), `${base}.csv`, "made")), download: true };
        }
        return { ...fileOut(await makeSpreadsheet(owner, name, sheets)), download: true };
      },
    }),

    /* ------------------------------ Pictures ------------------------------ */
    setPlayerPhoto: tool({
      description: "Use an image file as a player's photo (replaces the current one). A head-and-shoulders crop on a plain or transparent background looks best.",
      inputSchema: z.object({ player: z.string().min(1).max(80), fileId }),
      execute: ({ player, fileId: id }) => usePicture("player", player, "photo", id),
    }),
    setTeamLogo: tool({
      description: "Use an image file as a team's logo (replaces the current one). Square, transparent PNG works best.",
      inputSchema: z.object({ team: z.string().min(1).max(80), fileId }),
      execute: ({ team: t, fileId: id }) => usePicture("team", t, "logo", id),
    }),
    setEventImage: tool({
      description: "Use an image file as an event's logo or trophy photo.",
      inputSchema: z.object({ event: z.string().min(1).max(80), which: z.enum(["logo", "trophy"]), fileId }),
      execute: ({ event, which, fileId: id }) => usePicture("event", event, which === "logo" ? "logo" : "trophyImage", id),
    }),
    removePicture: tool({
      description: "Remove a player's photo, a team's logo or an event's logo/trophy photo.",
      inputSchema: z.object({ target: z.enum(["player", "team", "event"]), slug: z.string().min(1).max(80), which: z.enum(["photo", "logo", "trophy"]) }),
      execute: ({ target, slug, which }) =>
        as(async () => {
          const old = setPicture(target, slug, which === "trophy" ? "trophyImage" : which, undefined);
          await removeUpload(old);
          return { removed: true };
        }),
    }),

    /* ------------------------------ Internet ------------------------------ */
    openWebPage: tool({
      description: "Open a public web page and read its text, plus the pictures on it (useful to find a team's logo or a player's photo). Only public websites can be opened.",
      inputSchema: z.object({ url: z.url().max(2000), offset: z.number().int().min(0).optional() }),
      execute: async ({ url, offset = 0 }) => {
        const r = await safeGet(url, 3 * 1024 * 1024, "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5");
        if (r.status >= 400) throw new FormError(`The site answered HTTP ${r.status}.`);
        if (!/html|text|xml|json/.test(r.type)) throw new FormError(`That address is a ${r.type || "binary"} file, not a page. For pictures use downloadImage.`);
        const p = pageText(r.body.toString("utf8"), r.url);
        const page = p.text.slice(offset, offset + 15_000);
        return { url: r.url, title: p.title, description: p.description, text: page, more: p.text.length > offset + page.length ? `read on with offset ${offset + page.length}` : undefined, images: p.images.slice(0, 20) };
      },
    }),
    downloadImage: tool({
      description: "Download a picture from a public web address into the file library, to look at, edit or use as a photo/logo. Make sure the picture may be used.",
      inputSchema: z.object({ url: z.url().max(2000) }),
      execute: async ({ url }) => {
        const r = await safeGet(url, 10 * 1024 * 1024, "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8");
        if (r.status >= 400) throw new FormError(`The site answered HTTP ${r.status}.`);
        const name = decodeURIComponent(new URL(r.url).pathname.split("/").pop() || "image").slice(0, 80);
        const f = await storeFile(owner, r.body, name, "web");
        if (f.kind !== "image") throw new FormError("That address isn't a PNG, JPEG, WebP or GIF picture.");
        return fileOut(f);
      },
    }),
  };

  const search: Record<string, Tool> = getSearchConfig()
    ? {
        webSearch: tool({
          description: "Search the web. Returns titles, links and snippets; open a result with openWebPage for details.",
          inputSchema: z.object({ query: z.string().min(2).max(300) }),
          execute: ({ query }) => webSearch(query),
        }),
      }
    : {};

  const google: Record<string, Tool> = googleReady()
    ? {
        googleDriveSearch: tool({
          description: "Search the connected Google Drive (read-only) by name or content. type narrows it to sheets, docs, forms, slides, pdf, image or folder.",
          inputSchema: z.object({ query: z.string().max(200), type: z.enum(["any", "sheet", "doc", "form", "slides", "pdf", "image", "folder"]).optional(), folderId: z.string().max(100).optional() }),
          execute: ({ query, type, folderId }) => driveSearch(query, type, folderId),
        }),
        googleDriveRead: tool({
          description: "Read a Google Drive file by id or link: Google Sheets as rows, Docs/Slides as text, Google Forms as questions + all responses. Other files (Excel, Word, PDF, images) are copied into the file library and the reply gives their fileId.",
          inputSchema: z.object({ file: z.string().min(5).max(400).describe("File id or Drive/Docs/Forms link"), sheet: z.string().max(100).optional(), maxRows: z.number().int().min(1).max(1000).optional() }),
          execute: async ({ file, sheet, maxRows }) => {
            const r = await driveRead(owner, file, { sheet, maxRows });
            if (r.kind === "text") return r.text;
            return r.file.kind === "image" ? { ...fileOut(r.file), note: "Copied into the file library." } : `${describe(r.file)}\n\n${await readForModel(r.file, { maxRows })}`;
          },
        }),
      }
    : {};

  /* ------------------------------ More site ------------------------------- */
  const site = {
    listNews: tool({
      description: "News articles (newest first) with their slugs.",
      inputSchema: z.object({}),
      execute: () => getArticles().slice(0, 40).map((a) => ({ slug: a.slug, title: a.title, category: a.category, published: a.published })),
    }),
    getNews: tool({
      description: "One news article in full.",
      inputSchema: z.object({ slug: z.string().min(1).max(120) }),
      execute: ({ slug }) => findArticle(slug) ?? `No article "${slug}".`,
    }),
    saveNews: tool({
      description: "Publish a new news article, or edit one (give slug to edit). Body is a list of paragraphs.",
      inputSchema: z.object({
        slug: z.string().max(120).optional(),
        title: z.string().min(1).max(160),
        summary: z.string().min(1).max(300),
        category: z.enum(CATEGORIES as [string, ...string[]]),
        author: z.string().min(1).max(80),
        published: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        readMinutes: z.number().int().min(1).max(60).optional(),
        body: z.array(z.string().min(1).max(4000)).min(1).max(60),
        teams: z.array(z.string().max(80)).max(10).optional(),
        event: z.string().max(80).optional(),
      }),
      execute: (a) =>
        as(() => {
          if (a.slug && !findArticle(a.slug)) throw new FormError(`No article "${a.slug}".`);
          const f = new FormData();
          for (const k of ["title", "summary", "category", "author", "published"] as const) f.set(k, a[k]);
          f.set("readMinutes", String(a.readMinutes ?? Math.max(1, Math.round(a.body.join(" ").split(/\s+/).length / 200))));
          f.set("body", a.body.join("\n\n"));
          for (const t of a.teams ?? []) f.append("teams", t);
          if (a.event) f.set("relatedEvent", a.event);
          const saved = saveArticle(a.slug, f);
          return { slug: saved.slug, url: `/news/${saved.slug}/` };
        }),
    }),
    deleteNews: tool({
      description: "Delete a news article.",
      inputSchema: z.object({ slug: z.string().min(1).max(120) }),
      execute: ({ slug }) =>
        as(() => {
          if (!findArticle(slug)) throw new FormError(`No article "${slug}".`);
          deleteArticle(slug);
          return { deleted: slug };
        }),
    }),
    adjustRanking: tool({
      description: "Set manual ranking point adjustments for teams (added on top of the computed points; 0 removes an adjustment).",
      inputSchema: z.object({ changes: z.array(z.object({ team: z.string().min(1).max(80), adjust: z.number().int().min(-1000).max(1000) })).min(1).max(40) }),
      execute: ({ changes }) =>
        as(() => {
          const f = new FormData();
          const cur = new Map(snapshot().ranking.map((r) => [r.team, r.adjust ?? 0]));
          for (const c of changes) if (!findTeam(c.team)) throw new FormError(`No team "${c.team}".`);
          for (const t of getTeams()) f.set(`adjust_${t.slug}`, String(changes.find((c) => c.team === t.slug)?.adjust ?? cur.get(t.slug) ?? 0));
          saveRankingAdjustments(f);
          return { changed: changes.map((c) => `${team(c.team).name} ${c.adjust >= 0 ? "+" : ""}${c.adjust}`) };
        }),
    }),
    listTeamRequests: tool({
      description: "Requests sent by team accounts (transfers, event sign-ups), pending first.",
      inputSchema: z.object({}),
      execute: () =>
        getRequests()
          .toSorted((a, b) => Number(b.status === "pending") - Number(a.status === "pending") || b.createdAt.localeCompare(a.createdAt))
          .slice(0, 40),
    }),
    decideTeamRequest: tool({
      description: "Approve or reject a team's request (approving a transfer moves the player; approving a sign-up adds the team to the event).",
      inputSchema: z.object({ id: z.string().min(1).max(80), approve: z.boolean(), reason: z.string().max(200).optional() }),
      execute: ({ id, approve, reason }) => as(() => ({ status: decideRequest(id, approve, reason).status })),
    }),
    deleteTransfer: tool({
      description: "Remove one move from the transfer history (the player's current team doesn't change).",
      inputSchema: z.object({ id: z.string().min(1).max(80) }),
      execute: ({ id }) => as(() => (deleteTransfer(id), { deleted: id })),
    }),
    updateSiteText: tool({
      description: "Change site wording: top-bar menu labels, side-column box titles, page intros. Only send what changes.",
      inputSchema: z.object({
        menu: z.record(z.enum(["matches", "results", "events", "ranking", "players", "news", "season"]), z.string().min(1).max(30)).optional(),
        boxTitles: z.object({ award: z.string().max(40), awardName: z.string().max(40), ranking: z.string().max(40), activity: z.string().max(40), events: z.string().max(40), transfers: z.string().max(40) }).partial().optional(),
        intros: z.object({ matches: z.string().max(200), ranking: z.string().max(300), playerRank: z.string().max(300), season: z.string().max(300) }).partial().optional(),
      }),
      execute: (p) => as(() => (patchSettings({ text: p }), { changed: Object.keys(p) })),
    }),
  };

  async function usePicture(target: "player" | "team" | "event", slug: string, field: "photo" | "logo" | "trophyImage", id: string) {
    const rec = target === "player" ? findPlayer(slug) : target === "team" ? findTeam(slug) : findEvent(slug);
    if (!rec) throw new FormError(`No ${target} "${slug}".`);
    const f = await needFile(id, owner, "image");
    return as(async () => {
      const name = await saveUploadBytes(new Uint8Array(await siteImageBytes(f)), "The picture");
      const old = setPicture(target, slug, field, name);
      await removeUpload(old);
      return { done: true, url: target === "player" ? `/players/${slug}/` : target === "team" ? `/teams/${slug}/` : `/events/${slug}/` };
    });
  }

  return { ...tools, ...search, ...google, ...site };
}

export const MORE_WRITE_TOOLS = ["setPlayerPhoto", "setTeamLogo", "setEventImage", "removePicture", "saveNews", "deleteNews", "adjustRanking", "decideTeamRequest", "deleteTransfer", "updateSiteText"] as const;

import ExcelJS from "exceljs";
import { getEvents, getMatches, getPlayers, getRanking, getSeasons, getTeams, getTransfers, matchStart, playerLeaderboard, team } from "../data";
import { FormError } from "./forms";

/*
 * Data exports, built on the server in one pass (instant, any size), for
 * the admin's Export buttons and the assistant's exportData tool. CSV opens
 * cleanly in Excel (UTF-8 BOM) and cells that start like a formula are
 * escaped, so an exported name can never run as a spreadsheet formula.
 */
export const DATASETS = {
  teams: "Teams",
  players: "Players",
  matches: "Matches",
  results: "Results (map scores)",
  ranking: "Ranking",
  stats: "Player stats",
  events: "Events",
  transfers: "Transfers",
  seasons: "Season awards",
} as const;
export type Dataset = keyof typeof DATASETS;
export const isDataset = (v: unknown): v is Dataset => typeof v === "string" && v in DATASETS;
type Cell = string | number;
export interface Table {
  name: string;
  rows: Cell[][];
}
export interface ExportFilter {
  event?: string;
  team?: string;
}

const name = (slug: string) => (slug ? team(slug).name : "TBD");
const tag = (slug: string) => (slug ? team(slug).tag : "");

export function buildTable(dataset: Dataset, f: ExportFilter = {}): Table {
  const inEvent = (ev: string) => !f.event || ev === f.event;
  const hasTeam = (...slugs: string[]) => !f.team || slugs.includes(f.team);
  switch (dataset) {
    case "teams":
      return { name: "Teams", rows: [["Team", "Tag", "School", "Country/region", "Founded", "Coach", "Slug"], ...getTeams().filter((t) => hasTeam(t.slug)).map((t) => [t.name, t.tag, t.school ?? "", t.country, t.founded, t.coach, t.slug])] };
    case "players":
      return {
        name: "Players",
        rows: [
          ["Nickname", "First name", "Last name", "Team", "Status", "Role", "Second role", "Country/region", "Age", "In-game name", "Steam ID", "Slug"],
          ...getPlayers()
            .filter((p) => hasTeam(p.team))
            .map((p) => [p.nickname, p.firstName, p.lastName, p.team ? name(p.team) : "", p.status ?? "active", p.role, p.role2 ?? "", p.countryCode, p.age || "", p.ign ?? "", p.steamId ?? "", p.slug]),
        ],
      };
    case "matches":
      return {
        name: "Matches",
        rows: [
          ["ID", "Event", "Stage", "Start (event time)", "Best of", "Status", "Team A", "Team B", "Score A", "Score B"],
          ...getMatches()
            .filter((m) => inEvent(m.event) && hasTeam(m.teamA, m.teamB))
            .toSorted((a, b) => matchStart(a).epochMilliseconds - matchStart(b).epochMilliseconds)
            .map((m) => [m.id, m.event, m.stage, m.start.replace("T", " "), m.bestOf, m.status, name(m.teamA), name(m.teamB), m.status === "upcoming" ? "" : m.seriesA, m.status === "upcoming" ? "" : m.seriesB]),
        ],
      };
    case "results":
      return {
        name: "Results",
        rows: [
          ["Match ID", "Event", "Stage", "Date", "Map #", "Map", "Team A", "Team B", "Rounds A", "Rounds B"],
          ...getMatches()
            .filter((m) => m.status !== "upcoming" && inEvent(m.event) && hasTeam(m.teamA, m.teamB))
            .flatMap((m) => m.maps.filter((x) => x.scoreA !== undefined).map((x, i) => [m.id, m.event, m.stage, m.start.slice(0, 10), i + 1, x.map, name(m.teamA), name(m.teamB), x.scoreA ?? "", x.scoreB ?? ""])),
        ],
      };
    case "ranking":
      return { name: "Ranking", rows: [["Rank", "Team", "Tag", "Points", "Change (7 days)"], ...getRanking().map((r, i) => [i + 1, name(r.team), tag(r.team), r.points, r.change])] };
    case "stats":
      return {
        name: "Player stats",
        rows: [
          ["Player", "Team", "Maps", "Rating", "K", "D", "K/D", "+/-", "ADR", "KAST %", "HS %"],
          ...playerLeaderboard(1, f.event ? (m) => m.event === f.event : undefined)
            .filter((s) => hasTeam(s.player.team))
            .map((s) => [s.player.nickname, s.player.team ? name(s.player.team) : "", s.maps, +s.rating.toFixed(2), s.kills, s.deaths, +s.kd.toFixed(2), s.diff, +s.adr.toFixed(1), +s.kast.toFixed(1), +s.hs.toFixed(1)]),
        ],
      };
    case "events":
      return { name: "Events", rows: [["Event", "Tier", "Status", "Start", "End", "Location", "Online", "Prize pool (USD)", "Teams", "Winner", "Slug"], ...getEvents().map((e) => [e.name, e.tier, e.status, e.startDate, e.endDate, e.location, e.online ? "yes" : "no", e.prizePool, e.teams.length, e.winner ? name(e.winner) : "", e.slug])] };
    case "transfers":
      return {
        name: "Transfers",
        rows: [
          ["Date", "Player", "From", "To", "New status", "Note"],
          ...getTransfers()
            .filter((t) => hasTeam(t.from, t.to))
            .toSorted((a, b) => b.date.localeCompare(a.date))
            .map((t) => [t.date, getPlayers().find((p) => p.slug === t.player)?.nickname ?? t.player, t.from ? name(t.from) : "—", t.to ? name(t.to) : "—", t.toStatus, t.note ?? ""]),
        ],
      };
    case "seasons":
      return {
        name: "Season awards",
        rows: [["Season", "Place", "Player", "Note"], ...getSeasons().flatMap((s) => s.top.map((t, i) => [s.name, i + 1, getPlayers().find((p) => p.slug === t.player)?.nickname ?? t.player, t.note ?? ""]))],
      };
  }
}

/** Stop "=cmd()"-style cells from running as formulas when opened in a spreadsheet app. */
const safe = (v: Cell) => (typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

export function toCsv(rows: Cell[][]): Buffer {
  const esc = (v: Cell) => {
    const s = String(safe(v));
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return Buffer.from(`﻿${rows.map((r) => r.map(esc).join(",")).join("\r\n")}\r\n`, "utf8");
}

export async function toXlsx(tables: Table[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ISEC";
  for (const t of tables) {
    const ws = wb.addWorksheet(t.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31) || "Sheet");
    for (const r of t.rows) ws.addRow(r.map(safe));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: "frozen", ySplit: 1 }];
    ws.columns.forEach((col) => {
      let w = 8;
      col.eachCell?.({ includeEmpty: false }, (c) => (w = Math.max(w, Math.min(50, String(c.value ?? "").length + 2))));
      col.width = w;
    });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function exportFile(dataset: Dataset, format: "csv" | "xlsx", f: ExportFilter = {}) {
  if (f.event && !getEvents().some((e) => e.slug === f.event)) throw new FormError(`No event "${f.event}".`);
  if (f.team && !getTeams().some((t) => t.slug === f.team)) throw new FormError(`No team "${f.team}".`);
  const t = buildTable(dataset, f);
  const day = new Date().toISOString().slice(0, 10);
  const base = `isec-${dataset}${f.event ? `-${f.event}` : ""}${f.team ? `-${f.team}` : ""}-${day}`;
  return {
    name: `${base}.${format}`,
    rows: t.rows.length - 1,
    body: format === "csv" ? toCsv(t.rows) : await toXlsx([t]),
    type: format === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
}

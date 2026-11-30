import { tool } from "ai";
import { z } from "zod";
import { findEvent, findMatch, findPlayer, findTeam, getMatches, getRanking, getSeasons, getTransfers, matchStart, playerLeaderboard, team } from "../../data";
import { runAs } from "../actor";
import { auditLog } from "../db";
import { FormError } from "../forms";
import { MAP_POOL, ROLES, saveSeason, savePlayer, saveTeam, updateMatch } from "../mutations";
import { DELAYS, feedFor, setFeedSync } from "../ingest";
import { applyPlayer, playerFields } from "./tools";

/*
 * Operations toolbox: answer questions from the data (ranking, stats,
 * schedules, history, audit log) and do bulk work in one approval (import a
 * whole roster sheet, edit match details and veto, seasons).
 */
const slug = z.string().min(1).max(80);
const name = (s: string) => (s ? team(s).name : "TBD");

export function opsTools(actorName: string) {
  const as = <T>(fn: () => T) => runAs(`${actorName} (assistant)`, fn);
  return {
    /* -------------------------------- Read -------------------------------- */
    getRanking: tool({
      description: "Current team ranking (points = Elo + adjustment, change = places over 7 days).",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional() }),
      execute: ({ limit = 30 }) => getRanking().slice(0, limit).map((r, i) => ({ rank: i + 1, team: r.team, name: team(r.team).name, points: r.points, change: r.change })),
    }),
    getPlayerStats: tool({
      description: "Player stats leaderboard (rating, K/D, ADR, KAST, HS%, maps), optionally for one event or team.",
      inputSchema: z.object({
        event: slug.optional(),
        team: slug.optional(),
        minMaps: z.number().int().min(0).max(50).optional(),
        sortBy: z.enum(["rating", "kd", "adr", "kast", "hs", "kills", "maps"]).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      execute: ({ event, team: t, minMaps = 1, sortBy = "rating", limit = 20 }) => {
        if (event && !findEvent(event)) throw new FormError(`No event "${event}".`);
        const rows = playerLeaderboard(minMaps, event ? (m) => m.event === event : undefined).filter((s) => !t || s.player.team === t);
        return rows
          .toSorted((a, b) => (b[sortBy] as number) - (a[sortBy] as number))
          .slice(0, limit)
          .map((s) => ({ player: s.player.slug, nickname: s.player.nickname, team: s.player.team || null, maps: s.maps, rating: +s.rating.toFixed(2), kd: +s.kd.toFixed(2), adr: +s.adr.toFixed(1), kast: +s.kast.toFixed(1), hs: +s.hs.toFixed(1), kills: s.kills, deaths: s.deaths }));
      },
    }),
    listMatches: tool({
      description: "Matches filtered by event, team, status and date range (YYYY-MM-DD, event-local start dates), soonest first for upcoming, latest first otherwise.",
      inputSchema: z.object({
        event: slug.optional(),
        team: slug.optional(),
        status: z.enum(["upcoming", "live", "completed"]).optional(),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      execute: ({ event, team: t, status, from, to, limit = 60 }) =>
        getMatches()
          .filter((m) => (!event || m.event === event) && (!t || m.teamA === t || m.teamB === t) && (!status || m.status === status) && (!from || m.start.slice(0, 10) >= from) && (!to || m.start.slice(0, 10) <= to))
          .toSorted((a, b) => (status === "upcoming" ? 1 : -1) * (matchStart(a).epochMilliseconds - matchStart(b).epochMilliseconds))
          .slice(0, limit)
          .map((m) => ({ id: m.id, event: m.event, stage: m.stage, start: m.start, status: m.status, bestOf: m.bestOf, match: `${name(m.teamA)} vs ${name(m.teamB)}`, score: m.status === "upcoming" ? null : `${m.seriesA}-${m.seriesB}` })),
    }),
    listTransfers: tool({
      description: "Transfer history (newest first), optionally for one player or team.",
      inputSchema: z.object({ player: slug.optional(), team: slug.optional(), limit: z.number().int().min(1).max(200).optional() }),
      execute: ({ player, team: t, limit = 40 }) =>
        getTransfers()
          .filter((x) => (!player || x.player === player) && (!t || x.from === t || x.to === t))
          .toSorted((a, b) => b.date.localeCompare(a.date))
          .slice(0, limit)
          .map((x) => ({ id: x.id, date: x.date, player: x.player, from: x.from || "none", to: x.to || x.toStatus, note: x.note ?? null })),
    }),
    getAuditLog: tool({
      description: "Recent changes to the site: who did what and when (newest first).",
      inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional(), actor: z.string().max(80).optional() }),
      execute: ({ limit = 50, actor }) => auditLog(actor ? 500 : limit).filter((r) => !actor || r.actor.includes(actor)).slice(0, limit),
    }),
    listSeasons: tool({
      description: "Seasons with their awards (top players, team of the season).",
      inputSchema: z.object({}),
      execute: () => getSeasons(),
    }),

    /* -------------------------------- Bulk -------------------------------- */
    createTeams: tool({
      description: "Create several teams in one go (e.g. from a spreadsheet). Teams that fail are reported and the rest are still created.",
      inputSchema: z.object({
        teams: z
          .array(z.object({ name: z.string().min(1).max(60), tag: z.string().min(2).max(4), countryCode: z.string().length(2), founded: z.number().int().min(1990).max(2100), coach: z.string().max(60).optional(), school: z.string().max(100).optional() }))
          .min(1)
          .max(64),
      }),
      execute: ({ teams }) =>
        as(() => {
          const out: { name: string; slug?: string; error?: string }[] = [];
          for (const t of teams) {
            try {
              const f = new FormData();
              for (const [k, v] of Object.entries(t)) if (v !== undefined) f.set(k, String(v));
              out.push({ name: t.name, slug: saveTeam(undefined, f).slug });
            } catch (e) {
              out.push({ name: t.name, error: e instanceof Error ? e.message : "failed" });
            }
          }
          return { created: out.filter((x) => x.slug).length, results: out };
        }),
    }),
    createPlayers: tool({
      description: "Add several players in one go (e.g. a whole roster sheet), optionally straight onto teams. Players that fail are reported and the rest are still added.",
      inputSchema: z.object({ players: z.array(z.object({ ...playerFields, nickname: z.string().min(1).max(32), role: z.enum(ROLES as [string, ...string[]]).default("Rifler") })).min(1).max(100) }),
      execute: ({ players }) =>
        as(() => {
          const out: { nickname: string; slug?: string; error?: string }[] = [];
          for (const p of players) {
            try {
              const f = applyPlayer(new FormData(), { status: p.team ? "active" : "free", ...p });
              f.set("moveNote", "Added by the assistant");
              out.push({ nickname: p.nickname, slug: savePlayer(undefined, f).slug });
            } catch (e) {
              out.push({ nickname: p.nickname, error: e instanceof Error ? e.message : "failed" });
            }
          }
          return { added: out.filter((x) => x.slug).length, results: out };
        }),
    }),

    /* ------------------------------- Matches ------------------------------ */
    updateMatchDetails: tool({
      description: "Change a match's event, stage, format, start time, teams or stars. Only send what changes.",
      inputSchema: z.object({
        matchId: z.string().min(1).max(20),
        event: slug.optional(),
        stage: z.string().min(1).max(80).optional(),
        bestOf: z.union([z.literal(1), z.literal(3), z.literal(5)]).optional(),
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).optional().describe("Event-local time YYYY-MM-DDTHH:mm"),
        teamA: slug.nullable().optional().describe("null = TBD"),
        teamB: slug.nullable().optional().describe("null = TBD"),
        stars: z.number().int().min(0).max(3).optional(),
      }),
      execute: ({ matchId, ...c }) =>
        as(() => {
          const m = findMatch(matchId);
          if (!m) throw new FormError(`No match ${matchId}.`);
          const f = new FormData();
          const v = { event: m.event, stage: m.stage, bestOf: m.bestOf, start: m.start, teamA: m.teamA, teamB: m.teamB, stars: m.stars ?? 0, ...c };
          for (const [k, x] of Object.entries(v)) f.set(k, x === null || x === undefined ? "" : String(x));
          const saved = updateMatch(m.id, "meta", f);
          return { id: saved.id, match: `${name(saved.teamA)} vs ${name(saved.teamB)}`, start: saved.start, stage: saved.stage, bestOf: saved.bestOf };
        }),
    }),
    setVeto: tool({
      description: "Set a match's map veto in order (up to 7 steps). team A/B is who acted; 'left over' has no team.",
      inputSchema: z.object({
        matchId: z.string().min(1).max(20),
        steps: z.array(z.object({ team: z.enum(["A", "B"]).optional(), action: z.enum(["removed", "picked", "left over"]), map: z.enum(MAP_POOL as [string, ...string[]]) })).min(1).max(7),
      }),
      execute: ({ matchId, steps }) =>
        as(() => {
          if (!findMatch(matchId)) throw new FormError(`No match ${matchId}.`);
          const f = new FormData();
          steps.forEach((s, i) => {
            f.set(`veto_map_${i}`, s.map);
            f.set(`veto_team_${i}`, s.team ?? "");
            f.set(`veto_action_${i}`, s.action);
          });
          return { veto: updateMatch(matchId, "veto", f).veto.map((v) => `${v.team ? team(v.team).tag : "—"} ${v.action} ${v.map}`) };
        }),
    }),

    setServerDelay: tool({
      description: "Broadcast delay for a match's game-server feed: the site shows server data this many seconds late (0 = real time). paused true stops showing new server data until resumed (then it catches up).",
      inputSchema: z.object({ matchId: z.string().min(1).max(20), delay: z.union(DELAYS.map((d) => z.literal(d)) as [z.ZodLiteral<0>, z.ZodLiteral<30>, ...z.ZodLiteral<number>[]]).optional(), paused: z.boolean().optional() }),
      execute: ({ matchId, delay, paused }) =>
        as(() => {
          const feed = feedFor(matchId);
          if (!feed) throw new FormError("No game server is connected to that match.");
          setFeedSync(matchId, delay ?? feed.delay ?? 0, paused ?? feed.paused ?? false);
          return { delay: delay ?? feed.delay ?? 0, paused: paused ?? feed.paused ?? false };
        }),
    }),

    /* ------------------------------- Seasons ------------------------------ */
    saveSeason: tool({
      description: "Create or edit a season and its awards: top players in order (up to 10, with optional notes) and team of the season. Give slug to edit.",
      inputSchema: z.object({
        slug: slug.optional(),
        name: z.string().min(1).max(80),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        published: z.boolean().optional(),
        top: z.array(z.object({ player: slug, note: z.string().max(280).optional() })).max(10).optional(),
        teamOfSeason: slug.optional(),
        teamNote: z.string().max(280).optional(),
      }),
      execute: (s) =>
        as(() => {
          if (s.slug && !getSeasons().some((x) => x.slug === s.slug)) throw new FormError(`No season "${s.slug}".`);
          for (const t of s.top ?? []) if (!findPlayer(t.player)) throw new FormError(`No player "${t.player}".`);
          if (s.teamOfSeason && !findTeam(s.teamOfSeason)) throw new FormError(`No team "${s.teamOfSeason}".`);
          const f = new FormData();
          f.set("name", s.name);
          f.set("startDate", s.startDate);
          f.set("endDate", s.endDate);
          if (s.published) f.set("published", "on");
          (s.top ?? []).forEach((t, i) => {
            f.set(`top_${i}`, t.player);
            if (t.note) f.set(`note_${i}`, t.note);
          });
          if (s.teamOfSeason) f.set("teamOfSeason", s.teamOfSeason);
          if (s.teamNote) f.set("teamNote", s.teamNote);
          const saved = saveSeason(s.slug, f);
          return { slug: saved.slug, published: saved.published };
        }),
    }),
  };
}

export const OPS_WRITE_TOOLS = ["createTeams", "createPlayers", "updateMatchDetails", "setVeto", "saveSeason", "setServerDelay"] as const;

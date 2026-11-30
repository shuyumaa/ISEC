import type { APIRoute } from "astro";
import { getArticles, getEvents, getMatches, getPlayers, getTeams, team } from "../../../data";
import { snapshot } from "../../../server/db";

/** Everything the ⌘K palette can jump to (admin-only via middleware). */
export const GET: APIRoute = ({ locals }) => {
  if (locals.user?.role !== "admin") return new Response("Not found", { status: 404 });
  const name = (slug: string) => (slug ? team(slug).name : "TBD");
  const items: { label: string; sub: string; href: string; kind: string }[] = [
    ...[
      ["Dashboard", "/admin/"],
      ["AI assistant", "/admin/assistant/"],
      ["Matches", "/admin/matches/"],
      ["Schedule a match", "/admin/matches/?new=1#new"],
      ["Ranking", "/admin/ranking/"],
      ["Team requests", "/admin/requests/"],
      ["Events", "/admin/events/"],
      ["New event", "/admin/events/new/"],
      ["Teams", "/admin/teams/"],
      ["New team", "/admin/teams/new/"],
      ["Players", "/admin/players/"],
      ["New player", "/admin/players/new/"],
      ["News", "/admin/news/"],
      ["New article", "/admin/news/new/"],
      ["Seasons & awards", "/admin/seasons/"],
      ["Accounts", "/admin/accounts/"],
      ["Site settings", "/admin/settings/"],
      ["AI provider", "/admin/assistant/settings/"],
    ].map(([label, href]) => ({ label: label!, sub: "Page", href: href!, kind: "page" })),
    ...getEvents().map((e) => ({ label: e.name, sub: `Event · ${e.startDate}`, href: `/admin/events/${e.slug}/`, kind: "event" })),
    ...getTeams().map((t) => ({ label: t.name, sub: `Team · ${t.tag}${t.school ? ` · ${t.school}` : ""}`, href: `/admin/teams/${t.slug}/`, kind: "team" })),
    ...getPlayers().map((p) => ({ label: p.nickname, sub: `Player · ${[p.firstName, p.lastName].filter(Boolean).join(" ")}${p.team ? ` · ${team(p.team).tag}` : ""}`, href: `/admin/players/${p.slug}/`, kind: "player" })),
    ...getMatches().map((m) => ({ label: `${name(m.teamA)} vs ${name(m.teamB)}`, sub: `Match ${m.id} · ${m.stage} · ${m.status}`, href: `/admin/matches/${m.id}/`, kind: "match" })),
    ...getArticles().map((a) => ({ label: a.title, sub: `News · ${a.published}`, href: `/admin/news/${a.slug}/`, kind: "news" })),
    ...snapshot().seasons.map((s) => ({ label: s.name, sub: "Season", href: `/admin/seasons/${s.slug}/`, kind: "season" })),
  ];
  return Response.json(items, { headers: { "Cache-Control": "no-store" } });
};

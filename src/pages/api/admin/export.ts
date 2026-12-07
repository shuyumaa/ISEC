import type { APIRoute } from "astro";
import { exportFile, isDataset } from "../../../server/exports";
import { FormError } from "../../../server/forms";

/** GET /api/admin/export?dataset=players&format=csv[&event=…][&team=…] (admin-only via middleware). */
export const GET: APIRoute = async ({ url, locals }) => {
  if (locals.user?.role !== "admin") return new Response("Not found", { status: 404 });
  const dataset = url.searchParams.get("dataset");
  const format = url.searchParams.get("format") === "xlsx" ? "xlsx" : "csv";
  if (!isDataset(dataset)) return new Response("Unknown dataset", { status: 400 });
  try {
    const f = await exportFile(dataset, format, { event: url.searchParams.get("event") || undefined, team: url.searchParams.get("team") || undefined });
    return new Response(new Uint8Array(f.body), { headers: { "Content-Type": f.type, "Content-Disposition": `attachment; filename="${f.name}"`, "Cache-Control": "no-store" } });
  } catch (e) {
    return new Response(e instanceof FormError ? e.message : "Export failed", { status: 400 });
  }
};

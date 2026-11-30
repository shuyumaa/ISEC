import type { APIRoute } from "astro";
import { fileBytes, getFile } from "../../../../server/ai/files";

/*
 * An assistant file for its owner (admin-only via middleware: /api/admin/*).
 * Images are shown inline; everything else downloads, sandboxed, so an
 * uploaded or fetched file can never run as a page on this site.
 */
export const GET: APIRoute = async ({ params, locals }) => {
  const user = locals.user;
  if (user?.role !== "admin") return new Response("Not found", { status: 404 });
  const f = await getFile(params.id ?? "", user.username);
  if (!f) return new Response("Not found", { status: 404 });
  const inline = f.kind === "image";
  const ascii = f.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return new Response(new Uint8Array(await fileBytes(f)), {
    headers: {
      "Content-Type": inline ? f.type : "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      "Cache-Control": "private, max-age=3600",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
};

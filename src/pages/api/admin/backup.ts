import type { APIRoute } from "astro";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import JSZip from "jszip";
import { DATA_DIR, db } from "../../../server/db";
import { UPLOAD_DIR } from "../../../server/uploads";

/*
 * One-click backup (admin-only via middleware): a consistent copy of the
 * database (VACUUM INTO, safe while the site runs) plus the uploaded images,
 * as a zip. Secret keys stay on the server, so saved API keys must be pasted
 * again after restoring on another server.
 */
export const GET: APIRoute = async ({ locals }) => {
  if (locals.user?.role !== "admin") return new Response("Not found", { status: 404 });
  const tmp = join(DATA_DIR, `.backup-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const zip = new JSZip();
    zip.file("isec.db", await readFile(tmp));
    for (const f of await readdir(UPLOAD_DIR)) {
      if (f.startsWith(".")) continue;
      const p = join(UPLOAD_DIR, f);
      if ((await stat(p)).isFile()) zip.file(`uploads/${f}`, await readFile(p));
    }
    const body = await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
    const day = new Date().toISOString().slice(0, 10);
    return new Response(body, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="isec-backup-${day}.zip"`,
        "Cache-Control": "no-store",
      },
    });
  } finally {
    await rm(tmp, { force: true });
  }
};

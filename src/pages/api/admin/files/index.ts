import type { APIRoute } from "astro";
import { FormError } from "../../../../server/forms";
import { MAX_FILE, storeFile } from "../../../../server/ai/files";

/*
 * Upload attachments for the assistant (admin-only, CSRF-checked in
 * middleware). Each file is stored once and the chat then refers to it by id,
 * so big spreadsheets aren't sent again with every message.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  const user = locals.user;
  if (user?.role !== "admin") return new Response("Not found", { status: 404 });
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: "Bad request" }, { status: 400 });
  }
  const files = form.getAll("file").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) return Response.json({ error: "Choose a file." }, { status: 400 });
  if (files.length > 10) return Response.json({ error: "Attach at most 10 files at a time." }, { status: 400 });
  const out = [];
  for (const f of files) {
    if (f.size > MAX_FILE) return Response.json({ error: `"${f.name}" is larger than 15 MB.` }, { status: 413 });
    try {
      const m = await storeFile(user.username, Buffer.from(await f.arrayBuffer()), f.name, "upload");
      out.push({ id: m.id, name: m.name, kind: m.kind, type: m.kind === "image" ? m.type : m.type.split(";")[0] });
    } catch (e) {
      return Response.json({ error: e instanceof FormError ? e.message : `"${f.name}" couldn't be saved.` }, { status: 422 });
    }
  }
  return Response.json({ files: out });
};

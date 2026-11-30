import type { UIMessage } from "ai";
import { FormError } from "../forms";
import { describe, fileBytes, getFile, readForModel, storeFile, type FileMeta } from "./files";

/*
 * Attachments in the conversation. The browser sends new files as data: URLs;
 * they are stored once (server/ai/files.ts) and referred to as isec-file:<id>
 * from then on, so saved chats keep a small reference instead of the bytes
 * and still show the file when reopened.
 *
 * Two versions of the messages come out:
 *  - forStore: what the chat history keeps and the browser shows.
 *  - forModel: what the AI reads: images as images, documents as text, and a
 *    [file <id> …] line so it can pass the id to tools.
 */
export const FILE_REF = "isec-file:";

function decodeDataUrl(url: string): Buffer | undefined {
  const m = /^data:[^,]*?(;base64)?,(.*)$/s.exec(url);
  if (!m) return undefined;
  return m[1] ? Buffer.from(m[2]!, "base64") : Buffer.from(decodeURIComponent(m[2]!), "utf8");
}

type Part = UIMessage["parts"][number];

export async function prepareMessages(messages: UIMessage[], owner: string): Promise<{ forStore: UIMessage[]; forModel: UIMessage[] }> {
  const forStore: UIMessage[] = [];
  const forModel: UIMessage[] = [];
  // Only the latest few documents are inlined in full; older ones are summarised (readFile reads them again).
  let inlineBudget = 3;
  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const m = messages[mi]!;
    const storeParts: Part[] = [];
    const modelParts: Part[] = [];
    for (const p of m.parts) {
      if (p.type !== "file" || m.role !== "user") {
        storeParts.push(p);
        modelParts.push(p);
        continue;
      }
      let f: FileMeta | undefined;
      let problem: string | undefined;
      try {
        if (p.url.startsWith("data:")) {
          const bytes = decodeDataUrl(p.url);
          if (!bytes) throw new FormError("The file didn't arrive in one piece.");
          f = await storeFile(owner, bytes, p.filename ?? "file", "upload");
        } else if (p.url.startsWith(FILE_REF)) {
          f = await getFile(p.url.slice(FILE_REF.length), owner);
          if (!f) problem = `"${p.filename ?? "file"}" is no longer kept (files are kept 30 days).`;
        } else problem = `"${p.filename ?? "file"}" (screenshot from before files were kept) isn't available any more.`;
      } catch (e) {
        problem = e instanceof FormError ? e.message : `"${p.filename ?? "file"}" couldn't be read.`;
      }
      if (!f) {
        storeParts.push({ ...p, url: p.url.startsWith("data:") ? "" : p.url });
        modelParts.push({ type: "text", text: `[Attachment not readable: ${problem}]` });
        continue;
      }
      storeParts.push({ type: "file", mediaType: f.kind === "image" ? f.type : f.type.split(";")[0]!, filename: f.name, url: FILE_REF + f.id });
      if (f.kind === "image") {
        const data = (await fileBytes(f)).toString("base64");
        modelParts.push({ type: "file", mediaType: f.type, filename: f.name, url: `data:${f.type};base64,${data}` });
        modelParts.push({ type: "text", text: describe(f) });
      } else if (inlineBudget > 0) {
        inlineBudget--;
        let body: string;
        try {
          body = await readForModel(f, { maxRows: 150 });
        } catch (e) {
          body = `${describe(f)} couldn't be read: ${e instanceof Error ? e.message : "unknown error"}`;
        }
        modelParts.push({ type: "text", text: body });
      } else modelParts.push({ type: "text", text: `${describe(f)} (attached earlier; use readFile to read it)` });
    }
    forStore.unshift({ ...m, parts: storeParts });
    forModel.unshift({ ...m, parts: modelParts });
  }
  return { forStore, forModel };
}

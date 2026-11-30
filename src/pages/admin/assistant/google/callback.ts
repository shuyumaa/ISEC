import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import { finishAuth } from "../../../../server/ai/google";
import { FormError } from "../../../../server/forms";
import { servedOverHttps } from "../../../../server/origin";

/** Google sends the admin back here after they allow access. */
export const GET: APIRoute = async ({ request, url, cookies, redirect, locals }) => {
  if (locals.user?.role !== "admin") return new Response("Not found", { status: 404 });
  const https = servedOverHttps(request, url);
  const name = https ? "__Host-isec_google" : "isec_google";
  const [state, verifier] = (cookies.get(name)?.value ?? "").split(".");
  cookies.delete(name, { path: "/", secure: https });
  const back = (key: "saved" | "error", msg: string) => redirect(`/admin/assistant/settings/?${key}=${encodeURIComponent(msg)}#google-h`, 303);
  const given = url.searchParams.get("state") ?? "";
  if (url.searchParams.get("error")) return back("error", "Google access wasn't allowed.");
  const ok = !!state && !!verifier && given.length === state.length && timingSafeEqual(Buffer.from(given), Buffer.from(state));
  if (!ok) return back("error", "The Google sign-in expired or didn't match. Try Connect Google again.");
  try {
    await finishAuth(`${https ? "https" : "http"}://${url.host}`, url.searchParams.get("code") ?? "", verifier!);
    return back("saved", "Google connected");
  } catch (e) {
    return back("error", e instanceof FormError ? e.message : "Google didn't connect. Try again.");
  }
};

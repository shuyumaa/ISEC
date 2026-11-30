import type { APIRoute } from "astro";
import { startAuth } from "../../../../server/ai/google";
import { FormError } from "../../../../server/forms";
import { servedOverHttps } from "../../../../server/origin";

/*
 * Start "Connect Google". A plain link (the CSP's form-action would block a
 * form that redirects to Google). Starting changes nothing: it only sets the
 * state and PKCE verifier in a short-lived HttpOnly cookie that the callback
 * checks, so a forged link can't connect anyone else's account.
 */
export const GET: APIRoute = ({ request, url, cookies, redirect, locals }) => {
  if (locals.user?.role !== "admin") return new Response("Not found", { status: 404 });
  const https = servedOverHttps(request, url);
  const origin = `${https ? "https" : "http"}://${url.host}`;
  try {
    const { url: to, state, verifier } = startAuth(origin);
    cookies.set(https ? "__Host-isec_google" : "isec_google", `${state}.${verifier}`, { httpOnly: true, secure: https, sameSite: "lax", path: "/", maxAge: 600 });
    return redirect(to, 303);
  } catch (e) {
    return redirect(`/admin/assistant/settings/?error=${encodeURIComponent(e instanceof FormError ? e.message : "Couldn't start the Google sign-in.")}#google-h`, 303);
  }
};

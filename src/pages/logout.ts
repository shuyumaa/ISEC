import type { APIRoute } from "astro";
import { destroySession, readSession } from "../server/auth";

/** Sign out of either panel (POST only, so a link or prefetch can't do it). Each lands back at its own door. */
export const POST: APIRoute = ({ cookies, redirect }) => {
  const wasAdmin = readSession(cookies)?.role === "admin";
  destroySession(cookies);
  return redirect(wasAdmin ? "/admin/" : "/login/", 303);
};

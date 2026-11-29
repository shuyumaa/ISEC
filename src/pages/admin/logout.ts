import type { APIRoute } from "astro";
import { destroySession } from "../../server/auth";

/** Old sign-out address, kept so existing forms keep working (admins only reach it). */
export const POST: APIRoute = ({ cookies, redirect }) => {
  destroySession(cookies);
  return redirect("/admin/", 303);
};

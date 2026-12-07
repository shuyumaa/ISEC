/**
 * Navigation progress: a thin bar under the header when a page load or form
 * post takes longer than a beat (fast loads never show it). Plain links and
 * forms keep working without it; it only reports that something is happening.
 */
const DELAY = 180;
let timer: ReturnType<typeof setTimeout> | undefined;

const bar = document.createElement("div");
bar.className = "nav-progress";
bar.setAttribute("aria-hidden", "true");
document.body.append(bar);

let cap: ReturnType<typeof setTimeout> | undefined;
const start = () => {
  clearTimeout(timer);
  clearTimeout(cap);
  timer = setTimeout(() => bar.classList.add("on"), DELAY);
  // A response that turns out to be a download never unloads the page.
  cap = setTimeout(stop, 10_000);
};
function stop() {
  clearTimeout(timer);
  clearTimeout(cap);
  bar.classList.remove("on");
}

document.addEventListener("click", (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
  if (!a || a.target === "_blank" || a.hasAttribute("download") || a.origin !== location.origin) return;
  // Same-page anchors and downloads don't navigate.
  if (a.pathname === location.pathname && a.search === location.search && a.hash) return;
  if (/\/api\//.test(a.pathname)) return;
  start();
});

document.addEventListener("submit", (e) => {
  const f = e.target as HTMLFormElement;
  if (e.defaultPrevented || f.target === "_blank" || f.method === "dialog") return;
  start();
});

// Back/forward cache restores the old page with the bar still on.
addEventListener("pageshow", stop);
addEventListener("pagehide", () => clearTimeout(timer));

export {};

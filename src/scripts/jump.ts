/*
 * ⌘K / Ctrl+K jump palette for the admin: type to find any page, event,
 * team, player, match, article or season, arrow keys to move, Enter to go.
 * A native modal <dialog> (focus, Esc and focus return come from the
 * browser); the list is an ARIA combobox/listbox driven from the input.
 */
type Item = { label: string; sub: string; href: string; kind: string };

const dialog = document.querySelector<HTMLDialogElement>("#jump");
const input = dialog?.querySelector<HTMLInputElement>("#jump-q");
const list = dialog?.querySelector<HTMLUListElement>("#jump-list");
let items: Item[] | undefined;
let shown: Item[] = [];
let active = 0;

async function load() {
  if (items) return;
  const r = await fetch("/api/admin/jump", { headers: { Accept: "application/json" } });
  items = r.ok ? ((await r.json()) as Item[]) : [];
}

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
function rank(q: string) {
  if (!items) return [];
  const terms = norm(q).split(/\s+/).filter(Boolean);
  if (!terms.length) return items.filter((i) => i.kind === "page").slice(0, 12);
  const out: [number, Item][] = [];
  for (const i of items) {
    const label = norm(i.label);
    const hay = `${label} ${norm(i.sub)}`;
    if (!terms.every((t) => hay.includes(t))) continue;
    // Name starts with the query > word starts with it > anywhere; pages first on ties.
    const score = (label.startsWith(terms[0]!) ? 0 : new RegExp(`\\b${terms[0]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(label) ? 1 : 2) * 10 + (i.kind === "page" ? 0 : 1);
    out.push([score, i]);
  }
  return out.sort((a, b) => a[0] - b[0] || a[1].label.localeCompare(b[1].label)).slice(0, 30).map(([, i]) => i);
}

function render() {
  if (!list || !input) return;
  shown = rank(input.value);
  active = Math.min(active, Math.max(0, shown.length - 1));
  list.replaceChildren(
    ...shown.map((it, n) => {
      const li = document.createElement("li");
      li.id = `jump-opt-${n}`;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(n === active));
      li.dataset.href = it.href;
      const a = document.createElement("span");
      a.className = "jump-label";
      a.textContent = it.label;
      const b = document.createElement("span");
      b.className = "jump-sub";
      b.textContent = it.sub;
      li.append(a, b);
      li.addEventListener("click", () => go(it.href));
      li.addEventListener("pointermove", () => {
        if (active !== n) {
          active = n;
          mark();
        }
      });
      return li;
    }),
  );
  if (!shown.length) {
    const li = document.createElement("li");
    li.className = "jump-none";
    li.textContent = items ? "No match" : "Loading…";
    list.append(li);
  }
  mark();
}

function mark() {
  if (!list || !input) return;
  list.querySelectorAll<HTMLElement>("[role=option]").forEach((el, n) => el.setAttribute("aria-selected", String(n === active)));
  const cur = list.querySelector<HTMLElement>(`#jump-opt-${active}`);
  if (cur) {
    input.setAttribute("aria-activedescendant", cur.id);
    cur.scrollIntoView({ block: "nearest" });
  } else input.removeAttribute("aria-activedescendant");
}

function go(href: string) {
  dialog?.close();
  location.href = href;
}

async function open() {
  if (!dialog || !input) return;
  if (!dialog.open) dialog.showModal();
  input.select();
  render();
  await load();
  render();
}

// ⌘K on Apple devices, Ctrl K elsewhere.
if (!/Mac|iPhone|iPad/.test(navigator.platform)) for (const k of document.querySelectorAll(".jump-open kbd")) k.textContent = "Ctrl K";

if (dialog && input && list) {
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      void (dialog.open ? dialog.close() : open());
    }
  });
  // The header button opens it declaratively (command="show-modal"); fill the list then.
  dialog.addEventListener("toggle", (e) => {
    if ((e as ToggleEvent).newState === "open") void open();
  });
  input.addEventListener("input", () => {
    active = 0;
    render();
  });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!shown.length) return;
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
      mark();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const it = shown[active];
      if (it) go(it.href);
    }
  });
}

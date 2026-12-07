import { findDocs, readDoc, transaction } from "../db";
import { actor } from "../actor";
import { FormError, text } from "../forms";

/*
 * Assistant skills: short playbooks the agent loads only when a task needs
 * them (loadSkill), so the base instructions stay small. Built-in skills
 * ship as Markdown in ./skills; the admin can add their own in AI settings.
 */
export interface Skill {
  name: string;
  description: string;
  body: string;
  builtIn: boolean;
}
interface CustomSkillDoc {
  type: "skill";
  name: string;
  description: string;
  body: string;
  updatedAt: string;
}

const files = import.meta.glob("./skills/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const BUILT_IN: Skill[] = Object.values(files).map((raw) => {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
  const meta = Object.fromEntries((m?.[1] ?? "").split("\n").map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]));
  return { name: meta.name ?? "skill", description: meta.description ?? "", body: (m?.[2] ?? raw).trim(), builtIn: true };
});

const SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;
const custom = () =>
  findDocs<CustomSkillDoc>("ai", "type", "skill").map((d) => ({ name: d.name, description: d.description, body: d.body, builtIn: false }) satisfies Skill);

export const listSkills = (): Skill[] => [...BUILT_IN, ...custom()].sort((a, b) => a.name.localeCompare(b.name));
export const findSkill = (name: string) => listSkills().find((s) => s.name === name.trim().toLowerCase());

/** One line per skill for the agent's instructions. */
export const skillIndex = () => listSkills().map((s) => `- ${s.name}: ${s.description}`).join("\n");

export function saveSkill(form: FormData) {
  const name = text(form, "skillName", { required: true, max: 40, label: "Name" }).toLowerCase().replace(/\s+/g, "-");
  if (!SLUG.test(name)) throw new FormError("Name: lowercase letters, digits and dashes.", "skillName");
  if (BUILT_IN.some((s) => s.name === name)) throw new FormError("That name belongs to a built-in skill.", "skillName");
  const description = text(form, "skillDescription", { required: true, max: 200, label: "When to use" });
  const body = text(form, "skillBody", { required: true, max: 6000, label: "Instructions" });
  const doc: CustomSkillDoc = { type: "skill", name, description, body, updatedAt: new Date().toISOString() };
  transaction((tx) => tx.put("ai", `skill-${name}`, doc), actor(), readDoc("ai", `skill-${name}`) ? "edit assistant skill" : "add assistant skill");
}

export function deleteSkill(name: string) {
  if (!readDoc("ai", `skill-${name}`)) throw new FormError("That skill no longer exists.");
  transaction((tx) => tx.remove("ai", `skill-${name}`), actor(), "delete assistant skill");
}

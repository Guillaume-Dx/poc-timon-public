/**
 * The variables a team pack may write in its texts, replaced once, when the
 * team is installed, never when an agent runs. A closed list of plain values:
 * no expression, no environment, no path, nothing that reads the machine.
 *
 * One pass of `String.replace`: a value that itself holds `{{…}}` (a project
 * named `{{team.name}}`) is written as it is, never expanded again.
 *
 * A text the document carried within its limit may grow past it once its
 * variables are replaced (a long project name, written many times): it is
 * cut to that limit, and the field joins `cut` so the preview says so,
 * rather than the daemon refusing the agent at apply.
 */
import { TEXT_MAX, type ManifestAgent, type ManifestPipeline } from './manifest.js';

export const PACK_VARIABLES = ['project.name', 'project.slug', 'team.name', 'agent.name'] as const;
export type PackVariable = (typeof PACK_VARIABLES)[number];
export type PackVariables = Partial<Record<PackVariable, string>>;

const PLACEHOLDER_RE = /\{\{\s*([^{}\s]{1,64})\s*\}\}/g;
const isVariable = (name: string): name is PackVariable => (PACK_VARIABLES as readonly string[]).includes(name);

/**
 * `text` with the known variables replaced. A placeholder that is not a
 * variable stays as written and joins `unknown`; a variable without a value
 * yet (no project chosen in a preview) stays too, silently.
 */
export function expandText(text: string, values: PackVariables, unknown: Set<string>): string {
  return text.replace(PLACEHOLDER_RE, (whole: string, name: string) => {
    if (!isVariable(name)) {
      unknown.add(whole);
      return whole;
    }
    return values[name] ?? whole;
  });
}

/** A pipeline's own placeholder, filled at each run (`pipelines.ts`): never one the install knows or reports. */
const RUN_INPUT_RE = /^\{\{\s*input\./;

/**
 * The pipelines with their variables replaced in each step's prompt, within
 * its limit; `{{agent.name}}` is the step's agent. `names`: agent key → its
 * Timon name.
 */
export function expandPipelines(
  pipelines: readonly ManifestPipeline[], values: PackVariables, names: ReadonlyMap<string, string>, unknown: Set<string>, cut: string[],
): ManifestPipeline[] {
  return pipelines.map((p) => ({
    ...p,
    steps: p.steps.map((s) => {
      const agent = names.get(s.agent);
      const found = new Set<string>();
      const prompt = expandText(s.prompt, agent === undefined ? values : { ...values, 'agent.name': agent }, found);
      for (const name of found) if (!RUN_INPUT_RE.test(name)) unknown.add(name);
      return { ...s, prompt: fitText(prompt, TEXT_MAX.prompt, `pipeline "${p.name}", step ${s.id}`, cut) };
    }),
  }));
}

/** `text` within `max` characters, never cut between the two halves of a surrogate pair; `field` joins `cut` when it was cut. */
export function fitText(text: string, max: number, field: string, cut: string[]): string {
  if (text.length <= max) return text;
  cut.push(field);
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return text.slice(0, end);
}

/** The agent with its variables replaced in every text an install writes, each within its limit. */
export function expandAgent(agent: ManifestAgent, values: PackVariables, unknown: Set<string>, cut: string[] = []): ManifestAgent {
  const x = (text: string, max: number, field: string): string => fitText(expandText(text, values, unknown), max, field, cut);
  const maybe = <T extends string | null | undefined>(text: T, max: number, field: string): T => (typeof text === 'string' ? x(text, max, field) as T : text);
  return {
    ...agent,
    soul: maybe(agent.soul, TEXT_MAX.soul, 'soul'),
    instructions: maybe(agent.instructions, TEXT_MAX.instructions, 'instructions'),
    directives: maybe(agent.directives, TEXT_MAX.directives, 'directives'),
    ...(agent.docs ? { docs: agent.docs.map((d) => ({ ...d, content: x(d.content, TEXT_MAX.doc, `document ${d.name}`) })) } : {}),
    ...(agent.skills ? { skills: agent.skills.map((s) => ({ ...s, content: x(s.content, TEXT_MAX.skill, `skill ${s.id}`) })) } : {}),
    ...(agent.routines ? { routines: agent.routines.map((r, i) => ({ ...r, instruction: x(r.instruction, TEXT_MAX.routine, `routine ${i + 1}`) })) } : {}),
    ...(agent.memories ? { memories: agent.memories.map((m, i) => ({ ...m, text: x(m.text, TEXT_MAX.memory, `memory ${i + 1}`) })) } : {}),
  };
}

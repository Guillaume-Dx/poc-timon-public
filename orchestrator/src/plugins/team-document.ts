/**
 * The team document of a team pack, as the daemon reads it at admission and
 * on the install sheet: a `timon-agent-import` v1 manifest.
 *
 * The authoritative validation is the agent import's own
 * (`plugins/agent-import/src/manifest.ts`), run when the pack is installed.
 * It cannot be shared: the agent import is written on the public SDK only and
 * may never import the daemon, and the daemon cannot import the plugin (it is
 * outside the orchestrator's rootDir). So this reader mirrors it field for
 * field: every object strict, the same types and the same limits. A document
 * admitted here and refused by the import would be offered on the install
 * sheet and could never be installed. `team-document.test.ts` holds both
 * readers to one table of limits, so the two cannot drift apart silently.
 */
import { z } from 'zod';

export const TEAM_DOCUMENT_FORMAT = 'timon-agent-import';
export const TEAM_DOCUMENT_VERSION = 1;

/** The import's agent key: the base of the agent's Timon name. */
const KEY_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** A Timon skill id, as the import's `SKILL_ID_RE`. */
const SKILL_ID_RE = /^[a-z0-9._-]{1,100}$/;
/** An identity document name, as the import's `DOC_NAME_RE`. */
const DOC_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}\.md$/;
/** Secrets, keys and tokens never travel in a package, not even as a path (the import's `SECRET_PATH_RE`). */
const SECRET_PATH_RE = /(^|\/)(\.env[^/]*|[^/]*\.env|[^/]*\.(pem|key|p12|pfx)|id_[a-z0-9_-]+(\.pub)?|auth\.json|credentials\.json)$/i;

/** A path relative to the package: no `..`, no absolute or drive path, `/` only (the import's `isSafeRelativePath`). */
function isSafeRelativePath(value: string): boolean {
  if (value === '' || value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  if (value.split('/').some((segment) => segment === '..' || segment === '.' || segment === '')) return false;
  return !SECRET_PATH_RE.test(value);
}

const str = (min: number, max: number) => z.string().min(min).max(max);
const Key = z.string().regex(KEY_RE);
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Weekday = z.union([
  z.int().min(0).max(7),
  z.enum(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']),
]);
const SecretNames = z.array(str(1, 100)).max(64);

const ScheduleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('cron'), expression: str(1, 200) }),
  z.strictObject({ kind: z.literal('interval'), minutes: z.int().min(1).max(527_040) }),
  z.strictObject({ kind: z.literal('once'), at: z.iso.datetime({ offset: true }) }),
  z.strictObject({ kind: z.literal('hourly'), minute: z.int().min(0).max(59).optional() }),
  z.strictObject({ kind: z.literal('daily'), time: HHMM }),
  z.strictObject({ kind: z.literal('weekdays'), time: HHMM }),
  z.strictObject({ kind: z.literal('weekly'), days: z.array(Weekday).min(1).max(7), time: HHMM }),
  z.strictObject({ kind: z.literal('monthly'), day: z.int().min(1).max(31), time: HHMM }),
]);

const RoutineSchema = z.strictObject({
  name: str(1, 80),
  instruction: str(1, 100_000),
  schedule: ScheduleSchema,
  timezone: z.string().max(64).nullable().optional(),
  enabledInSource: z.boolean(),
});

const SkillSchema = z.strictObject({
  id: z.string().regex(SKILL_ID_RE),
  content: str(1, 1_048_576),
  companionFiles: z.array(z.string().max(300).refine(isSafeRelativePath, 'unsafe relative path')).max(200).optional(),
  hasCode: z.boolean().optional(),
});

const TeamMcpServerSchema = z.strictObject({
  name: str(1, 100),
  transport: z.enum(['http', 'stdio']),
  url: z.string().max(2048).optional(),
  command: z.string().max(4096).optional(),
  args: z.array(z.string().max(4096)).max(100).optional(),
  secretNames: SecretNames.optional(),
});

const MemorySchema = z.strictObject({
  text: str(1, 4000),
  kind: z.enum(['preference', 'decision', 'pitfall']),
});

const DocSchema = z.strictObject({
  name: z.string().regex(DOC_NAME_RE).refine((n) => n.toLowerCase() !== 'system-prompt.md', 'the system prompt is `instructions`'),
  content: str(1, 200_000),
});

const AvatarSchema = z.strictObject({
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  dataBase64: str(1, 2_800_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});

const HintsSchema = z.strictObject({
  model: z.string().max(200).optional(),
  backend: str(1, 64).optional(),
  role: str(1, 32).optional(),
  project: str(1, 200).optional(),
  /** Any form is refused by the pack rule (`readTeamDocument`), with a message of its own: a pack carries no folder. */
  cwd: z.unknown().optional(),
  main: z.boolean().optional(),
  deliveries: z.array(z.string().max(100)).max(32).optional(),
  secretNames: SecretNames.optional(),
  hasHistory: z.boolean().optional(),
});

const TeamAgentSchema = z.strictObject({
  key: Key,
  displayName: str(1, 100),
  title: z.string().max(120).optional(),
  soul: z.string().max(200_000).nullable().optional(),
  instructions: z.string().max(200_000).nullable().optional(),
  directives: z.string().max(20_000).nullable().optional(),
  docs: z.array(DocSchema).max(32)
    .refine((docs) => new Set(docs.map((d) => d.name.toLowerCase())).size === docs.length, 'two documents share a name')
    .optional(),
  memories: z.array(MemorySchema).max(256).optional(),
  skills: z.array(SkillSchema).max(200).optional(),
  routines: z.array(RoutineSchema).max(64).optional(),
  mcpServers: z.array(TeamMcpServerSchema).max(64).optional(),
  avatar: AvatarSchema.nullable().optional(),
  hints: HintsSchema.optional(),
  sourceRef: str(1, 300),
});

const GroupSchema = z.strictObject({
  key: Key,
  name: str(1, 160),
  members: z.array(Key).max(100),
  color: z.string().max(64).nullable().optional(),
});

/** The task roles of a project, as the import's `TASK_ROLES`. */
const TASK_ROLES = ['code', 'review', 'merge', 'research', 'doc', 'chore'] as const;
const PIPELINE_STEPS_MAX = 25;

const RolesSchema = z.strictObject({
  code: Key.optional(),
  review: Key.optional(),
  merge: Key.optional(),
  research: Key.optional(),
  doc: Key.optional(),
  chore: Key.optional(),
});

const StepId = z.string().regex(/^[a-z0-9._-]{1,64}$/);
const PipelineStepSchema = z.strictObject({
  id: StepId,
  agent: Key,
  prompt: z.string().max(20_000),
  type: z.enum(TASK_ROLES).optional(),
  deps_on: z.array(StepId).max(PIPELINE_STEPS_MAX).optional(),
  priority: z.int().min(1).max(5).optional(),
});

/**
 * Every step can start once the steps it waits for are done: no cycle, which
 * the daemon refuses when it creates the pipeline (`pipelines.ts`).
 */
function runsInOrder(steps: ReadonlyArray<{ id: string; deps_on?: string[] | undefined }>): boolean {
  const done = new Set<string>();
  for (let moved = true; moved;) {
    moved = false;
    for (const s of steps) {
      if (!done.has(s.id) && (s.deps_on ?? []).every((d) => done.has(d))) {
        done.add(s.id);
        moved = true;
      }
    }
  }
  return done.size === new Set(steps.map((s) => s.id)).size;
}

const PipelineSchema = z.strictObject({
  name: str(1, 200).regex(/\S/),
  description: z.string().max(2000).nullable().optional(),
  steps: z.array(PipelineStepSchema).min(1).max(PIPELINE_STEPS_MAX)
    .refine((steps) => new Set(steps.map((s) => s.id)).size === steps.length, 'two steps share an id')
    .refine((steps) => steps.every((s) => (s.deps_on ?? []).every((d) => d !== s.id && steps.some((o) => o.id === d))), 'a step depends on a step the pipeline does not have')
    .refine(runsInOrder, 'its steps wait for each other in a cycle'),
});

const TeamDocumentSchema = z.strictObject({
  format: z.literal(TEAM_DOCUMENT_FORMAT),
  version: z.literal(TEAM_DOCUMENT_VERSION),
  source: z.strictObject({
    app: str(1, 64),
    exportedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  }),
  agents: z.array(TeamAgentSchema).min(1).max(100)
    .refine((agents) => new Set(agents.map((a) => a.key)).size === agents.length, 'two agents share a key')
    .refine((agents) => new Set(agents.map((a) => a.sourceRef)).size === agents.length, 'two agents share a sourceRef'),
  groups: z.array(GroupSchema).max(100).optional(),
  warnings: z.array(z.string().max(500)).max(200).optional(),
  roles: RolesSchema.optional(),
  pipelines: z.array(PipelineSchema).max(20).optional(),
})
  .refine((m) => Object.values(m.roles ?? {}).every((key) => m.agents.some((a) => a.key === key)), 'roles: a role names an agent key the document does not have')
  .refine((m) => (m.pipelines ?? []).every((p) => p.steps.every((s) => m.agents.some((a) => a.key === s.agent))), 'pipelines: a step names an agent key the document does not have');

export type TeamDocument = z.infer<typeof TeamDocumentSchema>;

/**
 * Parses the JSON text of a team document. Throws an `Error` whose message
 * names the first problem by its path, never a value.
 */
export function parseTeamDocument(text: string): TeamDocument {
  let value: unknown;
  try {
    value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new Error('the document is not valid JSON.');
  }
  const parsed = TeamDocumentSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue?.path.length ? issue.path.join('.') : 'document';
  const what = issue?.code === 'unrecognized_keys' ? 'unknown field' : issue?.message ?? 'invalid';
  throw new Error(`Not a valid ${TEAM_DOCUMENT_FORMAT} v${TEAM_DOCUMENT_VERSION} manifest: ${where}: ${what}.`);
}

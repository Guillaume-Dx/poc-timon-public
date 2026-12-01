/**
 * The Kanban pipelines editor (`/kanban/pipelines`) and its slot
 * `kanban.pipeline.editor`: the three built-ins are drawn exactly as the
 * daemon's definitions say — read from `orchestrator/src/pipeline-modes.ts`
 * itself, so a change there shows here —, the slot is declared at boot with
 * the product's editor as its fallback, a plugin takes the whole surface and
 * reads `usePipelineEditor()`, and its removal gives the product's editor back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ComponentType } from 'react';
import { waitUntil } from '../../lib/test-wait';
import type { PipelineEditorValue } from './pipeline-editor-context';
import type { KanbanPipelineView, PipelineStepKind } from './pipeline-types';

const ACME = { id: 'acme-pipeline-editor', state: 'active', client: { url: '/x', rev: '1', slots: ['kanban.pipeline.editor'] } };

/**
 * The daemon's own modules, loaded by path so the app's typecheck does not
 * follow them into the orchestrator's package. `pipeline-modes.ts` only
 * imports types; `pipeline-definition.ts` loads zod from the orchestrator.
 */
async function daemon(): Promise<{
  builtins: KanbanPipelineView[];
  behaviours: Record<string, readonly string[]>;
}> {
  const src = resolve(process.cwd(), '..', 'orchestrator', 'src');
  const modes = await import(pathToFileURL(resolve(src, 'pipeline-modes.ts')).href) as {
    BUILTIN_PIPELINES: ReadonlyArray<Omit<KanbanPipelineView, 'owner_user_id' | 'created_at' | 'updated_at'>>;
  };
  const definition = await import(pathToFileURL(resolve(src, 'pipeline-definition.ts')).href) as {
    STEP_KIND_BEHAVIOURS: Record<string, readonly string[]>;
  };
  // As `GET /api/kanban/pipelines` answers a built-in (`view()` of the routes).
  const builtins = modes.BUILTIN_PIPELINES.map((def) => ({
    ...structuredClone(def), steps: structuredClone(def.steps), owner_user_id: null, created_at: null, updated_at: null,
  }));
  return { builtins, behaviours: definition.STEP_KIND_BEHAVIOURS };
}

const step = (id: string, kind: PipelineStepKind, extra: Partial<KanbanPipelineView['steps'][number]> = {}) => ({
  id, kind, role: kind, instructions: '', output: {}, proof: [], on: {}, maxIterations: 3, terminal: false,
  scope: 'part' as const, createdBy: 'daemon' as const, ...extra,
});

function userPipeline(): KanbanPipelineView {
  return {
    id: 'review-twice', name: 'Review twice', version: 2, builtin: false, owner_user_id: 'u1', created_at: 1, updated_at: 2,
    steps: [
      step('code', 'code', { on: { pass: 'review' }, instructions: 'Say which checks you ran.' }),
      step('review', 'review', {
        output: { verdict: { type: 'enum', values: ['pass', 'changes_requested'], required: true } },
        proof: [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }],
        on: { pass: 'merge', fail: 'code' }, maxIterations: 5, backend: 'claude', model: 'opus',
      }),
      step('merge', 'merge', { terminal: true }),
    ],
  };
}

/**
 * A review with no `fail`: its `changes_requested` verdict ends the chain
 * (the daemon skips, nothing is blocked).
 */
function noRepairPipeline(): KanbanPipelineView {
  return {
    id: 'review-once', name: 'Review once, no repair', version: 1, builtin: false, owner_user_id: 'u1', created_at: 1, updated_at: 2,
    steps: [
      step('code', 'code', { on: { pass: 'review' } }),
      step('review', 'review', {
        output: { verdict: { type: 'enum', values: ['pass', 'changes_requested'], required: true } },
        proof: [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }],
        on: { pass: 'merge' },
      }),
      step('merge', 'merge', { terminal: true }),
    ],
  };
}

/**
 * A failed review declared to skip the merge and go on to the doc, and so a
 * review that times out: a forward `fail` (no loop, no round limit, whatever
 * `maxIterations` says) and a `timeout` to the same step. Valid for the
 * schema (`pipeline-definition.ts` only refuses a backward pass or timeout),
 * but the daemon runs neither: a readable `changes_requested` only ever
 * creates a code step (`verification-loop.ts`), and nothing reads a timeout.
 */
function forwardFailPipeline(): KanbanPipelineView {
  return {
    id: 'skip-merge', name: 'Skip the merge on failure', version: 1, builtin: false, owner_user_id: 'u1', created_at: 1, updated_at: 2,
    steps: [
      step('code', 'code', { on: { pass: 'review' } }),
      step('review', 'review', {
        output: { verdict: { type: 'enum', values: ['pass', 'changes_requested'], required: true } },
        proof: [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }],
        on: { pass: 'merge', fail: 'doc', timeout: 'doc' }, maxIterations: 4,
      }),
      step('merge', 'merge', { on: { pass: 'doc' } }),
      step('doc', 'doc', { terminal: true }),
    ],
  };
}

type Sent = { url: string; method: string; body: unknown };

/** `can`: whether `/api/auth/me` grants `kanban-pipelines:manage` (no answer at all
 *  when absent: the editor stays read-only). `respond`: an answer of the test's
 *  own, tried before the defaults. */
async function mount(plugins: unknown[] = [], options: {
  renameBuiltins?: boolean;
  can?: boolean;
  respond?: (sent: Sent) => Response | undefined | Promise<Response | undefined>;
} = {}) {
  const { builtins, behaviours } = await daemon();
  // The names the daemon sends are its English labels: the editor must show
  // its own translated label for a built-in, whatever the daemon sent.
  const served = options.renameBuiltins ? builtins.map((p) => ({ ...p, name: `daemon label ${p.id}` })) : builtins;
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/kanban/pipelines?project=acme', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of ['window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLButtonElement', 'Element', 'Node', 'SVGElement',
    'MutationObserver', 'CustomEvent', 'Event', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'FocusEvent', 'DocumentFragment',
    'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLAnchorElement', 'InputEvent'] as const) {
    install(key, (dom.window as unknown as Record<string, unknown>)[key]);
  }
  install('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  install('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
  install('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const requests: string[] = [];
  const sent: Sent[] = [];
  install('fetch', async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    requests.push(url);
    const call: Sent = { url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined };
    sent.push(call);
    const own = await options.respond?.(call);
    if (own) return own;
    if (url === '/api/ui/auth/me' && options.can !== undefined) {
      return Response.json({ user: null, needsSetup: false, can: { 'kanban-pipelines:manage': options.can } });
    }
    if (url === '/api/ui/plugins') return Response.json({ plugins });
    // The daemon's order: the built-ins, then the account's own.
    if (url === '/api/ui/kanban/pipelines') return Response.json({ pipelines: [...served, forwardFailPipeline(), userPipeline(), noRepairPipeline()] });
    if (url === '/api/ui/projects/acme/roles') {
      // As the daemon answers it: `doc` names the librarian the doc-task creator picks.
      return Response.json({ roles: {}, resolved: {
        code: { agent: 'acme.coder', source: 'role' }, review: { agent: 'acme.reviewer', source: 'role' },
        doc: { agent: 'acme.books', source: 'role', exists: true },
      } });
    }
    return Response.json({}, { status: 404 });
  });

  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { setLocale, getLocale } = await import('@/lib/i18n');
  const previousLocale = getLocale();
  setLocale('en');
  const slots = await import('@/lib/plugin-host/slots');
  slots.resetSlotsForTests();
  const loader = await import('@/lib/plugin-host/loader');
  loader.resetClientPluginsForTests();
  const { PipelineEditorHost } = await import('./pipeline-editor-host');
  const context = await import('./pipeline-editor-context');
  const { ProductPipelineEditor } = await import('./product-pipeline-editor');
  const { UI_KIT } = await import('@/lib/plugin-host/ui-kit');
  // The account is cached for the page: each mount reads its own.
  await (await import('@/hooks/use-me')).refreshMe();
  // Drafts outlive the page for the document; each mount is a new document.
  (await import('./pipeline-draft-store')).resetKeptDraftsForTests();

  let root = createRoot(document.getElementById('root')!);
  const render = async () => {
    await React.act(async () => { root.render(React.createElement(PipelineEditorHost)); });
  };
  /** The page unmounted, as a route change does, then mounted again. */
  const leaveAndReturn = async (between: () => void | Promise<void> = () => {}) => {
    await React.act(async () => { root.unmount(); });
    await between();
    root = createRoot(document.getElementById('root')!);
    await render();
  };
  const until = (condition: () => boolean, what: string) => waitUntil(React.act, condition, what);
  const click = async (el: Element | null) => {
    assert.ok(el, 'the element to click');
    await React.act(async () => { (el as HTMLElement).click(); });
  };
  const occupants = () => slots.slotEntries('kanban.pipeline.editor').map((e) => e.pluginId);
  /** The product's editor, registered as the bundled half of `@timon/kanban` does. */
  const registerProduct = () => slots.register({ slot: 'kanban.pipeline.editor', fallback: true, pluginId: '@timon/kanban' }, ProductPipelineEditor);

  const unmount = async () => {
    await React.act(async () => { root.unmount(); });
    loader.setLoadClientModuleForTests(null);
    loader.resetClientPluginsForTests();
    slots.resetSlotsForTests();
    await new Promise((r) => setTimeout(r, 0));
    setLocale(previousLocale);
    dom.window.close();
    for (const [k, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, k, descriptor);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  };
  return {
    React, slots, loader, context, UI_KIT, render, leaveAndReturn, until, click, occupants, registerProduct, unmount, requests, sent, builtins,
    behaviours,
  };
}

const stackCards = () => Array.from(document.querySelectorAll('[data-part-stack] [data-step-card]')).map((el) => el.getAttribute('data-step-card'));
const allCards = () => Array.from(document.querySelectorAll('[data-step-card]')).map((el) => el.getAttribute('data-step-card'));
const card = (id: string) => document.querySelector<HTMLElement>(`[data-step-card="${id}"]`);

test('the model draws the three built-ins exactly as the daemon defines them', async () => {
  const { builtins, behaviours } = await daemon();
  const model = await import('./pipeline-editor-model');
  const types = await import('./pipeline-types');
  const byId = Object.fromEntries(builtins.map((p) => [p.id, p]));
  assert.deepEqual(builtins.map((p) => p.id), [...types.BUILTIN_PIPELINE_IDS]);

  const full = byId.full!;
  assert.deepEqual(model.canvasLayout(full).stack.map((s) => s.id), ['code', 'review', 'merge', 'doc']);
  assert.deepEqual(model.canvasLayout(full).job, []);
  assert.deepEqual(model.canvasArrows(full), [
    { from: 'code', to: 'review', kind: 'pass', adjacent: true },
    { from: 'review', to: 'merge', kind: 'pass', adjacent: true },
    { from: 'review', to: 'code', kind: 'loop', adjacent: false, max: 3 },
    { from: 'merge', to: 'doc', kind: 'pass', adjacent: true },
  ]);

  const self = byId['code-self']!;
  assert.deepEqual(model.canvasLayout(self).stack.map((s) => s.id), ['code']);
  assert.deepEqual(model.canvasArrows(self), []);

  const group = byId['code-group']!;
  assert.deepEqual(model.canvasLayout(group).stack.map((s) => s.id), ['code']);
  assert.deepEqual(model.canvasLayout(group).job.map((s) => s.id), ['group-merge'], 'the grouped merge sits outside the stack');
  assert.deepEqual(model.stepBehaviours(group.steps[1]!), ['waits_for_every_part', 'git_only']);

  // The behaviour lines are the daemon's, word for word.
  assert.deepEqual(types.STEP_KIND_BEHAVIOURS, behaviours);

  // A forward fail stays a fail, distinct from a timeout to the same step,
  // and carries no bound: only a backward fail is a loop.
  const skip = forwardFailPipeline();
  assert.deepEqual(model.canvasArrows(skip), [
    { from: 'code', to: 'review', kind: 'pass', adjacent: true },
    { from: 'review', to: 'merge', kind: 'pass', adjacent: true },
    { from: 'review', to: 'doc', kind: 'fail', adjacent: false, declared: true },
    { from: 'review', to: 'doc', kind: 'timeout', adjacent: false, declared: true },
    { from: 'merge', to: 'doc', kind: 'pass', adjacent: true },
  ]);
  assert.equal(model.failGoesBack(skip, skip.steps[1]!), false);
  assert.equal(model.failGoesBack(full, full.steps[1]!), true);

  // What the daemon does when a review's proof is not met: the repair loop
  // when it fails back to code, a stop when it declares no fail or a fail the
  // daemon does not run; any other kind is blocked by its own guard.
  assert.equal(model.proofOtherwise(full, full.steps[1]!), 'loop');
  assert.equal(model.transitionRuns(full, full.steps[1]!, 'fail'), true);
  assert.equal(model.proofOtherwise(skip, skip.steps[1]!), 'declared');
  assert.equal(model.transitionRuns(skip, skip.steps[1]!, 'fail'), false);
  assert.equal(model.transitionRuns(skip, skip.steps[1]!, 'timeout'), false);
  const once = noRepairPipeline();
  assert.equal(model.proofOtherwise(once, once.steps[1]!), 'end');
  assert.equal(model.proofOtherwise(full, full.steps[2]!), 'block');
});

test('the page lists the built-ins then the account\'s own, and draws each built-in from its definition', async () => {
  const m = await mount();
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'the full pipeline on the canvas');
    assert.deepEqual(
      Array.from(document.querySelectorAll('[data-pipeline-item]')).map((el) => el.getAttribute('data-pipeline-item')),
      ['full', 'code-self', 'code-group', 'review-once', 'review-twice', 'skip-merge'],
    );

    // full: one stack of four cards, three green connectors, the loop back to code with its bound.
    assert.deepEqual(stackCards(), ['code', 'review', 'merge', 'doc']);
    assert.equal(document.querySelectorAll('svg[data-arrow="pass"]').length, 3);
    const loop = document.querySelector('g[data-arrow="loop"][data-arrow-from="review"][data-arrow-to="code"]');
    assert.ok(loop, 'the loop from the review back to the code');
    assert.equal(loop.textContent, 'max 3');
    const stackText = document.querySelector('[data-part-stack]')!.textContent ?? '';
    assert.ok(stackText.includes('Per part') && stackText.includes('× N parts, in parallel'));

    // The review card: who runs it (the project's agent), its badge, a built-in line, its "Leaves when" band.
    const review = card('review')!;
    assert.ok(review.textContent?.includes('role review → acme.reviewer'));
    assert.ok(review.textContent?.includes('no instructions'));
    assert.equal(review.querySelector('[data-behaviour-line]')?.textContent, 'Only when the branch has changes; otherwise the chain ends');
    assert.equal(review.querySelector('[data-leaves-when]')?.textContent, 'Leaves whenverdict is pass');
    assert.ok(card('merge')!.querySelector('[data-leaves-when]')?.textContent?.includes('the merged sha (merged_sha) is a real commit'));
    // The doc step names the librarian the daemon resolves for the project.
    assert.ok(card('doc')!.textContent?.includes('role doc → acme.books'));
    assert.equal(card('merge')!.textContent?.includes('acme.'), false, 'a role the project does not resolve stays a role');

    // code-self: one card, no arrow.
    await m.click(document.querySelector('[data-pipeline-item="code-self"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="code-self"]'), 'code-self');
    assert.deepEqual(allCards(), ['code']);
    assert.equal(document.querySelectorAll('[data-arrow]').length, 0);

    // code-group: the code step in the stack, the grouped merge outside it.
    await m.click(document.querySelector('[data-pipeline-item="code-group"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="code-group"]'), 'code-group');
    assert.deepEqual(stackCards(), ['code']);
    assert.deepEqual(allCards(), ['code', 'group-merge']);
    assert.ok(!document.querySelector('[data-part-stack] [data-step-card="group-merge"]'));
    assert.ok(card('group-merge')!.textContent?.includes('once per job'));
    assert.equal(document.querySelectorAll('g[data-arrow="loop"]').length, 0);
  } finally {
    await m.unmount();
  }
});

test('clicking a step shows it in the read-only inspector, a user pipeline included', async () => {
  const m = await mount();
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-inspector="code"]'), 'the first step in the inspector');
    await m.click(card('review'));
    await m.until(() => !!document.querySelector('[data-pipeline-inspector="review"]'), 'the review in the inspector');
    const inspector = document.querySelector<HTMLElement>('[data-pipeline-inspector="review"]')!;
    const text = inspector.textContent ?? '';
    assert.ok(text.includes('Built-in behaviour') && text.includes('An unreadable verdict blocks the review'));
    assert.ok(text.includes('from the agent'), 'a built-in takes its models from the agent');
    assert.deepEqual(Array.from(inspector.querySelectorAll('[data-output-field]')).map((el) => el.getAttribute('data-output-field')),
      ['verdict', 'findings', 'suggested_fixes']);
    assert.ok(text.includes('Choice: pass · changes_requested'));
    assert.ok(text.includes("Otherwise: back to Code, at most 3 rounds, then the chain's first code task is blocked"));
    assert.equal(inspector.querySelector('[data-unreadable]')?.textContent, 'No readable verdict: the review is blocked');
    assert.equal(inspector.querySelector('[data-then="loop"]')?.hasAttribute('data-declared'), false, 'the repair loop runs');
    assert.ok(text.includes('max 3 rounds'));
    assert.equal(inspector.querySelector('[data-then="loop"]')?.textContent, 'back');
    assert.equal(inspector.querySelector('[data-proof]')?.getAttribute('data-otherwise'), 'loop');
    assert.ok(!inspector.querySelector('textarea, input'), 'nothing to edit');
    assert.equal(card('review')!.getAttribute('aria-pressed'), 'true');

    await m.click(document.querySelector('[data-pipeline-item="review-twice"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="review-twice"]'), 'the user pipeline');
    assert.ok(card('code')!.textContent?.includes('own instructions'));
    assert.equal(document.querySelector('g[data-arrow="loop"]')?.textContent, 'max 5');
    await m.click(card('review'));
    const own = document.querySelector('[data-pipeline-inspector="review"]')?.textContent ?? '';
    assert.ok(own.includes('claude · opus'), 'the step\'s own models');

    // The doc step's inspector names the project's librarian too.
    await m.click(document.querySelector('[data-pipeline-item="full"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'full again');
    await m.click(card('doc'));
    await m.until(() => !!document.querySelector('[data-pipeline-inspector="doc"]'), 'the doc in the inspector');
    assert.ok(document.querySelector('[data-pipeline-inspector="doc"]')!.textContent?.includes('acme.books'));
  } finally {
    await m.unmount();
  }
});

test('a forward fail and a timeout to the same step are two declared outcomes, neither of them a loop nor a promise', async () => {
  const m = await mount();
  const errors: unknown[][] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'the editor');
    await m.click(document.querySelector('[data-pipeline-item="skip-merge"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="skip-merge"]'), 'the forward-fail pipeline');

    // Canvas: two arcs from the review to the doc, each with its own word, no
    // loop, no bound, both drawn as declared but not run by the daemon.
    const fail = document.querySelector('g[data-arrow="fail"][data-arrow-from="review"][data-arrow-to="doc"]');
    const timeout = document.querySelector('g[data-arrow="timeout"][data-arrow-from="review"][data-arrow-to="doc"]');
    assert.equal(fail?.textContent, 'fail · not run');
    assert.equal(timeout?.textContent, 'timeout · not run');
    assert.equal(fail?.getAttribute('data-declared'), 'true');
    assert.equal(timeout?.getAttribute('data-declared'), 'true');
    assert.equal(document.querySelectorAll('g[data-arrow="loop"]').length, 0);
    assert.equal(document.querySelector('[data-pipeline-canvas]')!.textContent?.includes('max'), false);
    assert.deepEqual(Array.from(document.querySelectorAll('[data-legend-kind]')).map((el) => el.getAttribute('data-legend-kind')),
      ['pass', 'fail', 'timeout', 'declared']);

    // Inspector: "fail → Doc" and "timeout → Doc" as declared only, no round
    // limit, and the proof promises no hop: the chain stops after the review.
    await m.click(card('review'));
    await m.until(() => !!document.querySelector('[data-pipeline-inspector="review"]'), 'the review in the inspector');
    const inspector = document.querySelector<HTMLElement>('[data-pipeline-inspector="review"]')!;
    assert.equal(inspector.querySelector('[data-then="fail"]')?.textContent, 'fail');
    assert.ok(!inspector.querySelector('[data-then="loop"]'));
    assert.equal(inspector.querySelector('[data-then="timeout"]')?.textContent, 'timeout');
    const text = inspector.textContent ?? '';
    assert.equal(text.includes('rounds'), false, 'a forward fail has no round limit');
    assert.equal(inspector.querySelector('[data-then="fail"]')?.getAttribute('data-declared'), 'true');
    assert.equal(inspector.querySelector('[data-then="timeout"]')?.getAttribute('data-declared'), 'true');
    assert.ok(text.includes('declared, not run yet'));
    assert.equal(inspector.querySelector('[data-proof]')?.getAttribute('data-otherwise'), 'declared');
    assert.ok(text.includes('Otherwise: no repair round, the verification ends after this review (a doc step can still follow when the pipeline has one). The step declares a way on to Doc, which the daemon does not run yet'));
    assert.equal(text.includes('Otherwise: on to Doc'), false, 'no promise of a hop the daemon does not make');
    assert.equal(inspector.querySelector('[data-unreadable]')?.textContent, 'No readable verdict: the review is blocked');
    assert.equal(errors.some((args) => String(args[0]).includes('same key')), false, 'each arrow has its own key');
  } finally {
    console.error = consoleError;
    await m.unmount();
  }
});

test('a review with no fail ends the chain on changes requested, and blocks only on an unreadable verdict', async () => {
  const m = await mount();
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'the editor');
    await m.click(document.querySelector('[data-pipeline-item="review-once"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="review-once"]'), 'the no-repair pipeline');
    assert.equal(document.querySelectorAll('g[data-arrow]').length, 0, 'no fail arc, no loop');
    await m.click(card('review'));
    await m.until(() => !!document.querySelector('[data-pipeline-inspector="review"]'), 'the review in the inspector');
    const inspector = document.querySelector<HTMLElement>('[data-pipeline-inspector="review"]')!;
    const proof = inspector.querySelector('[data-proof]')!;
    assert.equal(proof.getAttribute('data-otherwise'), 'end');
    const text = proof.textContent ?? '';
    assert.ok(text.includes('Otherwise: no repair round, the verification ends after this review (a doc step can still follow when the pipeline has one)'));
    assert.equal(text.includes('Otherwise: the task is blocked'), false, 'a readable changes_requested blocks nothing');
    assert.equal(proof.querySelector('[data-unreadable]')?.textContent, 'No readable verdict: the review is blocked');
    assert.ok(!inspector.querySelector('[data-then="fail"], [data-then="loop"]'));

    // A merge without a real sha is blocked by the merge's own guard.
    await m.click(document.querySelector('[data-pipeline-item="full"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'full again');
    await m.click(card('merge'));
    await m.until(() => !!document.querySelector('[data-pipeline-inspector="merge"]'), 'the merge in the inspector');
    const merge = document.querySelector('[data-pipeline-inspector="merge"] [data-proof]')!;
    assert.equal(merge.getAttribute('data-otherwise'), 'block');
    assert.ok(merge.textContent?.includes('Otherwise: the task is blocked'));
    assert.ok(!merge.querySelector('[data-unreadable]'));
  } finally {
    await m.unmount();
  }
});

test('a built-in shows its translated name, an account\'s pipeline the name its author gave it', async () => {
  const m = await mount([], { renameBuiltins: true });
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'the editor');
    const listName = (id: string) => document.querySelector(`[data-pipeline-item="${id}"] span`)?.textContent;
    assert.equal(listName('full'), 'Code, review, merge, doc');
    assert.equal(listName('code-self'), 'Code and self-merge');
    assert.equal(listName('code-group'), 'Code in parts, one grouped merge');
    assert.equal(listName('review-twice'), 'Review twice');
    assert.equal(document.querySelector('[data-pipeline-editor] h2')?.textContent, 'Code, review, merge, doc');
    assert.equal(document.body.textContent?.includes('daemon label'), false, 'the daemon\'s English label is never shown');

    await m.click(document.querySelector('[data-pipeline-item="review-twice"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="review-twice"]'), 'the user pipeline');
    assert.equal(document.querySelector('[data-pipeline-editor] h2')?.textContent, 'Review twice');
  } finally {
    await m.unmount();
  }
});

test('narrower than lg, the list, canvas and inspector stack and the editor scrolls', async () => {
  const m = await mount();
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-inspector]'), 'the editor');
    const classes = (el: Element | null) => new Set((el?.getAttribute('class') ?? '').split(/\s+/));
    const editor = classes(document.querySelector('[data-pipeline-editor]'));
    for (const c of ['flex-col', 'overflow-y-auto', 'lg:flex-row', 'lg:overflow-hidden']) assert.ok(editor.has(c), c);
    // No fixed width below lg: each area takes the width of the screen.
    const list = classes(document.querySelector('nav[aria-label]'));
    assert.ok(list.has('w-full') && list.has('lg:w-64') && !list.has('w-64'));
    const inspector = classes(document.querySelector('[data-pipeline-inspector]'));
    assert.ok(inspector.has('w-full') && inspector.has('lg:w-80') && !inspector.has('w-80'));
    const canvas = classes(document.querySelector('[data-pipeline-canvas]')!.parentElement);
    assert.ok(canvas.has('flex-none') && canvas.has('overflow-x-auto') && canvas.has('lg:flex-1'), 'the canvas keeps its height and scrolls sideways');
  } finally {
    await m.unmount();
  }
});

test('the slot is declared at boot, and an empty slot still paints the product\'s editor', async () => {
  const m = await mount();
  try {
    assert.equal(m.slots.slotKind('kanban.pipeline.editor'), 'single');
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-canvas]'), 'the product editor');
    // The host listens to the slot: registering re-renders it, so inside act.
    let dispose = () => {};
    await m.React.act(async () => { dispose = m.registerProduct(); });
    assert.equal(m.slots.slotEntries('kanban.pipeline.editor')[0]?.fallback, true);
    await m.until(() => !!document.querySelector('[data-pipeline-canvas]'), 'the product editor through the slot');
    await m.React.act(async () => { dispose(); });
  } finally {
    await m.unmount();
  }
});

test('the kanban module registers the page and the product editor as the fallback of kanban.pipeline.editor', () => {
  const source = readFileSync(resolve(process.cwd(), 'src', 'plugins-client', 'kanban.tsx'), 'utf8');
  assert.match(source, /ctx\.register\(\{ slot: PIPELINE_EDITOR_SLOT, fallback: true \}, ProductPipelineEditor\)/);
  assert.match(source, /registerPage\(ctx, \{ route: '\/kanban\/pipelines', Component: KanbanPipelinesPage \}\)/);
});

function acmeEditor(m: Awaited<ReturnType<typeof mount>>, seen: Array<PipelineEditorValue | null>): ComponentType {
  const { React, context } = m;
  return function AcmeEditor() {
    const editor = context.usePipelineEditor();
    seen.push(editor);
    if (!editor) return null;
    return React.createElement('ul', { 'data-acme-editor': editor.selected?.id ?? '' },
      ...editor.pipelines.map((p) => React.createElement('li', { key: p.id },
        React.createElement('button', { type: 'button', 'data-acme-pick': p.id, onClick: () => editor.select(p.id) }, p.name))));
  };
}

test('a plugin takes the editor, reads its state, calls the host, and its removal gives the product\'s editor back', async () => {
  const m = await mount([ACME]);
  const seen: Array<PipelineEditorValue | null> = [];
  try {
    const dispose = m.registerProduct();
    m.loader.setLoadClientModuleForTests(async () => ({
      apply(ctx) { ctx.slots.register({ slot: 'kanban.pipeline.editor' }, acmeEditor(m, seen)); },
    }));
    await m.loader.syncClientPlugins();
    assert.equal(m.occupants()[0], 'acme-pipeline-editor', 'the replacement wins over the fallback');
    await m.render();
    await m.until(() => document.querySelectorAll('[data-acme-pick]').length === 6, 'the replacement with the pipelines');
    assert.ok(!document.querySelector('[data-pipeline-canvas]'), 'the product editor is not painted under it');
    const last = seen.filter((v): v is PipelineEditorValue => !!v).at(-1)!;
    assert.equal(last.readOnly, true);
    assert.equal(last.project, 'acme');
    assert.equal(last.selected?.id, 'full');
    await m.click(document.querySelector('[data-acme-pick="code-group"]'));
    await m.until(() => document.querySelector('[data-acme-editor]')?.getAttribute('data-acme-editor') === 'code-group', 'the host\'s selection');

    m.loader.setLoadClientModuleForTests(null);
    await m.React.act(async () => { m.loader.resetClientPluginsForTests(); });
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="code-group"]'), 'the product editor back, on the same pipeline');
    await m.React.act(async () => { dispose(); });
  } finally {
    await m.unmount();
  }
});

test('usePipelineEditor is the kit\'s hook', async () => {
  const m = await mount();
  try {
    assert.equal(m.UI_KIT.usePipelineEditor, m.context.usePipelineEditor);
  } finally {
    await m.unmount();
  }
});

// ─── Part B: editing ─────────────────────────────────────────────────────

/** Types into a field as a person does: React reads the native value setter. */
async function type(m: Awaited<ReturnType<typeof mount>>, el: Element | null, value: string, commit = false): Promise<void> {
  assert.ok(el, 'the field to type in');
  const field = el as HTMLInputElement;
  await m.React.act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new window.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    if (commit) field.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
  });
}

const json = (status: number, body: unknown) => Response.json(body, { status });
const patches = (m: Awaited<ReturnType<typeof mount>>) => m.sent.filter((s) => s.method === 'PATCH');
const editable = () => document.querySelectorAll('[data-pipeline-inspector] textarea, [data-pipeline-inspector] input, [data-pipeline-inspector] select').length;

async function openUserPipeline(m: Awaited<ReturnType<typeof mount>>): Promise<void> {
  await m.render();
  await m.until(() => !!document.querySelector('[data-pipeline-item="review-twice"]'), 'the list');
  await m.click(document.querySelector('[data-pipeline-item="review-twice"]'));
  await m.until(() => !!document.querySelector('[data-pipeline-canvas="review-twice"]'), 'the user pipeline');
}

test('without kanban-pipelines:manage the editor stays read-only and says why', async () => {
  const m = await mount([], { can: false });
  try {
    await openUserPipeline(m);
    assert.equal(editable(), 0, 'nothing to edit in the inspector');
    assert.ok(!document.querySelector('[data-pipeline-name]'));
    for (const action of ['save', 'delete', 'duplicate', 'create']) {
      assert.ok(!document.querySelector(`[data-pipeline-${action}]`), `no ${action}`);
    }
    assert.ok(!document.querySelector('[data-insert-after]'), 'no "+" on the arrows');
    assert.ok(document.querySelector('[role="note"]')?.textContent?.includes('needs the right to manage Kanban pipelines'));
  } finally {
    await m.unmount();
  }
});

test('a built-in opens read-only with "Duplicate to edit", which copies it and selects the copy', async () => {
  let copied = false;
  const copy = (): KanbanPipelineView => ({ ...userPipeline(), id: 'full-copy', name: 'Copy of full', version: 1 });
  const m = await mount([], {
    can: true,
    respond: ({ url, method }) => {
      if (url === '/api/ui/kanban/pipelines/full/duplicate' && method === 'POST') { copied = true; return json(201, { pipeline: copy() }); }
      if (url === '/api/ui/kanban/pipelines' && copied) return Response.json({ pipelines: [...m.builtins, userPipeline(), copy()] });
      return undefined;
    },
  });
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'full');
    assert.equal(editable(), 0, 'a built-in is read-only');
    assert.ok(!document.querySelector('[data-pipeline-save]'));
    const duplicate = document.querySelector('[data-pipeline-duplicate]');
    assert.equal(duplicate?.textContent, 'Duplicate to edit');
    await m.click(duplicate);
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full-copy"]'), 'the copy selected');
    assert.equal((document.querySelector('[data-pipeline-name]') as HTMLInputElement | null)?.value, 'Copy of full', 'the copy is editable');
    assert.ok(editable() > 0);
  } finally {
    await m.unmount();
  }
});

test('editing a pipeline: instructions, a step inserted with the "+", kept across selections, saved with its version', async () => {
  const m = await mount([], {
    can: true,
    respond: ({ url, method, body }) => {
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH') {
        const sent = body as { name: string; steps: KanbanPipelineView['steps'] };
        return Response.json({ pipeline: { ...userPipeline(), ...sent, version: 3 } });
      }
      return undefined;
    },
  });
  try {
    await openUserPipeline(m);
    assert.equal((document.querySelector('[data-pipeline-save]') as HTMLButtonElement).disabled, true, 'nothing to save yet');
    await type(m, document.querySelector('[data-edit-instructions]'), 'Run the unit tests first.');
    assert.ok(document.querySelector('[data-pipeline-item="review-twice"] [data-unsaved-dot]'), 'the list marks the draft');

    // The "+" after the last step offers what the line still lacks: the doc.
    await m.click(document.querySelector('[data-insert-after="merge"]'));
    await m.until(() => !!document.querySelector('[data-insert-kind]'), 'the kinds');
    assert.deepEqual(Array.from(document.querySelectorAll('[data-insert-kind]')).map((b) => b.getAttribute('data-insert-kind')), ['doc']);
    await m.click(document.querySelector('[data-insert-kind="doc"]'));
    await m.until(() => !!card('doc'), 'the doc card');
    assert.ok(document.querySelector('[data-pipeline-inspector="doc"]'), 'the new step is selected');
    assert.ok(!document.querySelector('[data-insert-after="code"]'), 'a full line has no "+" left');

    // Another pipeline, then back: the draft is still there.
    await m.click(document.querySelector('[data-pipeline-item="full"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'full');
    await m.click(document.querySelector('[data-pipeline-item="review-twice"]'));
    await m.until(() => !!card('doc'), 'the draft kept');

    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => patches(m).length === 1, 'the PATCH');
    const body = patches(m)[0]!.body as { version: number; name: string; steps: KanbanPipelineView['steps'] };
    assert.equal(body.version, 2, 'saved from the version it was read at');
    assert.deepEqual(body.steps.map((s) => [s.id, s.on.pass ?? null, s.terminal]), [
      ['code', 'review', false], ['review', 'merge', false], ['merge', 'doc', true], ['doc', null, false],
    ]);
    assert.equal(body.steps[0]!.instructions, 'Run the unit tests first.');
    await m.until(() => !document.querySelector('[data-unsaved-dot]'), 'nothing left unsaved');
  } finally {
    await m.unmount();
  }
});

test('a pipeline changed elsewhere answers 409: the editor says so and reloads on demand', async () => {
  const m = await mount([], {
    can: true,
    respond: ({ url, method }) => (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH'
      ? json(409, { error: 'pipeline "review-twice" is at version 3, not 2: reload it', code: 'kanban_pipeline_conflict', params: { detail: 'x' } })
      : undefined),
  });
  try {
    await openUserPipeline(m);
    await type(m, document.querySelector('[data-pipeline-name]'), 'Review twice, strictly');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !!document.querySelector('[data-pipeline-conflict]'), 'the conflict');
    assert.ok(document.querySelector('[data-pipeline-conflict]')!.textContent!.includes('changed elsewhere'));
    assert.equal((document.querySelector('[data-pipeline-save]') as HTMLButtonElement).disabled, true);
    await m.click(document.querySelector('[data-pipeline-reload]'));
    await m.until(() => !document.querySelector('[data-pipeline-conflict]'), 'reloaded');
    assert.equal((document.querySelector('[data-pipeline-name]') as HTMLInputElement).value, 'Review twice', 'the stored version');
  } finally {
    await m.unmount();
  }
});

test('a refused save puts each API issue on its step and field', async () => {
  const m = await mount([], {
    can: true,
    respond: ({ url, method }) => (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH'
      ? json(400, {
        error: 'invalid pipeline', code: 'kanban_pipeline_invalid', params: { detail: 'x' },
        issues: [
          { path: ['steps', 1, 'model'], message: 'model not served by this backend (see timon backends)', step: 'review' },
          { path: ['steps'], message: 'exactly one part step must be terminal' },
        ],
      })
      : undefined),
  });
  try {
    await openUserPipeline(m);
    await type(m, document.querySelector('[data-edit-instructions]'), 'Changed.');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !!document.querySelector('[data-pipeline-refused]'), 'the refusal');
    assert.equal(card('review')!.getAttribute('data-step-issues'), '1', 'on the faulty step');
    assert.equal(card('code')!.hasAttribute('data-step-issues'), false);
    assert.ok(document.querySelector('[data-pipeline-canvas]')!.parentElement!.textContent!.includes('exactly one part step must be terminal'),
      'the pipeline-wide issue under the header');
    await m.click(card('review'));
    const inspector = document.querySelector('[data-pipeline-inspector="review"]')!;
    const agent = inspector.querySelector('[data-edit-agent]')!;
    assert.ok(agent.querySelector('[data-step-issues]')?.textContent?.includes('model not served by this backend'), 'beside the model');
  } finally {
    await m.unmount();
  }
});

test('a proof opens in a popover; the row keeps its shape until validated', async () => {
  const m = await mount([], { can: true });
  try {
    await openUserPipeline(m);
    await m.click(card('review'));
    const row = () => document.querySelector('[data-pipeline-inspector="review"] [data-proof-open="review_verdict"]')!;
    assert.equal(row().textContent?.startsWith('verdict is pass'), true);
    await m.click(row());
    await m.until(() => !!document.querySelector('[data-proof-popover="review_verdict"]'), 'the popover');
    await type(m, document.querySelector('[data-proof-equals]'), 'changes_requested');
    assert.equal(row().textContent?.startsWith('verdict is pass'), true, 'unchanged until validated');
    await m.click(document.querySelector('[data-proof-validate]'));
    await m.until(() => !document.querySelector('[data-proof-popover]'), 'closed');
    assert.equal(row().textContent?.startsWith('verdict is changes_requested'), true);
    // Removing it from the popover leaves the review without a proof.
    await m.click(row());
    await m.until(() => !!document.querySelector('[data-proof-remove]'), 'the popover again');
    await m.click(document.querySelector('[data-proof-remove]'));
    await m.until(() => !document.querySelector('[data-pipeline-inspector="review"] [data-proof-open]'), 'the proof removed');
  } finally {
    await m.unmount();
  }
});

test('"Approved by you" is offered on any part step, once, and says who approves and what changes requested do', async () => {
  const m = await mount([], { can: true });
  try {
    await openUserPipeline(m);
    await m.click(card('review'));
    const inspector = () => document.querySelector('[data-pipeline-inspector="review"]')!;
    await m.click(inspector().querySelector('[data-proof-add="approved_by_human"]'));
    const row = () => inspector().querySelector('[data-proof-open="approved_by_human"]');
    await m.until(() => !!row(), 'the approval row');
    assert.ok(!inspector().querySelector('[data-proof-add="approved_by_human"]'), 'one approval per step');
    assert.match(row()?.textContent ?? '', /^Approved by you/);
    // The review loops back to its code step: a request for changes goes there, bounded.
    assert.equal(row()?.closest('[data-proof]')?.getAttribute('data-otherwise'), 'loop');
    assert.match(row()?.textContent ?? '', /If changes are requested: back to .+ with their comment, at most 5 rounds/);
    assert.match(card('review')?.querySelector('[data-leaves-when]')?.textContent ?? '', /approved by you/);

    await m.click(row());
    await m.until(() => !!document.querySelector('[data-proof-popover="approved_by_human"]'), 'the popover');
    const popover = document.querySelector('[data-proof-popover="approved_by_human"]')!;
    assert.ok(!popover.querySelector('[data-proof-field]'), 'the approval reads no field');
    assert.match(popover.querySelector('[data-proof-approvers]')?.textContent ?? '', /owner, or an administrator.*Never an agent/);
    assert.match(popover.textContent ?? '', /If changes are requested/);
    assert.match(popover.textContent ?? '', /Nothing expires/);
    await m.click(popover.querySelector('[data-proof-validate]'));
    await m.until(() => !document.querySelector('[data-proof-popover]'), 'closed');

    // A code step has no way back: the chain waits for its pilot.
    await m.click(card('code'));
    const code = () => document.querySelector('[data-pipeline-inspector="code"]')!;
    await m.click(code().querySelector('[data-proof-add="approved_by_human"]'));
    await m.until(() => !!code().querySelector('[data-proof="approved_by_human"]'), 'the approval on the code step');
    assert.equal(code().querySelector('[data-proof="approved_by_human"]')?.getAttribute('data-otherwise'), 'waits');
    assert.match(code().textContent ?? '', /the chain waits and its pilot is told/);
    assert.ok(!code().querySelector('[data-edit-fail]'), 'no earlier step to send the work back to');

    // A merge a person approves may send the work back to the code step.
    await m.click(card('merge'));
    const merge = () => document.querySelector('[data-pipeline-inspector="merge"]')!;
    assert.ok(!merge().querySelector('[data-edit-fail]'), 'a merge alone never fails');
    await m.click(merge().querySelector('[data-proof-add="approved_by_human"]'));
    await m.until(() => !!merge().querySelector('[data-edit-fail]'), 'the way back offered');
    await type(m, merge().querySelector('[data-edit-fail]'), 'code');
    await m.until(() => merge().querySelector('[data-proof="approved_by_human"]')?.getAttribute('data-otherwise') === 'loop', 'the loop');
  } finally {
    await m.unmount();
  }
});

test('a read-only pipeline shows its approval without the popover', async () => {
  const m = await mount([], { can: false, respond: ({ url }) => {
    if (url !== '/api/ui/kanban/pipelines') return undefined;
    const approved = userPipeline();
    approved.steps[2]!.proof = [{ id: 'approved_by_human' }];
    return Response.json({ pipelines: [approved] });
  } });
  try {
    await openUserPipeline(m);
    await m.click(card('merge'));
    const inspector = document.querySelector('[data-pipeline-inspector="merge"]')!;
    assert.ok(!inspector.querySelector('[data-proof-open]'));
    assert.match(inspector.querySelector('[data-proof="approved_by_human"]')?.textContent ?? '', /Approved by you.*the chain waits/);
  } finally {
    await m.unmount();
  }
});

test('the contract, the role, the fail transition and its rounds are edited in the inspector', async () => {
  const m = await mount([], { can: true });
  try {
    await openUserPipeline(m);
    await m.click(card('review'));
    const inspector = () => document.querySelector('[data-pipeline-inspector="review"]')!;
    await type(m, inspector().querySelector('[data-edit-role]'), 'research');
    await m.click(inspector().querySelector('[data-edit-field-add]'));
    await m.until(() => !!inspector().querySelector('[data-output-field="field"]'), 'the new field');
    await type(m, inspector().querySelector('[data-output-field="field"] [data-edit-field-type]'), 'enum');
    await type(m, inspector().querySelector('[data-output-field="field"] [data-edit-field-values]'), 'low, high', true);
    await type(m, inspector().querySelector('[data-edit-max-iterations]'), '7');
    assert.equal(document.querySelector('g[data-arrow="loop"]')?.textContent, 'max 7');
    await type(m, inspector().querySelector('[data-edit-fail]'), '');
    assert.ok(!document.querySelector('g[data-arrow="loop"]'), 'no loop drawn once the fail is gone');
    assert.equal(card('review')!.textContent?.includes('role research'), true);
    assert.deepEqual(Array.from(inspector().querySelectorAll('[data-output-field]')).map((el) => el.getAttribute('data-output-field')),
      ['verdict', 'field']);
    assert.equal(inspector().querySelector<HTMLSelectElement>('[data-output-field="field"] [data-edit-field-type]')!.value, 'enum');
  } finally {
    await m.unmount();
  }
});

test('a new pipeline is created through POST; deleting one asks first', async () => {
  const { answerConfirmsForTests } = await import('@/components/confirm-dialog/confirm-dialog-context');
  let answer = false;
  const asked: string[] = [];
  answerConfirmsForTests((request) => { asked.push(request.title); return answer; });
  let stored: KanbanPipelineView | null = null;
  const m = await mount([], {
    can: true,
    respond: ({ url, method, body }) => {
      if (url === '/api/ui/kanban/pipelines' && method === 'POST') {
        const sent = body as { name: string; steps: KanbanPipelineView['steps'] };
        stored = { ...userPipeline(), id: 'quick', name: sent.name, version: 1, steps: sent.steps };
        return json(201, { pipeline: stored });
      }
      if (url === '/api/ui/kanban/pipelines' && stored) return Response.json({ pipelines: [...m.builtins, userPipeline(), stored] });
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'DELETE') return Response.json({ ok: true, id: 'review-twice' });
      return undefined;
    },
  });
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-create]'), 'the New button');
    await m.click(document.querySelector('[data-pipeline-create]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas=":new"]'), 'the draft');
    await type(m, document.querySelector('[data-pipeline-name]'), 'Quick');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => m.sent.some((s) => s.method === 'POST' && s.url === '/api/ui/kanban/pipelines'), 'the POST');
    const post = m.sent.find((s) => s.method === 'POST')!.body as { name: string; steps: unknown[]; version?: number };
    assert.equal(post.name, 'Quick');
    assert.equal(post.steps.length, 1);
    assert.equal('version' in post, false);
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="quick"]'), 'the stored pipeline selected');

    await m.click(document.querySelector('[data-pipeline-item="review-twice"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="review-twice"]'), 'the pipeline to delete');
    await m.click(document.querySelector('[data-pipeline-delete]'));
    await m.until(() => asked.length === 1, 'the question');
    assert.equal(m.sent.some((s) => s.method === 'DELETE'), false, 'no answer, no delete');
    answer = true;
    await m.click(document.querySelector('[data-pipeline-delete]'));
    await m.until(() => m.sent.some((s) => s.method === 'DELETE'), 'the DELETE');
    assert.equal(asked[1], 'Delete the pipeline “Review twice”?');
  } finally {
    answerConfirmsForTests(null);
    await m.unmount();
  }
});

test('with unsaved changes, closing or reloading the page (beforeunload) and leaving it by an in-app link ask first', async () => {
  const { answerConfirmsForTests } = await import('@/components/confirm-dialog/confirm-dialog-context');
  const asked: string[] = [];
  answerConfirmsForTests((request) => { asked.push(request.title); return false; });
  const m = await mount([], { can: true });
  try {
    await openUserPipeline(m);
    const link = document.createElement('a');
    link.href = '/kanban';
    document.body.appendChild(link);
    const follow = () => {
      const event = new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(event);
      return event.defaultPrevented;
    };
    // Closing or reloading the page: the browser asks when `beforeunload` is cancelled.
    const unload = () => {
      const event = new window.Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    // Nothing unsaved: the link is not questioned (jsdom does not navigate).
    link.addEventListener('click', (e) => e.preventDefault(), { once: true });
    follow();
    assert.equal(asked.length, 0);
    assert.equal(unload(), false, 'closing is not questioned');

    await type(m, document.querySelector('[data-edit-instructions]'), 'Unsaved.');
    assert.equal(unload(), true, 'closing or reloading asks');
    assert.equal(follow(), true, 'held');
    await m.until(() => asked.length === 1, 'the question');
    assert.equal(asked[0], 'Leave with unsaved changes?');
  } finally {
    answerConfirmsForTests(null);
    await m.unmount();
  }
});

test('a draft saves the version it was read at, even once the list moved on: a change made elsewhere still answers 409', async () => {
  let version = 2;
  const copy = (): KanbanPipelineView => ({ ...userPipeline(), id: 'full-copy', name: 'Copy of full', version: 1 });
  const m = await mount([], {
    can: true,
    respond: ({ url, method, body }) => {
      // Duplicating another pipeline reads the list again; meanwhile someone saved this one.
      if (url === '/api/ui/kanban/pipelines/full/duplicate' && method === 'POST') { version = 3; return json(201, { pipeline: copy() }); }
      if (url === '/api/ui/kanban/pipelines' && method === 'GET' && version === 3) {
        return Response.json({ pipelines: [...m.builtins, { ...userPipeline(), instructions: 'x', version: 3 }, copy()] });
      }
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH') {
        return (body as { version: number }).version === 3
          ? Response.json({ pipeline: { ...userPipeline(), version: 4 } })
          : json(409, { error: 'pipeline "review-twice" is at version 3, not 2: reload it', code: 'kanban_pipeline_conflict', params: { detail: 'x' } });
      }
      return undefined;
    },
  });
  try {
    await openUserPipeline(m);
    await type(m, document.querySelector('[data-edit-instructions]'), 'Edited from version 2.');
    await m.click(document.querySelector('[data-pipeline-item="full"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-duplicate]'), 'full');
    await m.click(document.querySelector('[data-pipeline-duplicate]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full-copy"]'), 'the list read again');
    await m.click(document.querySelector('[data-pipeline-item="review-twice"]'));
    await m.until(() => (document.querySelector('[data-edit-instructions]') as HTMLTextAreaElement | null)?.value === 'Edited from version 2.', 'the draft kept');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => patches(m).length === 1, 'the PATCH');
    assert.equal((patches(m)[0]!.body as { version: number }).version, 2, 'the draft\'s version, not the list\'s');
    await m.until(() => !!document.querySelector('[data-pipeline-conflict]'), 'the conflict');
    assert.ok(document.querySelector('[data-pipeline-item="review-twice"] [data-unsaved-dot]'), 'the draft is still there');
  } finally {
    await m.unmount();
  }
});

test('while a save is in flight the draft cannot change, and a second save is not sent', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let stored: KanbanPipelineView | null = null;
  const m = await mount([], {
    can: true,
    respond: async ({ url, method, body }) => {
      if (url === '/api/ui/kanban/pipelines' && method === 'GET' && stored) {
        return Response.json({ pipelines: [...m.builtins, stored] });
      }
      if (url !== '/api/ui/kanban/pipelines/review-twice' || method !== 'PATCH') return undefined;
      await held;
      const { name, steps } = body as Pick<KanbanPipelineView, 'name' | 'steps'>;
      stored = { ...userPipeline(), name, steps, version: 3 };
      return Response.json({ pipeline: stored });
    },
  });
  try {
    await openUserPipeline(m);
    const instructions = () => document.querySelector('[data-edit-instructions]') as HTMLTextAreaElement;
    await type(m, instructions(), 'Sent.');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => patches(m).length === 1, 'the PATCH');
    assert.equal((document.querySelector('[data-pipeline-name]') as HTMLInputElement).disabled, true, 'the name is held');
    assert.equal(instructions().matches(':disabled'), true, 'the inspector is held');
    assert.equal((document.querySelector('[data-insert-after="merge"]') as HTMLButtonElement).disabled, true, 'no step inserted');
    // Typed anyway (a control the fieldset does not reach, a plugin): refused.
    await type(m, instructions(), 'Changed during the save.');
    await type(m, document.querySelector('[data-pipeline-name]'), 'Renamed during the save');
    await m.React.act(async () => { (document.querySelector('[data-pipeline-save]') as HTMLButtonElement).click(); });
    await m.React.act(async () => { release(); });
    await m.until(() => !document.querySelector('[data-unsaved-dot]'), 'saved, nothing left unsaved');
    assert.equal(patches(m).length, 1, 'one save');
    assert.equal((patches(m)[0]!.body as { steps: KanbanPipelineView['steps'] }).steps[0]!.instructions, 'Sent.');
    assert.equal(instructions().value, 'Sent.');
    assert.equal((document.querySelector('[data-pipeline-name]') as HTMLInputElement).value, 'Review twice');
    assert.equal(instructions().matches(':disabled'), false, 'editable again');
  } finally {
    await m.unmount();
  }
});

test('a contract field cannot be renamed onto another field: both stay, with their proofs', async () => {
  const m = await mount([], { can: true });
  try {
    await openUserPipeline(m);
    await m.click(card('review'));
    const inspector = () => document.querySelector('[data-pipeline-inspector="review"]')!;
    await m.click(inspector().querySelector('[data-edit-field-add]'));
    await m.until(() => !!inspector().querySelector('[data-output-field="field"]'), 'the new field');
    const name = () => inspector().querySelector('[data-output-field="field"] [data-edit-field-name]');
    await type(m, name(), 'verdict');
    assert.ok(inspector().querySelector('[data-field-name-taken]')?.textContent?.includes('already has a field named verdict'));
    await type(m, name(), 'verdict', true);
    assert.deepEqual(Array.from(inspector().querySelectorAll('[data-output-field]')).map((el) => el.getAttribute('data-output-field')),
      ['verdict', 'field']);
    assert.equal(inspector().querySelector<HTMLSelectElement>('[data-output-field="verdict"] [data-edit-field-type]')!.value, 'enum');
    assert.equal(inspector().querySelector<HTMLSelectElement>('[data-output-field="field"] [data-edit-field-type]')!.value, 'text');
    assert.equal(inspector().querySelector('[data-proof-open="review_verdict"]')?.textContent?.startsWith('verdict is pass'), true);
  } finally {
    await m.unmount();
  }
});

test('a pipeline stored as "new-pipeline" is a pipeline like any other: saved through PATCH, deleted through DELETE', async () => {
  const { answerConfirmsForTests } = await import('@/components/confirm-dialog/confirm-dialog-context');
  answerConfirmsForTests(() => true);
  let stored: KanbanPipelineView | null = null;
  const m = await mount([], {
    can: true,
    respond: ({ url, method, body }) => {
      const sent = body as { name: string; steps: KanbanPipelineView['steps']; version?: number };
      if (url === '/api/ui/kanban/pipelines' && method === 'POST') {
        // The daemon names it after its name, as `freeIdFrom` does.
        stored = { ...userPipeline(), id: 'new-pipeline', name: sent.name, version: 1, steps: sent.steps };
        return json(201, { pipeline: stored });
      }
      if (url === '/api/ui/kanban/pipelines' && method === 'GET' && stored) return Response.json({ pipelines: [...m.builtins, userPipeline(), stored] });
      if (url === '/api/ui/kanban/pipelines/new-pipeline' && method === 'PATCH' && stored) {
        stored = { ...stored, name: sent.name, steps: sent.steps, version: stored.version + 1 };
        return Response.json({ pipeline: stored });
      }
      if (url === '/api/ui/kanban/pipelines/new-pipeline' && method === 'DELETE') { stored = null; return Response.json({ ok: true, id: 'new-pipeline' }); }
      return undefined;
    },
  });
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-create]'), 'the New button');
    await m.click(document.querySelector('[data-pipeline-create]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas=":new"]'), 'the draft');
    await type(m, document.querySelector('[data-pipeline-name]'), 'New pipeline');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="new-pipeline"]'), 'the stored pipeline');
    assert.ok(!document.querySelector('[data-pipeline-item=":new"]'), 'the draft is gone');

    // Re-opened and saved again: an update of the stored one.
    await m.click(document.querySelector('[data-pipeline-item="review-twice"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="review-twice"]'), 'another one');
    await m.click(document.querySelector('[data-pipeline-item="new-pipeline"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="new-pipeline"]'), 'back');
    await type(m, document.querySelector('[data-edit-instructions]'), 'Again.');
    assert.ok(document.querySelector('[data-pipeline-discard]'), 'a stored pipeline\'s draft can be discarded');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => patches(m).length === 1, 'the PATCH');
    assert.equal(patches(m)[0]!.url, '/api/ui/kanban/pipelines/new-pipeline');
    assert.equal((patches(m)[0]!.body as { version: number }).version, 1);
    assert.equal(m.sent.filter((s) => s.method === 'POST').length, 1, 'not created twice');
    await m.until(() => !document.querySelector('[data-unsaved-dot]'), 'saved');

    // A new draft beside it does not take its place.
    await m.click(document.querySelector('[data-pipeline-create]'));
    await m.until(() => !!document.querySelector('[data-pipeline-item=":new"]'), 'a second draft');
    assert.ok(document.querySelector('[data-pipeline-item="new-pipeline"]'));

    await m.click(document.querySelector('[data-pipeline-item="new-pipeline"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="new-pipeline"]'), 'the stored one');
    await m.click(document.querySelector('[data-pipeline-delete]'));
    await m.until(() => m.sent.some((s) => s.method === 'DELETE'), 'the DELETE');
    assert.equal(m.sent.find((s) => s.method === 'DELETE')!.url, '/api/ui/kanban/pipelines/new-pipeline');
    await m.until(() => !document.querySelector('[data-pipeline-item="new-pipeline"]'), 'deleted');
    assert.ok(document.querySelector('[data-pipeline-item=":new"]'), 'the draft is left alone');
  } finally {
    answerConfirmsForTests(null);
    await m.unmount();
  }
});

test('history Back and Forward between app routes are not questioned: the draft is kept and recovered on return', async () => {
  const { answerConfirmsForTests } = await import('@/components/confirm-dialog/confirm-dialog-context');
  const asked: string[] = [];
  answerConfirmsForTests((request) => { asked.push(request.title); return false; });
  const m = await mount([], { can: true });
  try {
    await openUserPipeline(m);
    await type(m, document.querySelector('[data-edit-instructions]'), 'Kept across Back.');
    // The page came from the board: Back returns there, the route unmounts the
    // page without any event the page can hold; Forward mounts it again.
    window.history.replaceState(null, '', '/kanban');
    window.history.pushState(null, '', '/kanban/pipelines?project=acme');
    const popped = () => new Promise<void>((r) => window.addEventListener('popstate', () => r(), { once: true }));
    await m.leaveAndReturn(async () => {
      const back = popped();
      window.history.back();
      await back;
      assert.equal(window.location.pathname, '/kanban');
      const forward = popped();
      window.history.forward();
      await forward;
    });
    await m.until(() => !!document.querySelector('[data-pipeline-item="review-twice"] [data-unsaved-dot]'), 'the draft marked again');
    await m.click(document.querySelector('[data-pipeline-item="review-twice"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="review-twice"]'), 'the pipeline');
    assert.equal((document.querySelector('[data-edit-instructions]') as HTMLTextAreaElement).value, 'Kept across Back.');
    // And the questioned ways out still ask.
    const link = document.createElement('a');
    link.href = '/kanban';
    document.body.appendChild(link);
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true, 'held');
    await m.until(() => asked.length === 1, 'the question');
  } finally {
    answerConfirmsForTests(null);
    await m.unmount();
  }
});

test('a save still running when the page is left ends once: the page mounted again waits for it and keeps no draft', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let stored: KanbanPipelineView | null = null;
  const m = await mount([], {
    can: true,
    respond: async ({ url, method, body }) => {
      if (url !== '/api/ui/kanban/pipelines') return undefined;
      if (method === 'POST') {
        await held;
        const sent = body as { name: string; steps: KanbanPipelineView['steps'] };
        stored = { ...userPipeline(), id: 'quick', name: sent.name, version: 1, steps: sent.steps };
        return json(201, { pipeline: stored });
      }
      return stored ? Response.json({ pipelines: [...m.builtins, userPipeline(), stored] }) : undefined;
    },
  });
  const posts = () => m.sent.filter((s) => s.method === 'POST' && s.url === '/api/ui/kanban/pipelines');
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-create]'), 'the New button');
    await m.click(document.querySelector('[data-pipeline-create]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas=":new"]'), 'the draft');
    await type(m, document.querySelector('[data-pipeline-name]'), 'Quick');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => posts().length === 1, 'the POST');

    // Left and back while the POST is held: the editor that sent it is gone.
    await m.leaveAndReturn();
    await m.until(() => !!document.querySelector('[data-pipeline-item=":new"]'), 'the draft, still pending');
    await m.click(document.querySelector('[data-pipeline-item=":new"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas=":new"]'), 'the pending draft');
    const save = () => document.querySelector('[data-pipeline-save]') as HTMLButtonElement;
    assert.equal(save().disabled, true, 'the save still running is seen');
    assert.equal((document.querySelector('[data-pipeline-name]') as HTMLInputElement).disabled, true, 'the draft is held');
    // Pressed anyway: nothing is sent a second time.
    await m.React.act(async () => { save().click(); });
    assert.equal(posts().length, 1);

    await m.React.act(async () => { release(); });
    await m.until(() => !!document.querySelector('[data-pipeline-item="quick"]'), 'the stored pipeline listed');
    await m.until(() => !document.querySelector('[data-pipeline-item=":new"]'), 'no draft left');
    assert.equal(posts().length, 1, 'one pipeline created');
    assert.ok(!document.querySelector('[data-unsaved-dot]'), 'nothing left unsaved');
    const store = await import('./pipeline-draft-store');
    assert.equal(store.keptDrafts('').size, 0, 'no draft kept for the next visit');
    assert.equal(store.isWriting(''), false);

    // And a further visit offers nothing to create again.
    await m.leaveAndReturn();
    await m.until(() => !!document.querySelector('[data-pipeline-item="quick"]'), 'the stored pipeline');
    assert.ok(!document.querySelector('[data-pipeline-item=":new"]'));
    assert.equal(posts().length, 1);
  } finally {
    await m.unmount();
  }
});

test('a conflict reload that cannot read the list keeps the draft and the conflict, and can be tried again', async () => {
  let failReads = false;
  const m = await mount([], {
    can: true,
    respond: ({ url, method }) => {
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH') {
        return json(409, { error: 'pipeline "review-twice" is at version 3, not 2: reload it', code: 'kanban_pipeline_conflict' });
      }
      if (url === '/api/ui/kanban/pipelines' && method === 'GET' && failReads) return json(503, { error: 'the daemon is restarting' });
      return undefined;
    },
  });
  const name = () => (document.querySelector('[data-pipeline-name]') as HTMLInputElement).value;
  try {
    await openUserPipeline(m);
    await type(m, document.querySelector('[data-pipeline-name]'), 'Review twice, strictly');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !!document.querySelector('[data-pipeline-conflict]'), 'the conflict');

    failReads = true;
    const reads = () => m.sent.filter((s) => s.method === 'GET' && s.url === '/api/ui/kanban/pipelines').length;
    const before = reads();
    await m.click(document.querySelector('[data-pipeline-reload]'));
    await m.until(() => !!document.querySelector('[data-pipeline-reload-error]'), 'the failed read said');
    assert.equal(reads(), before + 1, 'the list was asked for');
    assert.ok(document.querySelector('[data-pipeline-conflict]'), 'the conflict stays');
    assert.ok(document.querySelector('[data-pipeline-canvas="review-twice"]'), 'the pipeline stays on screen');
    assert.equal(name(), 'Review twice, strictly', 'the draft is kept');
    assert.ok(document.querySelector('[data-pipeline-item="review-twice"] [data-unsaved-dot]'), 'still marked unsaved');

    failReads = false;
    await m.click(document.querySelector('[data-pipeline-reload]'));
    await m.until(() => !document.querySelector('[data-pipeline-conflict]'), 'reloaded');
    assert.equal(name(), 'Review twice', 'the stored version, once it was read');
    assert.ok(!document.querySelector('[data-pipeline-reload-error]'));
  } finally {
    await m.unmount();
  }
});

/** `examples/plugin-pipeline-editor`, loaded as the platform loads it: `react` and `@timon/ui` are the platform's own. */
async function loadExample(): Promise<{ apply: (ctx: unknown) => () => void; cleanup: () => void }> {
  const source = readFileSync(resolve(process.cwd(), '..', 'examples', 'plugin-pipeline-editor', 'lib', 'client.js'), 'utf8');
  const platform = source
    .replace(/import React from 'react'\n/, 'const React = globalThis.__pipelineTestReact\n')
    .replace(/import \{([^}]*)\} from '@timon\/ui'\n/, 'const {$1} = globalThis.__pipelineTestUi\n');
  assert.notEqual(platform, source, 'the client still imports react and @timon/ui');
  const React = await import('react');
  const { UI_KIT } = await import('@/lib/plugin-host/ui-kit');
  Object.assign(globalThis, { __pipelineTestReact: React, __pipelineTestUi: UI_KIT });
  const dir = mkdtempSync(join(tmpdir(), 'plugin-pipeline-editor-'));
  const file = join(dir, 'client.mjs');
  writeFileSync(file, platform);
  const mod = await import(pathToFileURL(file).href) as { apply: (ctx: unknown) => () => void };
  return { apply: mod.apply, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the examples/plugin-pipeline-editor template edits and saves a pipeline with the SDK alone', async () => {
  const m = await mount([], {
    can: true,
    respond: ({ url, method }) => (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH'
      ? json(400, { error: 'invalid pipeline', issues: [{ path: ['steps', 0, 'instructions'], message: 'too long', step: 'code' }] })
      : undefined),
  });
  const example = await loadExample();
  const off = example.apply({ id: 'example-pipeline-editor', slots: {
    register: (options: { slot: string }, Component: ComponentType) => m.slots.register({ ...options, pluginId: 'example-pipeline-editor' }, Component),
  } });
  try {
    await m.render();
    await m.until(() => document.querySelectorAll('[data-example-pick]').length === 6, 'the template\'s list');
    assert.ok(!document.querySelector('[data-pipeline-canvas]'), 'the product\'s editor is not painted under it');
    assert.ok(document.querySelector('[data-example-duplicate]'), 'a built-in offers its copy');
    await m.click(document.querySelector('[data-example-pick="review-twice"]'));
    await m.until(() => !!document.querySelector('[data-example-pipeline="review-twice"]'), 'the user pipeline');
    await type(m, document.querySelector('[data-example-step="code"] textarea'), 'Name the tests you ran.');
    assert.ok(document.querySelector('[data-example-pick="review-twice"]')?.textContent?.includes('unsaved'));
    await m.click(document.querySelector('[data-example-save]'));
    await m.until(() => !!document.querySelector('[data-example-issue="code"]'), 'the issue on its step');
    const body = patches(m)[0]!.body as { version: number; steps: KanbanPipelineView['steps'] };
    assert.equal(body.version, 2);
    assert.equal(body.steps[0]!.instructions, 'Name the tests you ran.');
    assert.equal(body.steps[1]!.backend, 'claude', 'the fields it did not touch are kept');
  } finally {
    off();
    example.cleanup();
    await m.unmount();
  }
});

test('the template settles a conflict through the host: the draft goes only once the list was read', async () => {
  let failReads = false;
  const m = await mount([], {
    can: true,
    respond: ({ url, method }) => {
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH') {
        return json(409, { error: 'changed elsewhere', code: 'kanban_pipeline_conflict' });
      }
      if (url === '/api/ui/kanban/pipelines' && method === 'GET' && failReads) return json(503, { error: 'the daemon is restarting' });
      return undefined;
    },
  });
  const example = await loadExample();
  const off = example.apply({ id: 'example-pipeline-editor', slots: {
    register: (options: { slot: string }, Component: ComponentType) => m.slots.register({ ...options, pluginId: 'example-pipeline-editor' }, Component),
  } });
  const unsaved = () => !!document.querySelector('[data-example-pick="review-twice"]')?.textContent?.includes('unsaved');
  const reloadButton = () => Array.from(document.querySelectorAll('[role="alert"] button')).find((b) => b.textContent === 'Reload') ?? null;
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-example-pick="review-twice"]'), 'the template\'s list');
    await m.click(document.querySelector('[data-example-pick="review-twice"]'));
    await m.until(() => !!document.querySelector('[data-example-pipeline="review-twice"]'), 'the user pipeline');
    await type(m, document.querySelector('[data-example-name]'), 'Renamed here');
    await m.click(document.querySelector('[data-example-save]'));
    await m.until(() => !!reloadButton(), 'the conflict');

    failReads = true;
    await m.click(reloadButton());
    await m.until(() => !!document.querySelector('[role="alert"]')?.textContent?.includes('restarting'), 'the failed read said');
    assert.ok(reloadButton(), 'the conflict stays, to try again');
    assert.equal(unsaved(), true, 'the draft is kept');
    assert.equal((document.querySelector('[data-example-name]') as HTMLInputElement).value, 'Renamed here');

    failReads = false;
    await m.click(reloadButton());
    await m.until(() => !reloadButton(), 'settled');
    assert.equal(unsaved(), false, 'the draft dropped once the list was read');
    assert.equal((document.querySelector('[data-example-name]') as HTMLInputElement).value, 'Review twice');
  } finally {
    off();
    example.cleanup();
    await m.unmount();
  }
});

/** A stored pipeline whose id reads `Object.prototype` from a plain object, as are its step and role. */
function constructorPipeline(): KanbanPipelineView {
  return {
    id: 'constructor', name: 'Constructor', version: 4, builtin: false, owner_user_id: 'u1', created_at: 1, updated_at: 2,
    steps: [
      step('constructor', 'code', { role: 'constructor', on: { pass: 'review' } }),
      step('review', 'review', {
        output: { verdict: { type: 'enum', values: ['pass', 'changes_requested'], required: true } },
        proof: [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }],
        on: { pass: 'merge', fail: 'constructor' },
      }),
      step('merge', 'merge', { terminal: true }),
    ],
  };
}

test('a pipeline stored as "constructor" is listed, edited, marked and saved like any other', async () => {
  const m = await mount([], {
    can: true,
    respond: ({ url, method, body }) => {
      if (url === '/api/ui/kanban/pipelines' && method === 'GET') {
        return Response.json({ pipelines: [...m.builtins, userPipeline(), constructorPipeline()] });
      }
      if (url === '/api/ui/kanban/pipelines/constructor' && method === 'PATCH') {
        const sent = body as { name: string; steps: KanbanPipelineView['steps'] };
        return Response.json({ pipeline: { ...constructorPipeline(), name: sent.name, steps: sent.steps, version: 5 } });
      }
      return undefined;
    },
  });
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-item="constructor"]'), 'the list');
    assert.equal(document.querySelectorAll('[data-unsaved-dot]').length, 0, 'nothing is marked unsaved');
    await m.click(document.querySelector('[data-pipeline-item="constructor"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="constructor"]'), 'the pipeline');
    assert.ok(card('constructor'), 'its step named "constructor" is drawn');
    assert.equal(document.body.textContent!.includes('native code'), false, 'no role or agent read from Object.prototype');
    assert.ok(!document.querySelector('[data-pipeline-write-error], [data-pipeline-conflict]'), 'no note read from Object.prototype');

    await type(m, document.querySelector('[data-pipeline-name]'), 'Constructor, renamed');
    await m.until(() => !!document.querySelector('[data-pipeline-item="constructor"] [data-unsaved-dot]'), 'marked unsaved');
    assert.equal(document.querySelectorAll('[data-unsaved-dot]').length, 1, 'only that one');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !document.querySelector('[data-unsaved-dot]'), 'saved');
    const patch = m.sent.find((s) => s.method === 'PATCH')!;
    assert.equal(patch.url, '/api/ui/kanban/pipelines/constructor');
    assert.equal((patch.body as { version: number }).version, 4);
  } finally {
    await m.unmount();
  }
});

test('the draft store keys drafts by id: "constructor" is a pipeline, not Object.prototype\'s', async () => {
  const store = await import('./pipeline-draft-store');
  store.resetKeptDraftsForTests();
  assert.equal(store.keptDrafts('u1').get('constructor'), undefined);
  assert.equal(store.keptDrafts('u1').has('constructor'), false);
  const draft = constructorPipeline();
  store.updateDrafts('u1', (all) => new Map(all).set('constructor', draft));
  assert.equal(store.keptDrafts('u1').get('constructor'), draft);
  assert.deepEqual([...store.keptDrafts('u1').keys()], ['constructor']);
  store.resetKeptDraftsForTests();
});

test('while a conflict reload reads the list, Reload and editing wait, and only the draft agreed to goes', async () => {
  let release: (() => void) | null = null;
  let hold = false;
  const m = await mount([], {
    can: true,
    respond: async ({ url, method }) => {
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH') {
        return json(409, { error: 'pipeline "review-twice" is at version 3, not 2: reload it', code: 'kanban_pipeline_conflict' });
      }
      if (url === '/api/ui/kanban/pipelines' && method === 'GET' && hold) {
        await new Promise<void>((r) => { release = r; });
      }
      return undefined;
    },
  });
  const nameField = () => document.querySelector('[data-pipeline-name]') as HTMLInputElement;
  const reloadButton = () => document.querySelector('[data-pipeline-reload]') as HTMLButtonElement;
  const reads = () => m.sent.filter((s) => s.method === 'GET' && s.url === '/api/ui/kanban/pipelines').length;
  try {
    await openUserPipeline(m);
    await type(m, nameField(), 'Review twice, strictly');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !!document.querySelector('[data-pipeline-conflict]'), 'the conflict');

    hold = true;
    const before = reads();
    await m.click(reloadButton());
    await m.until(() => release !== null, 'the read pending');
    assert.equal(reloadButton().disabled, true, 'Reload waits for the read');
    assert.equal(nameField().disabled, true, 'the name waits for the read');
    assert.equal(document.querySelector<HTMLButtonElement>('[data-pipeline-save]')!.textContent, 'Save', 'Save does not claim to be saving');
    // A second Reload, and an edit, while the read runs: neither goes through.
    reloadButton().disabled = false;
    await m.click(reloadButton());
    await type(m, nameField(), 'Typed during the read');
    assert.equal(reads(), before + 1, 'one read');
    assert.equal(nameField().value, 'Review twice, strictly', 'the edit was refused');

    // A newer draft of the same pipeline, put in by another way than this
    // editor while the read runs: it is not the one the person agreed to drop.
    const store = await import('./pipeline-draft-store');
    const agreed = store.keptDrafts('').get('review-twice')!;
    const newer = { ...agreed, name: 'Newer than the reload' };
    await m.React.act(async () => { store.updateDrafts('', (all) => new Map(all).set('review-twice', newer)); });
    hold = false;
    await m.React.act(async () => { release!(); });
    await m.until(() => !document.querySelector('[data-pipeline-conflict]'), 'the conflict settled');
    assert.equal(store.keptDrafts('').get('review-twice'), newer, 'the newer draft stays');
    await m.until(() => nameField().value === 'Newer than the reload' && !nameField().disabled, 'editable again, the newer draft shown');
  } finally {
    await m.unmount();
  }
});

test('the agreed draft alone goes after a delayed conflict reload', async () => {
  let release: (() => void) | null = null;
  let hold = false;
  const m = await mount([], {
    can: true,
    respond: async ({ url, method }) => {
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH') {
        return json(409, { error: 'changed elsewhere', code: 'kanban_pipeline_conflict' });
      }
      if (url === '/api/ui/kanban/pipelines' && method === 'GET' && hold) {
        await new Promise<void>((r) => { release = r; });
      }
      return undefined;
    },
  });
  try {
    await openUserPipeline(m);
    await type(m, document.querySelector('[data-pipeline-name]'), 'Mine, conflicting');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !!document.querySelector('[data-pipeline-conflict]'), 'the conflict');
    hold = true;
    await m.click(document.querySelector('[data-pipeline-reload]'));
    await m.until(() => release !== null, 'the read pending');
    hold = false;
    await m.React.act(async () => { release!(); });
    await m.until(() => !document.querySelector('[data-pipeline-conflict]'), 'the conflict settled');
    const store = await import('./pipeline-draft-store');
    assert.equal(store.keptDrafts('').has('review-twice'), false, 'the draft agreed to is gone');
    assert.equal((document.querySelector('[data-pipeline-name]') as HTMLInputElement).value, 'Review twice');
  } finally {
    await m.unmount();
  }
});

test('a create refused with 409 (no free id for its name) is no conflict: the draft stays, a rename saves it', async () => {
  let posts = 0;
  let stored: KanbanPipelineView | null = null;
  const m = await mount([], {
    can: true,
    respond: ({ url, method, body }) => {
      if (url === '/api/ui/kanban/pipelines' && method === 'POST') {
        posts += 1;
        const sent = body as { name: string; steps: KanbanPipelineView['steps'] };
        if (sent.name === 'Taken') return json(409, { error: 'no free id is left for the name "Taken": choose another name' });
        stored = { ...userPipeline(), id: 'free', name: sent.name, version: 1, steps: sent.steps };
        return json(201, { pipeline: stored });
      }
      if (url === '/api/ui/kanban/pipelines' && stored) return Response.json({ pipelines: [...m.builtins, userPipeline(), stored] });
      return undefined;
    },
  });
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-create]'), 'the New button');
    await m.click(document.querySelector('[data-pipeline-create]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas=":new"]'), 'the draft');
    await type(m, document.querySelector('[data-pipeline-name]'), 'Taken');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !!document.querySelector('[data-pipeline-write-error]'), 'the refusal');
    assert.ok(document.querySelector('[data-pipeline-write-error]')!.textContent!.includes('no free id'));
    assert.ok(!document.querySelector('[data-pipeline-conflict]'), 'no conflict');
    assert.ok(!document.querySelector('[data-pipeline-reload]'), 'no Reload offered');
    assert.ok(document.querySelector('[data-pipeline-canvas=":new"]'), 'the draft stays');
    assert.equal((document.querySelector('[data-pipeline-name]') as HTMLInputElement).value, 'Taken');
    assert.equal(document.querySelector<HTMLButtonElement>('[data-pipeline-save]')!.disabled, false, 'Save still possible');

    await type(m, document.querySelector('[data-pipeline-name]'), 'Free');
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="free"]'), 'created under the new name');
    assert.equal(posts, 2);
  } finally {
    await m.unmount();
  }
});

test('the template shows a refused copy (POST 409) as an error, with no Reload', async () => {
  const m = await mount([], {
    can: true,
    respond: ({ url, method }) => (url === '/api/ui/kanban/pipelines/full/duplicate' && method === 'POST'
      ? json(409, { error: 'no free id is left for the name' })
      : undefined),
  });
  const example = await loadExample();
  const off = example.apply({ id: 'example-pipeline-editor', slots: {
    register: (options: { slot: string }, Component: ComponentType) => m.slots.register({ ...options, pluginId: 'example-pipeline-editor' }, Component),
  } });
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-example-pick="full"]'), 'the template\'s list');
    await m.click(document.querySelector('[data-example-pick="full"]'));
    await m.until(() => !!document.querySelector('[data-example-pipeline="full"] [data-example-duplicate]'), 'the built-in');
    await m.click(document.querySelector('[data-example-duplicate]'));
    await m.until(() => !!document.querySelector('[data-example-write-error]'), 'the refusal');
    assert.ok(document.querySelector('[data-example-write-error]')!.textContent!.includes('no free id'));
    const reload = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Reload');
    assert.equal(reload, undefined, 'no Reload offered');
  } finally {
    off();
    example.cleanup();
    await m.unmount();
  }
});

// ── GitHub steps ───────────────────────────────────────────────────────────

/** The user pipeline, then a job that opens its pull request, waits for its
 *  checks (repaired automatically) and for its merge, as the daemon stores it. */
function forgePipeline(): KanbanPipelineView {
  const base = userPipeline();
  const job = (id: string, kind: PipelineStepKind, extra: Partial<KanbanPipelineView['steps'][number]> = {}) => {
    const { role: _role, ...rest } = step(id, kind, { scope: 'job', ...extra });
    return rest;
  };
  return {
    ...base, id: 'to-forge', name: 'To the forge',
    remoteWrites: { userId: 'u1', name: 'Ada Lovelace', at: Date.UTC(2026, 11, 1) },
    steps: [
      ...base.steps,
      { ...job('pr', 'open_pr'), role: 'merge', createdBy: 'pilot' },
      job('checks', 'wait_checks', { proof: [{ id: 'checks_green' }], onFail: 'repair' }),
      job('merged', 'wait_remote_merge', { proof: [{ id: 'pr_merged' }] }),
    ],
  };
}

test('the GitHub steps are drawn after the stack, in order, with what they leave on and who allowed them', async () => {
  const m = await mount([], { can: false, respond: ({ url }) => (url === '/api/ui/kanban/pipelines' ? Response.json({ pipelines: [...m.builtins, forgePipeline()] }) : undefined) });
  try {
    await m.render();
    await m.until(() => !!document.querySelector('[data-pipeline-item="to-forge"]'), 'the list');
    await m.click(document.querySelector('[data-pipeline-item="to-forge"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="to-forge"]'), 'the pipeline');
    assert.deepEqual(stackCards(), ['code', 'review', 'merge']);
    assert.deepEqual(allCards(), ['code', 'review', 'merge', 'pr', 'checks', 'merged'], 'after the stack, in order');
    assert.match(card('pr')?.textContent ?? '', /Pull request.*role merge.*once per job.*the pull request is open/);
    assert.match(card('checks')?.textContent ?? '', /Wait for checks.*run by the daemon.*every check of the pull request passed/);
    assert.match(card('merged')?.querySelector('[data-leaves-when]')?.textContent ?? '', /the pull request is merged/);
    assert.match(document.querySelector('[data-pipeline-remote-writes]')?.textContent ?? '', /Pushes branches and opens pull requests on GitHub\. Allowed by Ada Lovelace on/);

    await m.click(card('checks'));
    const inspector = document.querySelector('[data-pipeline-inspector="checks"]')!;
    assert.match(inspector.textContent ?? '', /The daemon, with no agent/);
    assert.ok(!inspector.querySelector('[data-edit-agent]'), 'no agent, model or instructions');
    assert.equal(inspector.querySelector('[data-proof="checks_green"]')?.getAttribute('data-otherwise'), 'repair');
    assert.match(inspector.textContent ?? '', /the daemon asks for a repair on its own, at most 3 per job/);
    assert.match(inspector.textContent ?? '', /On failure.*Repair automatically/);

    await m.click(card('pr'));
    const pr = document.querySelector('[data-pipeline-inspector="pr"]')!;
    assert.equal(pr.querySelector('[data-remote-writes]')?.getAttribute('data-remote-writes'), 'allowed');
    assert.match(pr.textContent ?? '', /role merge/);
    assert.match(pr.textContent ?? '', /The job lands through this pull request, even in a project that merges locally/);
  } finally {
    await m.unmount();
  }
});

test('the "+" after the stack adds the GitHub steps still missing; saving one asks to allow the remote writes', async () => {
  const { answerConfirmsForTests } = await import('@/components/confirm-dialog/confirm-dialog-context');
  let answer = false;
  const asked: string[] = [];
  answerConfirmsForTests((request) => { asked.push(request.title); return answer; });
  const m = await mount([], {
    can: true,
    respond: ({ url, method, body }) => {
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH') {
        const sent = body as { name: string; steps: KanbanPipelineView['steps'] };
        return Response.json({ pipeline: { ...userPipeline(), ...sent, version: 3, remoteWrites: { userId: 'u1', name: 'Ada', at: 1 } } });
      }
      return undefined;
    },
  });
  try {
    await openUserPipeline(m);
    const offered = async () => {
      await m.click(document.querySelector('[data-insert-github]'));
      await m.until(() => !!document.querySelector('[data-insert-kind]'), 'the GitHub kinds');
      return Array.from(document.querySelectorAll('[data-insert-kind]')).map((b) => b.getAttribute('data-insert-kind'));
    };
    assert.deepEqual(await offered(), ['open_pr'], 'the pull request first');
    await m.click(document.querySelector('[data-insert-kind="open_pr"]'));
    await m.until(() => !!card('open-pr'), 'the pull request step');
    assert.deepEqual(await offered(), ['wait_checks', 'wait_remote_review', 'wait_remote_merge']);
    await m.click(document.querySelector('[data-insert-kind="wait_remote_merge"]'));
    await m.until(() => !!card('wait-remote-merge'), 'the merge wait');
    assert.deepEqual(await offered(), ['wait_checks', 'wait_remote_review']);
    await m.click(document.querySelector('[data-insert-kind="wait_checks"]'));
    await m.until(() => !!card('wait-checks'), 'the checks wait');
    assert.deepEqual(allCards().slice(3), ['open-pr', 'wait-checks', 'wait-remote-merge'], 'each at its place');

    const inspector = () => document.querySelector('[data-pipeline-inspector="wait-checks"]')!;
    assert.equal((inspector().querySelector('[data-onfail]') as HTMLSelectElement).value, 'ask', 'a person by default');
    await type(m, inspector().querySelector('[data-onfail]'), 'repair');
    await m.until(() => inspector().querySelector('[data-proof="checks_green"]')?.getAttribute('data-otherwise') === 'repair', 'repair');
    assert.ok(!document.querySelector('[data-remote-writes]'), 'shown on the pull request step only');
    assert.ok(!inspector().querySelector('[data-edit-publication-approval]'), 'a wait step never waits for a person');

    // The pull request may wait for a person before anything is pushed.
    await m.click(card('open-pr'));
    const pr = () => document.querySelector('[data-pipeline-inspector="open-pr"]')!;
    assert.ok(!pr().querySelector('[data-proof="approved_by_human"]'));
    await m.click(pr().querySelector('[data-edit-publication-approval] input'));
    await m.until(() => !!pr().querySelector('[data-proof="approved_by_human"]'), 'the approval line');
    assert.match(pr().querySelector('[data-proof="approved_by_human"]')?.textContent ?? '', /approved by you before anything is pushed.*nothing is pushed/);

    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => asked.length === 1, 'the question');
    assert.equal(asked[0], 'This pipeline pushes and opens pull requests on GitHub');
    assert.equal(patches(m).length, 0, 'not allowed, not saved');
    answer = true;
    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => patches(m).length === 1, 'the PATCH');
    const body = patches(m)[0]!.body as { steps: KanbanPipelineView['steps'] } & Record<string, unknown>;
    assert.equal('remoteWrites' in body, false, 'who allowed it is the daemon\'s to record');
    assert.deepEqual(body.steps.slice(3).map((s) => [s.kind, s.scope, s.createdBy, s.role ?? null, s.onFail ?? null]), [
      ['open_pr', 'job', 'pilot', 'merge', null], ['wait_checks', 'job', 'daemon', null, 'repair'], ['wait_remote_merge', 'job', 'daemon', null, null],
    ]);
    assert.deepEqual(body.steps[3]!.proof, [{ id: 'approved_by_human' }]);
    await m.until(() => !document.querySelector('[data-unsaved-dot]'), 'saved');
  } finally {
    answerConfirmsForTests(null);
    await m.unmount();
  }
});

const EXTENSIONS = {
  kinds: [{
    kind: 'acme-notes:post_summary', plugin_id: 'acme-notes', plugin_version: '1.2.0', label: 'Post a summary',
    description: 'Posts what the job did to the notification center.', scope: 'job',
    config_fields: {
      title: { type: 'text', label: 'Title', required: true },
      tone: { type: 'enum', values: ['short', 'long'], required: false },
      tags: { type: 'list', required: false },
    },
    output_fields: { posted: { type: 'boolean', required: true } },
    proofs: [{ id: 'acme-notes:is_true', field: 'posted' }], writes_remote: false,
  }],
  proofs: [{
    proof: 'acme-notes:is_true', plugin_id: 'acme-notes', plugin_version: '1.2.0', label: 'Is true', description: null,
    field_type: 'boolean', settings_fields: {},
  }],
};

test('the "+" after the stack lists the plugin kinds by label; the inspector draws their settings from the declared fields', async () => {
  const m = await mount([], {
    can: true,
    respond: ({ url, method, body }) => {
      if (url === '/api/ui/kanban/pipeline-extensions') return Response.json(EXTENSIONS);
      if (url === '/api/ui/kanban/pipelines/review-twice' && method === 'PATCH') {
        return Response.json({ pipeline: { ...userPipeline(), ...(body as object), version: 3 } });
      }
      return undefined;
    },
  });
  try {
    await openUserPipeline(m);
    await m.until(() => m.requests.includes('/api/ui/kanban/pipeline-extensions'), 'the extensions read');
    await m.click(document.querySelector('[data-insert-github]'));
    await m.until(() => !!document.querySelector('[data-insert-plugin-kind]'), 'the plugin kinds');
    const plugin = document.querySelector('[data-insert-plugin-kind="acme-notes:post_summary"]')!;
    assert.match(plugin.textContent ?? '', /Post a summary.*Posts what the job did/);
    // The forge steps are offered beside it while the pipeline has neither.
    assert.ok(document.querySelector('[data-insert-kind="open_pr"]'));
    await m.click(plugin);
    await m.until(() => !!card('post-summary'), 'the plugin step');
    assert.equal(card('post-summary')?.getAttribute('data-step-kind'), 'acme-notes:post_summary');
    assert.match(card('post-summary')?.textContent ?? '', /Run by the daemon: Post a summary/);

    const inspector = () => document.querySelector('[data-pipeline-inspector="post-summary"]')!;
    assert.match(inspector().textContent ?? '', /Post a summary, from the plugin acme-notes/);
    assert.ok(!inspector().querySelector('[data-edit-agent]'), 'no agent, model or instructions');
    // Settings from the closed vocabulary: a text input, a select of the enum's values, a list area.
    assert.equal(inspector().querySelector('input[data-plugin-config="title"]')?.tagName, 'INPUT');
    const tone = inspector().querySelector('select[data-plugin-config="tone"]') as HTMLSelectElement;
    assert.deepEqual(Array.from(tone.options).map((o) => o.value), ['', 'short', 'long']);
    assert.equal(inspector().querySelector('[data-plugin-config="tags"]')?.tagName, 'TEXTAREA');
    assert.match(inspector().querySelector('[data-proof="acme-notes:is_true"]')?.textContent ?? '', /Is true holds on posted/);
    await type(m, inspector().querySelector('input[data-plugin-config="title"]'), 'Weekly');
    await type(m, tone, 'short');

    // Once a plugin step is there, the forge steps are not offered (the daemon refuses the mix).
    await m.click(document.querySelector('[data-insert-github]'));
    await m.until(() => !!document.querySelector('[data-insert-plugin-kind]'), 'the menu again');
    assert.ok(!document.querySelector('[data-insert-kind="open_pr"]'));

    await m.click(document.querySelector('[data-pipeline-save]'));
    await m.until(() => patches(m).length === 1, 'the PATCH');
    const sent = (patches(m)[0]!.body as { steps: KanbanPipelineView['steps'] }).steps.at(-1)!;
    assert.deepEqual(
      { kind: sent.kind, scope: sent.scope, createdBy: sent.createdBy, role: sent.role, config: sent.config, output: sent.output, proof: sent.proof },
      {
        kind: 'acme-notes:post_summary', scope: 'job', createdBy: 'daemon', role: undefined, config: { title: 'Weekly', tone: 'short' },
        output: { posted: { type: 'boolean', required: true } }, proof: [{ id: 'acme-notes:is_true', field: 'posted' }],
      },
    );
  } finally {
    await m.unmount();
  }
});

test('a plugin step whose plugin is gone says the job waits, and is still shown read-only', async () => {
  const withPlugin = (): KanbanPipelineView => ({
    ...userPipeline(),
    steps: [...userPipeline().steps, {
      ...step('summary', 'acme-notes:post_summary', { scope: 'job', role: undefined }), config: { title: 'Weekly' },
      output: { posted: { type: 'boolean', required: true } },
    }],
    plugins: { 'acme-notes:post_summary': { plugin: 'acme-notes', version: '1.0.0' } },
  });
  // Set once mounted: the daemon's built-ins come back from `mount`.
  let builtins: unknown[] = [];
  const m = await mount([], {
    can: true,
    respond: ({ url }) => {
      if (url === '/api/ui/kanban/pipeline-extensions') return Response.json({ kinds: [], proofs: [] });
      if (url === '/api/ui/kanban/pipelines') return Response.json({ pipelines: [...builtins, withPlugin()] });
      return undefined;
    },
  });
  builtins = m.builtins;
  try {
    await openUserPipeline(m);
    await m.click(card('summary'));
    const inspector = document.querySelector('[data-pipeline-inspector="summary"]')!;
    assert.match(inspector.querySelector('[data-plugin-missing]')?.textContent ?? '', /The plugin acme-notes does not provide this step now.*never runs a built-in step instead/);
    assert.match(inspector.querySelector('[data-plugin-setting="title"]')?.closest('div')?.textContent ?? '', /Weekly/);
    assert.match(card('summary')?.textContent ?? '', /No plugin provides this step now/);
  } finally {
    await m.unmount();
  }
});

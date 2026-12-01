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
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

async function mount(plugins: unknown[] = [], options: { renameBuiltins?: boolean } = {}) {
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
    'MutationObserver', 'CustomEvent', 'Event', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'FocusEvent', 'DocumentFragment'] as const) {
    install(key, (dom.window as unknown as Record<string, unknown>)[key]);
  }
  install('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  install('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
  install('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const requests: string[] = [];
  install('fetch', async (input: string) => {
    const url = String(input);
    requests.push(url);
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

  const root = createRoot(document.getElementById('root')!);
  const render = async () => {
    await React.act(async () => { root.render(React.createElement(PipelineEditorHost)); });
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
  return { React, slots, loader, context, UI_KIT, render, until, click, occupants, registerProduct, unmount, requests, builtins, behaviours };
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
    assert.equal(document.querySelector('[data-part-stack] [data-step-card="group-merge"]'), null);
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
    assert.equal(inspector.querySelector('textarea, input'), null, 'nothing to edit');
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
    assert.equal(inspector.querySelector('[data-then="loop"]'), null);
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
    assert.equal(inspector.querySelector('[data-then="fail"], [data-then="loop"]'), null);

    // A merge without a real sha is blocked by the merge's own guard.
    await m.click(document.querySelector('[data-pipeline-item="full"]'));
    await m.until(() => !!document.querySelector('[data-pipeline-canvas="full"]'), 'full again');
    await m.click(card('merge'));
    await m.until(() => !!document.querySelector('[data-pipeline-inspector="merge"]'), 'the merge in the inspector');
    const merge = document.querySelector('[data-pipeline-inspector="merge"] [data-proof]')!;
    assert.equal(merge.getAttribute('data-otherwise'), 'block');
    assert.ok(merge.textContent?.includes('Otherwise: the task is blocked'));
    assert.equal(merge.querySelector('[data-unreadable]'), null);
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
    assert.equal(document.querySelector('[data-pipeline-canvas]'), null, 'the product editor is not painted under it');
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

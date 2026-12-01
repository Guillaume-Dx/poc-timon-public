import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { loadRequestScope } from './next-request-scope-test';

(globalThis as unknown as { AsyncLocalStorage: unknown }).AsyncLocalStorage = AsyncLocalStorage;

type Call = { url: string; init: RequestInit };

async function routes() {
  return {
    list: await import('../app/api/ui/kanban/pipelines/route'),
    one: await import('../app/api/ui/kanban/pipelines/[id]/route'),
    duplicate: await import('../app/api/ui/kanban/pipelines/[id]/duplicate/route'),
  };
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

/**
 * The Kanban pipelines proxy: each verb reaches its daemon route, the id is
 * encoded, and only the session cookie crosses — never a bearer the browser
 * sent, never the daemon token.
 */
test('kanban pipelines: every verb reaches its daemon route with the session cookie only', async (ctx) => {
  const requestAsyncStorage = await loadRequestScope();
  const { list, one, duplicate } = await routes();
  const calls: Call[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({ ok: true });
  });
  const store = {
    headers: new Headers({ authorization: 'Bearer untrusted' }),
    cookies: { get: (name: string) => (name === 'timon_session' ? { value: 'session' } : undefined) },
  } as never;
  await requestAsyncStorage.run(store, async () => {
    await list.GET();
    await list.POST(new Request('http://localhost/', { method: 'POST', body: JSON.stringify({ name: 'Mine', steps: [] }) }));
    await one.GET(new Request('http://localhost/'), params('full'));
    await one.PATCH(new Request('http://localhost/', { method: 'PATCH', body: JSON.stringify({ name: 'Renamed', version: 2 }) }), params('mine'));
    await one.DELETE(new Request('http://localhost/'), params('../x'));
    await duplicate.POST(new Request('http://localhost/', { method: 'POST', body: JSON.stringify({ name: 'Copy' }) }), params('code-group'));
  });
  assert.deepEqual(calls.map((c) => [c.init.method, new URL(c.url).pathname]), [
    ['GET', '/api/kanban/pipelines'],
    ['POST', '/api/kanban/pipelines'],
    ['GET', '/api/kanban/pipelines/full'],
    ['PATCH', '/api/kanban/pipelines/mine'],
    ['DELETE', '/api/kanban/pipelines/..%2Fx'],
    ['POST', '/api/kanban/pipelines/code-group/duplicate'],
  ]);
  assert.deepEqual(JSON.parse(String(calls[3]!.init.body)), { name: 'Renamed', version: 2 });
  for (const call of calls) {
    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers.cookie, 'timon_session=session');
    assert.equal(headers.authorization, undefined, 'no bearer crosses the proxy');
  }
});

test('kanban pipelines: an anonymous request carries no identity, so the daemon refuses it', async (ctx) => {
  const requestAsyncStorage = await loadRequestScope();
  const { list } = await routes();
  const calls: Call[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  });
  const store = { headers: new Headers(), cookies: { get: () => undefined } } as never;
  const res = await requestAsyncStorage.run(store, () => list.GET());
  assert.equal(res.status, 401);
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.cookie, undefined);
  assert.equal(headers.authorization, undefined);
});

test('kanban pipelines: a malformed JSON body is refused with 400 and never forwarded; an empty one means defaults', async (ctx) => {
  const requestAsyncStorage = await loadRequestScope();
  const { list, one, duplicate } = await routes();
  const calls: Call[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({ ok: true });
  });
  const store = {
    headers: new Headers(),
    cookies: { get: (name: string) => (name === 'timon_session' ? { value: 'session' } : undefined) },
  } as never;
  const garbled = () => new Request('http://localhost/', { method: 'POST', body: '{"name": "sk_sentinel' });
  await requestAsyncStorage.run(store, async () => {
    for (const res of [
      await duplicate.POST(garbled(), params('full')),
      await list.POST(garbled()),
      await one.PATCH(new Request('http://localhost/', { method: 'PATCH', body: '{oops' }), params('mine')),
    ]) {
      assert.equal(res.status, 400);
      const text = await res.text();
      assert.ok(!text.includes('sk_sentinel'), 'the refusal never repeats the body');
    }
    assert.equal(calls.length, 0, 'nothing reaches the daemon');
    await duplicate.POST(new Request('http://localhost/', { method: 'POST' }), params('full'));
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {});
});

test('pipeline extensions: the proxy reaches the daemon route with the session cookie only', async (ctx) => {
  const requestAsyncStorage = await loadRequestScope();
  const extensions = await import('../app/api/ui/kanban/pipeline-extensions/route');
  const calls: Call[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({ kinds: [], proofs: [] });
  });
  const store = {
    headers: new Headers({ authorization: 'Bearer untrusted' }),
    cookies: { get: (name: string) => (name === 'timon_session' ? { value: 'session' } : undefined) },
  } as never;
  await requestAsyncStorage.run(store, () => extensions.GET());
  assert.deepEqual(calls.map((c) => [c.init.method, new URL(c.url).pathname]), [['GET', '/api/kanban/pipeline-extensions']]);
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.cookie, 'timon_session=session');
  assert.equal(headers.authorization, undefined, 'no bearer crosses the proxy');
});

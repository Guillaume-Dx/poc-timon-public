import { missionRoots } from './mission-rail-groups';

/**
 * The rows of the Missions page, nested the way the Missions widget nests them
 * grouped by orchestrator (`mission-rail-groups.ts`): each mission climbs its
 * parent chain to its highest known ancestor and lands one level under it.
 *
 * `rows` are the rows the filters keep, already sorted; a group takes the place
 * of its first row. `context` are missions known but not drawn for themselves:
 * the page's rows the filters left out, and the ancestors the daemon returned
 * beside the page (`?ancestors=1`). They let a chain climb and head a group,
 * marked `context`, but never form a row without a child under them.
 */

export type NestableRow = { fullId: string; parentId: string | null };

export type NestedRow<R> = { row: R; child: boolean; context: boolean };

export function nestMissionRows<R extends NestableRow>(rows: readonly R[], context: readonly R[]): NestedRow<R>[] {
  const byId = new Map<string, R>();
  for (const r of context) byId.set(r.fullId, r);
  for (const r of rows) byId.set(r.fullId, r);
  const drawn = new Set(rows.map((r) => r.fullId));
  const roots = missionRoots([...byId.values()].map((r) => ({ id: r.fullId, parent_mission_id: r.parentId })));

  const order: string[] = [];
  const childrenOf = new Map<string, R[]>();
  for (const r of rows) {
    const root = roots.get(r.fullId) ?? r.fullId;
    if (!childrenOf.has(root)) {
      childrenOf.set(root, []);
      order.push(root);
    }
    if (root !== r.fullId) childrenOf.get(root)!.push(r);
  }

  const out: NestedRow<R>[] = [];
  for (const root of order) {
    out.push({ row: byId.get(root)!, child: false, context: !drawn.has(root) });
    for (const row of childrenOf.get(root)!) out.push({ row, child: true, context: false });
  }
  return out;
}

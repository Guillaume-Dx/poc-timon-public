/**
 * What code outside the widget host may ask of it: which widgets are on
 * screen, and bringing one tab of a stack to the front.
 *
 * A module-level handle rather than a context, like `island-bus`: the caller
 * (`openChat`, called from a plugin's click handler) sits in no particular
 * React tree, and a stacked widget behind its front tab is not mounted, so the
 * widget itself cannot answer. The host is the only one that knows both.
 */

export type WidgetHostReach = {
  /** Ids of the widgets placed in a zone on screen, zone by zone, in rank order. */
  shown(): readonly string[];
  /** Brings `id`'s tab to the front of its stack, saved like a click on the tab. */
  bringToFront(id: string): void;
};

let current: WidgetHostReach | null = null;

/** Called by the mounted `WidgetHost`. Returns the disposer. */
export function announceWidgetHost(reach: WidgetHostReach): () => void {
  current = reach;
  return () => {
    if (current === reach) current = null;
  };
}

/** The mounted host, or `null` when no page shows widgets. */
export function widgetHostReach(): WidgetHostReach | null {
  return current;
}

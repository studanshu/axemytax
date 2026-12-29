/**
 * SPA navigation guard decisions (B1). beforeunload only covers tab close;
 * in-app links, hash changes and Back must consult the same unsaved-work
 * predicate. Pure helpers so the decision table is unit-tested; DraftEditor
 * wires them to click/popstate/hashchange listeners.
 */

/** True when following this anchor would leave the current draft URL. */
export function anchorLeavesDraft(
  currentHref: string,
  anchor: { href: string; target?: string; download?: boolean },
): boolean {
  if (anchor.download || (anchor.target && anchor.target !== "_self")) return false;
  let current: URL;
  let target: URL;
  try {
    current = new URL(currentHref);
    target = new URL(anchor.href, currentHref);
  } catch {
    return false;
  }
  if (target.origin !== current.origin) return true;
  return target.pathname !== current.pathname ||
    target.search !== current.search ||
    target.hash !== current.hash;
}

export function shouldBlockNavigation(unsaved: boolean, leaves: boolean): boolean {
  return unsaved && leaves;
}

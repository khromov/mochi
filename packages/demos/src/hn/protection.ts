export function isHnRequest({ kind, route, params }: { kind: string; route: string | null; params: Record<string, string> }): boolean {
  if (kind === 'island') {
    // Every island shares one route, the admin demo's included, so the island's name decides.
    return params.componentName?.startsWith('HN') ?? true;
  }
  return route === '/hn' || (route?.startsWith('/hn/') ?? false);
}

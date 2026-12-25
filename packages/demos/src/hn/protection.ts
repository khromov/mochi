import type { BunRequest } from 'bun';

export function isHnRequest({ kind, route, request }: { kind: string; route: string | null; request: Request }): boolean {
  if (kind === 'island') {
    // Every island shares one route, the admin demo's included, so the matched name decides.
    return (request as BunRequest<'/_mochi/island/:componentName'>).params.componentName.startsWith('HN');
  }
  return route === '/hn' || (route?.startsWith('/hn/') ?? false);
}

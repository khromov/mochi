type ProtectedRequest = { kind: 'island'; params: { componentName: string } } | { kind: 'page' | 'api' | 'ws' | 'sse' | 'file' | 'fallback'; route: string | null };

export function isHnRequest(request: ProtectedRequest): boolean {
  if (request.kind === 'island') {
    // Every island shares one route, the admin demo's included, so the island's name decides.
    return request.params.componentName.startsWith('HN');
  }
  return request.route === '/hn' || !!request.route?.startsWith('/hn/');
}

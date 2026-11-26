import { RenderMode, ServerRoute } from '@angular/ssr';

export const serverRoutes: ServerRoute[] = [
  {
    path: '**',
    headers: { 'Cache-Control': 'private, no-store' },
    renderMode: RenderMode.Server,
  },
];

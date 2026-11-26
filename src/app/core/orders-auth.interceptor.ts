import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, EMPTY, filter, switchMap, takeUntil, throwError } from 'rxjs';
import { AuthService } from './auth.service';

export const ordersAuthInterceptor: HttpInterceptorFn = (req, next) => {
  if (!/^\/api\/orders(?:[/?]|$)/.test(req.url)) return next(req);
  const auth = inject(AuthService);
  const owner = auth.user();
  const generation = auth.generation;
  if (!owner) return EMPTY;
  const owned = req.clone({
    setHeaders: { 'X-Expected-Order-Owner': String(owner.id) },
  });
  const request =
    req.method === 'POST'
      ? auth
          .csrf(owner.id)
          .pipe(switchMap((token) => next(owned.clone({ setHeaders: { 'X-CSRF-Token': token } }))))
      : next(owned);
  return request.pipe(
    takeUntil(auth.changes),
    filter(() => auth.isCurrent(generation)),
    catchError((err: unknown) => {
      if (!auth.isCurrent(generation)) return EMPTY;
      if (err instanceof HttpErrorResponse && err.status === 401) {
        auth.expire(generation);
        return EMPTY;
      }
      if (err instanceof HttpErrorResponse && err.status === 403) auth.invalidateCsrf(generation);
      return throwError(() => err);
    }),
  );
};

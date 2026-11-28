import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { isPlatformBrowser } from '@angular/common';
import {
  DestroyRef,
  DOCUMENT,
  inject,
  Injectable,
  makeStateKey,
  PLATFORM_ID,
  signal,
  TransferState,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  catchError,
  defer,
  EMPTY,
  filter,
  finalize,
  map,
  Observable,
  of,
  shareReplay,
  Subject,
  switchMap,
  takeUntil,
  throwError,
} from 'rxjs';

import {
  base,
  options,
  privateOrdersStateName,
  readSession,
  type Session,
  type User,
} from './auth-session';

export const authStateKey = makeStateKey<Session | 'unavailable' | null>('auth-session');
const sessionChanged = { type: 'session-changed' } as const;

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly document = inject(DOCUMENT);
  private readonly transfer = inject(TransferState);
  private readonly current = signal<User | null>(null);
  private readonly changed = new Subject<void>();
  private readonly verification = new Subject<void>();
  private activeVerification?: object;
  private readonly destroyRef = inject(DestroyRef);
  private timer?: ReturnType<typeof setTimeout>;
  private token?: Observable<string>;
  private channel?: BroadcastChannel;
  private deadline = 0;
  private contextGeneration = 0;
  private authMutations = 0;
  private reestablishAfterMutation?: number;
  private resumePending = false;
  private resumeAfterMutation?: () => void;
  readonly user = this.current.asReadonly();
  readonly changes = this.changed.asObservable();
  readonly unavailable = signal(false);

  get generation(): number {
    return this.contextGeneration;
  }

  isCurrent(generation: number): boolean {
    return generation === this.contextGeneration;
  }

  constructor() {
    if (this.browser) this.connectTabs();
    this.destroyRef.onDestroy(() => {
      clearTimeout(this.timer);
      this.verification.complete();
      this.changed.complete();
    });
  }

  initialize(): Observable<void> {
    return defer(() => {
      if (this.browser && this.transfer.hasKey(authStateKey)) {
        const initial = this.transfer.get(authStateKey, null);
        this.transfer.remove(authStateKey);
        const navigation = performance.getEntriesByType('navigation')[0] as
          PerformanceNavigationTiming | undefined;
        const elapsed = performance.now() - (navigation?.responseStart ?? 0);
        this.unavailable.set(initial === 'unavailable');
        this.replace(
          initial && initial !== 'unavailable'
            ? { ...initial, remainingMs: initial.remainingMs - elapsed }
            : null,
          true,
        );
        return of(undefined);
      }
      // An explicit retry also supersedes any earlier session check.
      this.replace(null);
      return this.verifySession();
    });
  }

  login(login: string, password: string): Observable<void> {
    return defer(() => {
      // An explicit login starts a new context, even for the same account.
      ++this.authMutations;
      this.verification.next();
      this.replace(null);
      return this.acceptInContext(
        this.fetchCsrf().pipe(
          switchMap(({ token }) =>
            this.http.post<User>(
              base + 'login',
              { login, password },
              {
                ...options,
                observe: 'response',
                headers: { 'X-CSRF-Token': token },
              },
            ),
          ),
        ),
        (response) => {
          const session = readSession(response);
          if (session.user.login !== login) throw new Error('Unexpected account in login response');
          this.unavailable.set(false);
          this.replace(session);
          this.broadcast();
        },
      ).pipe(finalize(() => this.finishMutation()));
    });
  }

  logout(): Observable<void> {
    return defer(() => {
      const owner = this.user()?.id;
      if (owner === undefined) return of(undefined);
      ++this.authMutations;
      // A late /me must not replace the account and cancel this logout.
      this.verification.next();
      return this.acceptInContext(
        this.fetchCsrf().pipe(
          switchMap(({ token, userId }) =>
            userId === owner
              ? this.http.post<void>(base + 'logout', null, {
                  ...options,
                  headers: {
                    'X-CSRF-Token': token,
                    'X-Expected-Session-Owner': String(owner),
                  },
                })
              : of(undefined),
          ),
          catchError((err: unknown) =>
            err instanceof HttpErrorResponse && err.status === 401
              ? of(undefined)
              : throwError(() => err),
          ),
        ),
        () => this.expire(),
      ).pipe(finalize(() => this.finishMutation()));
    });
  }

  csrf(owner: number): Observable<string> {
    const generation = this.generation;
    return defer(() => {
      if (!this.isCurrent(generation) || this.user()?.id !== owner) return EMPTY;
      const token = (this.token ??= this.fetchCsrf().pipe(
        takeUntil(this.changed),
        takeUntilDestroyed(this.destroyRef),
        filter(() => this.isCurrent(generation)),
        switchMap((result) => {
          if (result.userId !== owner) {
            this.expire(generation);
            return EMPTY;
          }
          return of(result.token);
        }),
        shareReplay({ bufferSize: 1, refCount: true }),
      ));
      // A retained Observable must not replay an earlier session's cached token.
      return token.pipe(
        takeUntil(this.changed),
        filter(() => this.isCurrent(generation) && this.user()?.id === owner),
      );
    });
  }

  expire(generation = this.generation): void {
    if (!this.isCurrent(generation)) return;
    this.unavailable.set(false);
    this.replace(null);
    this.broadcast();
  }

  invalidateCsrf(generation = this.generation): void {
    if (this.isCurrent(generation)) this.token = undefined;
  }

  // Socket authentication rejection requires a new authoritative identity and token.
  reestablish(): Observable<void> {
    return defer(() => {
      // Logout revokes the socket before its HTTP response arrives. Let the
      // caller settle and broadcast its own result before checking that session.
      if (this.authMutations) {
        this.reestablishAfterMutation = this.generation;
        return EMPTY;
      }
      this.replace(null);
      return this.verifySession();
    });
  }

  private fetchCsrf(): Observable<{ token: string; userId: number | null }> {
    return this.http.get<{ token: string; userId: number | null }>(base + 'csrf', options);
  }

  private verifySession(preserveAccount = false): Observable<void> {
    return defer(() => {
      // Focus and visibility events can arrive in separate browser tasks.
      // A passive resume can use the check already in progress.
      if (preserveAccount && this.activeVerification) return EMPTY;
      this.verification.next();
      const active = {};
      this.activeVerification = active;
      return this.acceptInContext(
        this.http.get<User>(base + 'me', { ...options, observe: 'response' }).pipe(
          map(readSession),
          catchError((err: unknown) =>
            of(
              err instanceof HttpErrorResponse && err.status === 401
                ? null
                : ('unavailable' as const),
            ),
          ),
        ),
        (result) => {
          this.unavailable.set(result === 'unavailable');
          const session = result === 'unavailable' ? null : result;
          const owner = this.user();
          if (
            preserveAccount &&
            session &&
            session.user.id === owner?.id &&
            session.user.login === owner.login
          ) {
            // Keep the button and dashboard alive through focus checks. The
            // cookie may have rotated for the same account, so refresh CSRF too.
            this.token = undefined;
            this.updateExpiry(session);
          } else {
            this.replace(session);
          }
          if (!this.browser) {
            this.transfer.onSerialize(authStateKey, () => {
              const user = this.user();
              if (user)
                return { user, remainingMs: Math.max(0, this.deadline - performance.now()) };
              return this.unavailable() ? 'unavailable' : null;
            });
          }
        },
      ).pipe(
        takeUntil(this.verification),
        finalize(() => {
          if (this.activeVerification === active) this.activeVerification = undefined;
        }),
      );
    });
  }

  // Cancel work on external context changes. A request may replace its own context
  // while delivering its result; that replacement must not cancel its own observer.
  private acceptInContext<T>(request: Observable<T>, accept: (value: T) => void): Observable<void> {
    return defer(() => {
      const generation = this.generation;
      let accepting = false;
      return request.pipe(
        takeUntil(this.changed.pipe(filter(() => !accepting))),
        takeUntilDestroyed(this.destroyRef),
        filter(() => this.isCurrent(generation)),
        map((value) => {
          accepting = true;
          try {
            accept(value);
          } finally {
            accepting = false;
          }
        }),
      );
    });
  }

  private connectTabs(): void {
    const window = this.document.defaultView;
    if (!window) return;
    const revalidate = (invalidate = true) => {
      // Cross-tab hints invalidate the private context immediately. A focus
      // check preserves the view while verifying whether the account changed.
      this.resumePending = false;
      if (invalidate) this.replace(null);
      this.verifySession(!invalidate).subscribe();
    };
    const message = ({ data }: MessageEvent<unknown>) => {
      if (
        data !== null &&
        typeof data === 'object' &&
        Object.keys(data).length === 1 &&
        'type' in data &&
        data.type === sessionChanged.type
      )
        revalidate();
    };
    let resumeScheduled = false;
    let resumeHandled = false;
    let activation = 0;
    const suspend = () => {
      ++activation;
      resumeScheduled = false;
      resumeHandled = false;
    };
    const resume = () => {
      if (this.document.visibilityState !== 'visible' || resumeScheduled || resumeHandled) return;
      if (this.authMutations) {
        this.resumePending = true;
        return;
      }
      resumeScheduled = true;
      const scheduledActivation = activation;
      queueMicrotask(() => {
        if (scheduledActivation !== activation) return;
        resumeScheduled = false;
        if (this.destroyRef.destroyed || this.document.visibilityState !== 'visible') return;
        if (this.authMutations) this.resumePending = true;
        else {
          // Keep companion events coalesced even if /me finishes before focus.
          resumeHandled = true;
          revalidate(false);
        }
      });
    };
    const visibility = () => {
      if (this.document.visibilityState === 'visible') resume();
      else suspend();
    };
    this.resumeAfterMutation = resume;
    const pageshow = (event: PageTransitionEvent) => {
      if (event.persisted) resume();
    };
    try {
      if (typeof window.BroadcastChannel === 'function') {
        this.channel = new window.BroadcastChannel('trading-orders-auth');
        this.channel.addEventListener('message', message);
      }
    } catch {
      // Session HTTP handling and resume checks also work without this optional API.
      this.channel = undefined;
    }
    window.addEventListener('blur', suspend);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', pageshow);
    this.document.addEventListener('visibilitychange', visibility);
    this.destroyRef.onDestroy(() => {
      this.channel?.removeEventListener('message', message);
      this.channel?.close();
      window.removeEventListener('blur', suspend);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', pageshow);
      this.document.removeEventListener('visibilitychange', visibility);
    });
  }

  private finishMutation(): void {
    --this.authMutations;
    if (!this.authMutations && !this.destroyRef.destroyed) {
      const generation = this.reestablishAfterMutation;
      this.reestablishAfterMutation = undefined;
      // A successful login/logout already established a new context. A failed
      // mutation can still have committed, so verify only the unchanged context.
      if (generation !== undefined && this.isCurrent(generation))
        this.reestablish().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
    }
    if (!this.authMutations && this.resumePending && !this.destroyRef.destroyed) {
      this.resumePending = false;
      this.resumeAfterMutation?.();
    }
  }

  private broadcast(): void {
    try {
      this.channel?.postMessage(sessionChanged);
    } catch {
      // A channel failure must never change the outcome of a session HTTP request.
    }
  }

  private replace(session: Session | null, hydrating = false): void {
    if (this.browser && !hydrating) {
      this.transfer.remove(authStateKey);
      this.transfer.remove(makeStateKey<unknown>(privateOrdersStateName));
    }
    ++this.contextGeneration;
    this.token = undefined;
    this.current.set(session?.user ?? null);
    this.changed.next();
    this.updateExpiry(session);
  }

  private updateExpiry(session: Session | null): void {
    clearTimeout(this.timer);
    if (session) this.deadline = performance.now() + session.remainingMs;
    if (this.browser && session) {
      const generation = this.generation;
      const schedule = () => {
        const delay = Math.max(0, Math.min(this.deadline - performance.now(), 2_147_483_647));
        this.timer = setTimeout(() => {
          if (performance.now() >= this.deadline) this.expire(generation);
          else schedule();
        }, delay);
      };
      schedule();
    }
  }
}

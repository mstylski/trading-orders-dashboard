import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { finalize } from 'rxjs';
import { AuthService } from './core/auth.service';
import { OrdersPage } from './features/orders/orders-page';
import { ThemeSwitcher } from './shared/ui/theme-switcher/theme-switcher';

@Component({
  selector: 'app-root',
  imports: [OrdersPage, ThemeSwitcher],
  templateUrl: './app.html',
  styleUrl: './app.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  protected readonly auth = inject(AuthService);
  protected readonly busy = signal(false);
  protected readonly loginError = signal('');
  protected readonly logoutError = signal('');

  protected login(event: SubmitEvent, login: string, field: HTMLInputElement): void {
    event.preventDefault();
    if (this.busy()) return;
    this.busy.set(true);
    this.loginError.set('');
    this.logoutError.set('');
    this.auth
      .login(login, field.value)
      .pipe(finalize(() => this.busy.set(false)))
      .subscribe({
        error: (err: unknown) => {
          field.value = '';
          this.loginError.set(
            err instanceof HttpErrorResponse && err.status === 401
              ? 'Nieprawidłowy login lub hasło.'
              : err instanceof HttpErrorResponse && err.status === 429
                ? 'Zbyt wiele prób logowania. Spróbuj później.'
                : 'Nie udało się zalogować. Spróbuj ponownie.',
          );
        },
      });
  }

  protected logout(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.loginError.set('');
    this.logoutError.set('');
    this.auth
      .logout()
      .pipe(finalize(() => this.busy.set(false)))
      .subscribe({
        error: () => this.logoutError.set('Nie udało się wylogować. Spróbuj ponownie.'),
      });
  }
}

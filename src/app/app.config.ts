import {
  ApplicationConfig,
  inject,
  LOCALE_ID,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
} from '@angular/core';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { registerLocaleData } from '@angular/common';
import localePl from '@angular/common/locales/pl';
import { provideClientHydration, withHttpTransferCacheOptions } from '@angular/platform-browser';
import { ORDERS_DATA_CONFIG, ordersDataConfig } from './features/orders/data/orders-data.config';

import { ordersAuthInterceptor } from './core/orders-auth.interceptor';
import { AuthService } from './core/auth.service';

registerLocaleData(localePl);

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(withInterceptors([ordersAuthInterceptor])),
    provideAppInitializer(() => inject(AuthService).initialize()),
    { provide: LOCALE_ID, useValue: 'pl' },
    provideClientHydration(
      withHttpTransferCacheOptions({
        filter: (req) =>
          req.method === 'GET' && ['/api/instruments', '/api/contract-types'].includes(req.url),
      }),
    ),
    { provide: ORDERS_DATA_CONFIG, useValue: ordersDataConfig },
  ],
};

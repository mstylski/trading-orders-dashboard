import 'dotenv/config';

export function positiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid ' + name);
  return value;
}

export function authConfig() {
  const secret = process.env['SESSION_SECRET'];
  if (!secret || Buffer.byteLength(secret.trim()) < 32)
    throw new Error('Set SESSION_SECRET to at least 32 random bytes.');
  const production = process.env['NODE_ENV'] === 'production';
  const configuredOrigins = process.env['APP_ORIGINS'];
  if (production && !configuredOrigins) throw new Error('Set APP_ORIGINS for production.');
  const origins = (configuredOrigins ?? 'http://localhost:4200,http://localhost:4000')
    .split(',')
    .map((entry) => {
      const origin = entry.trim();
      const url = URL.parse(origin);
      if (!url || !['http:', 'https:'].includes(url.protocol) || origin !== url.origin)
        throw new Error('Invalid APP_ORIGINS');
      return origin;
    });
  const secure = origins.some((origin) => origin.startsWith('https://'));
  if (secure && origins.some((origin) => origin.startsWith('http://')))
    throw new Error('Use a single cookie security mode in APP_ORIGINS.');
  if (production && !secure) throw new Error('APP_ORIGINS must use HTTPS in production.');
  const ttl = positiveInteger('SESSION_TTL_SECONDS', 3600);
  if (ttl > 31_536_000) throw new Error('Invalid SESSION_TTL_SECONDS');
  return {
    secret,
    origins: new Set(origins),
    secure,
    ttl,
  };
}

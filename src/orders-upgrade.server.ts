import type { IncomingMessage } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import proxyaddr from 'proxy-addr';
import { apiOrigin, edgeTrustedProxies } from './api-origin.server';
import { requestId } from '../api/contracts/observability.server';

const trust = edgeTrustedProxies
  ? proxyaddr.compile(edgeTrustedProxies.split(',').map((address) => address.trim()))
  : () => false;

// Keep the Engine.IO path intact. The HTTP /api proxy strips /api only for REST.
export function proxyOrdersUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  if (req.url?.split('?')[0] !== '/api/orders-socket/') {
    socket.destroy();
    return;
  }
  const headers: Record<string, string | string[]> = {};
  for (const name of [
    'cookie',
    'origin',
    'upgrade',
    'connection',
    'sec-websocket-key',
    'sec-websocket-version',
    'sec-websocket-extensions',
    'sec-websocket-protocol',
  ]) {
    const value = req.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  // Upgrade requests bypass Express. Apply its trust policy explicitly and
  // replace incoming forwarding headers before passing the request to Nest.
  headers['x-forwarded-for'] = proxyaddr(req, trust);
  headers['x-request-id'] = requestId(req.headers['x-request-id']);
  const send = apiOrigin.startsWith('https:') ? httpsRequest : httpRequest;
  const upstream = send(apiOrigin, { path: req.url, method: 'GET', headers });
  let tunnel: Duplex | undefined;
  const close = () => {
    upstream.destroy();
    tunnel?.destroy();
    socket.destroy();
  };
  socket.on('error', close);
  socket.on('close', close);
  upstream.on('error', close);
  upstream.setTimeout(10_000, close);
  upstream.on('upgrade', (response, peer, upstreamHead) => {
    tunnel = peer;
    upstream.setTimeout(0);
    peer.on('error', close);
    peer.on('close', close);
    const responseHeaders = Object.entries(response.headers).flatMap(([name, value]) =>
      value === undefined ? [] : [name + ': ' + (Array.isArray(value) ? value.join(', ') : value)],
    );
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' + responseHeaders.join('\r\n') + '\r\n\r\n',
    );
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) peer.write(head);
    socket.pipe(peer).pipe(socket);
  });
  upstream.on('response', (response) => {
    // Refuse an unsuccessful upgrade without forwarding upstream diagnostics.
    response.resume();
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  upstream.end();
}

import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { BlockList, connect, isIP, Socket } from 'node:net';
import { networkInterfaces } from 'node:os';

export async function startBrowserProxy(): Promise<number> {
  const blocked = new BlockList();
  for (const [address, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ] as const) blocked.addSubnet(address, prefix);
  const server = createServer((_req, reply) => reply.writeHead(403).end());
  server.maxConnections = 256;
  server.on('connect', async (req, downstream, head) => {
    if (!(downstream instanceof Socket)) {
      downstream.destroy();
      return;
    }
    downstream.setTimeout(15_000, () => downstream.destroy());
    downstream.on('error', () => downstream.destroy());
    try {
      const url = new URL(`https://${req.url ?? ''}`);
      if (!url.hostname.includes('.') || isIP(url.hostname) || url.username || url.password ||
          url.pathname !== '/' || url.search || url.hash || url.port) throw new Error('invalid HTTPS proxy target');
      const { address } = await lookup(url.hostname, { family: 4 });
      const local = Object.values(networkInterfaces()).some(entries =>
        entries?.some(entry => entry.address === address));
      if (local || blocked.check(address)) throw new Error('private HTTPS proxy target');
      if (downstream.destroyed) return;
      const upstream = connect(443, address);
      upstream.setTimeout(60_000, () => upstream.destroy());
      downstream.once('close', () => upstream.destroy());
      upstream.on('error', () => downstream.destroy());
      upstream.once('close', () => downstream.destroy());
      upstream.once('connect', () => {
        downstream.setTimeout(60_000);
        downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        downstream.pipe(upstream).pipe(downstream);
      });
    } catch {
      downstream.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address !== 'string') resolve(address.port);
      else reject(new Error('browser egress proxy did not bind'));
    });
  });
}

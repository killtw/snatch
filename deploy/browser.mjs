import { chromium } from 'playwright-core';

const server = await chromium.launchServer({
  host: '0.0.0.0',
  port: 3001,
  wsPath: '/',
  args: [
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-quic',
  ],
});

process.once('SIGTERM', () => server.close());
process.once('SIGINT', () => server.close());

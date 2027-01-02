# Receive newsletters with Cloudflare Email Routing

1. Enable Cloudflare Email Routing for the inbound domain. Set the same domain in Snatch with `INBOUND_EMAIL_DOMAIN`.
2. Set `SNATCH_WEBHOOK_URL` in `wrangler.toml` to the HTTPS URL of Snatch's `/api/webhooks/email/cloudflare` endpoint. The URL must be reachable from Cloudflare and accept requests without a redirect or browser login.
3. Run `npm ci` and `npm run deploy` in this directory with Node.js 22.19 or newer.
4. Run `npx wrangler secret put CLOUDFLARE_EMAIL_WEBHOOK_SECRET` to set the Worker secret. Set the same value in Snatch. Keep the value out of `wrangler.toml`.
5. Set the domain's catch-all rule in Email Routing to send mail to the Worker. Snatch accepts active tenant aliases. If the domain also receives other mail, route each alias to the Worker and update its rule after regeneration, or dedicate a domain to Snatch.
6. Open the reader's source dialog and copy its inbound address. Send a test message and check Feed for the new item.

If you copied an older `wrangler.toml`, set `compatibility_date` to `2026-12-22` or later before redeploying. This enables `redirect: 'error'` by default.

The Worker forwards the SMTP envelope recipient and parsed body and discards attachments. Snatch preserves external HTTP and HTTPS links and images in sanitized HTML. Both the raw message and the webhook request have a limit of 1,250,000 bytes.

Run `npm test` to verify forwarding and size checks locally.

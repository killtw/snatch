import PostalMime from 'postal-mime';

const maxBytes = 1_250_000;
const webhookPath = '/api/webhooks/email/cloudflare';

async function readRaw(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Blob(chunks);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function webhookUrl(raw) {
  const url = URL.parse(raw);
  if (url?.protocol !== 'https:' || url.pathname !== webhookPath || url.username || url.password || url.search || url.hash) {
    throw new Error('Set SNATCH_WEBHOOK_URL to the HTTPS Snatch Cloudflare webhook URL');
  }
  return url;
}

export default {
  async email(message, env) {
    const url = webhookUrl(env.SNATCH_WEBHOOK_URL);
    if (!env.CLOUDFLARE_EMAIL_WEBHOOK_SECRET) throw new Error('Set CLOUDFLARE_EMAIL_WEBHOOK_SECRET');
    if (message.rawSize > maxBytes) {
      message.setReject('Message exceeds Snatch size limit');
      return;
    }
    const raw = await readRaw(message.raw);
    if (!raw) {
      message.setReject('Message exceeds Snatch size limit');
      return;
    }
    const parsed = await PostalMime.parse(raw, {
      maxHeadersSize: 128_000,
      maxPartCount: 256,
      maxNestingDepth: 32,
      forceRfc822Attachments: true,
    }).catch(() => null);
    if (!parsed?.html?.trim() && !parsed?.text?.trim()) {
      message.setReject('No readable email body');
      return;
    }
    const body = JSON.stringify({
      recipient: message.to,
      sender: parsed.from?.address || message.from,
      subject: parsed.subject,
      messageId: parsed.messageId,
      html: parsed.html,
      text: parsed.text,
    });
    if (new TextEncoder().encode(body).byteLength > maxBytes) {
      message.setReject('Message exceeds Snatch size limit');
      return;
    }
    let result;
    try {
      result = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Secret': env.CLOUDFLARE_EMAIL_WEBHOOK_SECRET,
        },
        body,
      });
    } catch (error) {
      console.error('Snatch email webhook fetch failed', error instanceof TypeError ? 'TypeError' : 'Error');
      throw new Error('Snatch email delivery failed');
    }
    if (result.ok) return;
    console.error('Snatch email webhook returned HTTP status', result.status);
    if ([400, 404, 413].includes(result.status)) {
      message.setReject('Snatch could not accept this email');
      return;
    }
    throw new Error('Snatch email delivery failed');
  },
};

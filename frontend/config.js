// Point this at your deployed Worker URL (no trailing slash), e.g.
//   https://ai-drop-telegram.<your-subdomain>.workers.dev
window.NEXUS_CONFIG = {
  API_BASE: 'https://ai-drop-telegram.YOUR-SUBDOMAIN.workers.dev',
  MAX_FILE_SIZE_MB: 200,
  // Upload path for file bytes:
  //   'direct' — browser uploads parts straight to Telegram on the
  //              visitor's own connection (Worker only leases the bot
  //              token, confirms parts via webhook, serves downloads).
  //              Requires UPLOAD_PIN + webhook set up on the Worker.
  //   'worker' — parts relay through the Cloudflare Worker (token never
  //              reaches the browser; no webhook needed).
  //   'auto'   — direct first; any part that is not confirmed via the
  //              webhook after retries falls back to the Worker relay.
  //              Recommended default.
  UPLOAD_MODE: 'auto',
  // Bot username (without @) for the "big file up to 2 GB" panel: visitors
  // are sent to https://t.me/<BOT_USERNAME> to send the file to the bot
  // inside Telegram. Must match BOT_USERNAME in wrangler.toml.
  BOT_USERNAME: 'YOUR_BOT_USERNAME',
};

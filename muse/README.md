# Muse adapter

For Muse (Meta's personal agent) running on its Linux VM, where the
macOS browser-profile token extraction in `index.js` cannot work.

- `vm_server.py` is an MCP stdio server exposing the daily-activity
  tools, authenticating with a Bearer token held in Muse's Secure
  Vault (custom connector `custom.ekinerja-bkn`). The raw token is
  never accepted as a tool argument, printed, or written to config.
- `vault_api.py` is the API transport. It forces `is_selesai: "0"`,
  caps `kegiatan` at 250 characters, and proceeds without CSRF
  headers when the Sanctum handshake returns no `XSRF-TOKEN` cookie
  for Bearer requests.
- `client.py` is a small CLI client: `call-tool --name <tool>
  --arguments-file <json>`. It runs `vm_server.py` by default, or the
  upstream Node server when `EKINERJA_MCP_SERVER=repo`.

Token flow, verified 18 Dec 2026: the user signs in again in their
browser with DevTools Network open (Keep log), copies the
`profil_awal` request as cURL, extracts the Bearer token with
`tools/token-helper.html`, and pastes it into Muse's secure entry
card. The token lives roughly 20-30 minutes, so file several dates
per session. The API rejects activities older than 30 days.

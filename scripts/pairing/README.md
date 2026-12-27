# Google Messages pairing helpers

QR pairing no longer works and is not supported. Use Google account sign-in + BotGuard.

| File | Role |
|------|------|
| `pair-google-auto.sh` / `pair-google-auto.py` | Open Firefox, capture cookies, mint BotGuard, run `pair-google` |
| `pair-google-botguard.js` | Mint a BotGuard token in offscreen Chrome |
| `pair-google.sh` | Manual pair from a cookie/cURL/envelope file |
| `check-socks-ip.sh` | Confirm the SOCKS tunnel exits from the bridge host IP |
| `.env.example` | Settings to copy; never commit real values |

See [docs/SETUP.md](../../docs/SETUP.md). The automated wrapper never prints cookie, token, or session values. The manual `pair-google-botguard.js` command writes the BotGuard token to stdout; redirect it to a private file.

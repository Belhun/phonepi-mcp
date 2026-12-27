# PhonePi MCP: Turn your phone into a toolbox for AI assistants using Model Context Protocol

A powerful MCP server and companion app that lets you manage and control your phone remotely using natural language commands via MCP-supported AI apps such as Cursor and Claude Desktop.

> **Google Messages pairing:** QR code pairing no longer works and is not supported. The only supported method is Google account sign-in plus BotGuard browser attestation (`pair-google`). See [docs/SETUP.md](docs/SETUP.md).

## Overview

Phone MCP enables you to:
- Manage contacts and messages
- Handle snippets and notes
- Control phone settings and notifications
- Send SMS and make calls
- Share content across apps
- Monitor battery status
- Set timers and reminders
- Find your phone with audio alerts
- Audit volume, audio routing, DND, and PhonePi actions ([docs/AUDITOR.md](docs/AUDITOR.md))

## Security
Security is a high concern. Here are a few aspects taken into account around security:
- You are completely in charge around hosting the MCP server locally. The code is completely open source.
- On the app front, you are in charge of what permissions to give depending on the features you want to use.
- The app and the server are linked over your local network. There's no 3p remote servers involved in linking.
- It is highly recommended you use this app over a secure network. Avoid public networks like airports and restaurants.
- Tailscale is highly recommended for creating a private and secure VPN to connect your phone and desktops
- Treat `session.json`, Google cookies, and gateway tokens as secrets. Never commit them.

## Getting Started

For the full self-service path (app, Tailscale, Google account + BotGuard pairing, systemd, watchdog, wake hook, and checks), follow **[docs/SETUP.md](docs/SETUP.md)**.

The public site [phonepimcp.com](https://phonepimcp.com) still covers the original MCP install. Pairing docs in this repo override any QR instructions there.

### Google Messages bridge (SMS + RCS)

QR pairing is disabled. Pair once with Google account sign-in:

```bash
# Build
cd messages-bridge && go build -o phonepi-gmessages . && cd ..

# Pair on this machine
./scripts/pairing/pair-google-auto.sh --local

# Run the sync server
./messages-bridge/phonepi-gmessages serve
```

Windows helpers `pair-gmessages.ps1` and `pair-gmessages.bat` now exit with an error and point at the setup guide. `serve-gmessages.ps1` still starts the bridge after you have a session.

See [messages-bridge/README.md](messages-bridge/README.md) for build details.

## Support & Issues

If you encounter any bugs or have feature requests, please [open an issue](https://github.com/Belhun/phonepi-mcp/issues) on our GitHub repository.

## Contributing

We welcome contributions from the community! Here's how you can contribute:

1. **Fork the Repository**
   - Create your own fork of the code
   - Make your changes in a new branch

2. **Code Style**
   - Follow the existing code style and conventions
   - Include comments where necessary
   - Write clear commit messages

3. **Testing**
   - Wait for the maintainer to test your changes

4. **Submit a Pull Request**
   - Provide a clear description of the changes
   - Reference any related issues
   - Wait for review and address any feedback

## License

This project is licensed under the MIT License - see the LICENSE file for details.

## Security

If you discover any security-related issues, please open an issue instead of using the issue tracker.

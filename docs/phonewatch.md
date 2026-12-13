# Silent buzz on Pixel Watch 5

PhoneWatch is the Wear OS screen in `phonepi-android/phonepi-wear` (versionName **0.1.1**, versionCode **2**). It uses the same `applicationId` as the phone app, `dev.phonepi.companion`, and the same release key. That pairing is what lets `MessageClient` deliver `/phonewatch/vibrate`.

The watch never holds `PHONEPI_WS_TOKEN`. Bots talk to the loopback API. The phone relays one message. The watch vibrates and posts a card. There is no sound and no phone ring.

Companion **0.3.10** (versionCode **22**). Server **1.0.33**. Install both new APKs. An older watch APK does not listen on `/phonewatch/vibrate`. An older phone APK does not handle `watch_vibrate`.

## What you feel

The watch runs a fixed `VibrationEffect`. Patterns are `double_pulse` (default), `short`, and `long`. Intensity is `low`, `medium` (default), or `high`. The payload cannot set raw timings.

The card title defaults to `Grok Bot`. The body is the message you send. If you omit `body` and `label`, the card says `Hey, look at your watch`. `body` wins when both are set.

The card is local to the watch (`setLocalOnly`). Its channel has no sound. The haptic is a separate `VibrationEffect` with `VibrationAttributes.USAGE_NOTIFICATION`, which does not open an audio stream. If the vibrator API is missing, the card vibrates and still plays no sound.

`WearableListenerService` receives the message. Play Services binds that service for the delivery and unbinds after. Wear OS 5 does not need a foreground service for this, and this app does not start one.

Theater mode and Bedtime mode on the watch can still swallow haptics. PhonePi does not change Do Not Disturb.

## Build

From `phonepi-android/`, with the same release key the phone app already uses:

```bash
export PHONEPI_RELEASE_STORE_FILE=/path/to/phonepi-release.jks
export PHONEPI_RELEASE_STORE_PASSWORD='from your password store'
export PHONEPI_RELEASE_KEY_ALIAS=phonepi
./gradlew :app:assembleRelease :phonepi-wear:assembleRelease
```

Do not commit the keystore or the password. Signing details: [release-signing.md](release-signing.md).

Outputs:

- `app/build/outputs/apk/release/app-release.apk`
- `phonepi-wear/build/outputs/apk/release/phonepi-wear-release.apk`

Before you sideload, print the certs and check that the SHA-256 lines match:

```bash
apksigner verify --print-certs app/build/outputs/apk/release/app-release.apk
apksigner verify --print-certs phonepi-wear/build/outputs/apk/release/phonepi-wear-release.apk
```

Unit tests (no watch required):

```bash
./gradlew :app:testDebugUnitTest :phonepi-wear:testDebugUnitTest
```

Server tests, from `server/`:

```bash
npm test
```

## Install on the Pixel 9 Pro XL

1. Install the release phone APK (versionCode 22). Debug and release cannot replace each other.
2. Open PhonePi and Connect. The socket must reach the server you will curl (HP loopback `11043`, or the box on `11045`).
3. Leave the phone app connected. Bluetooth to the watch stays on.

## Install on the Pixel Watch 5

Wireless debugging only. The debug port changes when Wi-Fi changes. Do not bake the port into a script. Pairing lasts until the watch forgets this computer.

1. On the watch: Settings → System → About → Versions. Tap **Build number** seven times. If you see Software information instead, tap **Software version** seven times.
2. Settings → Developer options → **Wireless debugging** → On. Tap **Pair new device**. Write down the IP, the pairing port, and the six-digit code. The debug port on the Wireless debugging screen is a different port.
3. On the Linux machine, from `phonepi-android/`:

```bash
adb pair WATCH_IP:PAIR_PORT
adb connect WATCH_IP:DEBUG_PORT
adb devices
adb install -r phonepi-wear/build/outputs/apk/release/phonepi-wear-release.apk
```

4. On the watch, open **PhoneWatch**. Allow notifications. The screen should say **Phone connected** after the phone app is open and the watch is paired. Tap **Test buzz**. You should feel a double pulse and see a silent card titled Grok Bot. You should not hear a chime.
5. Settings → Developer options → Wireless debugging → Off. Then revoke debugging authorizations so the debug port is not left open.

If `adb connect` dies after a Wi-Fi change, open Wireless debugging again and use the new debug port.

## Restart the server

Build and restart PhonePi **1.0.33** on the machine the phone is connected to. The command does not exist on an older process. Do not print `PHONEPI_WS_TOKEN`.

```bash
cd server
npm ci
npm run build
```

Restart with the same unit or watchdog you already use. Loopback bind and the required token stay as they are. This command does not change cluster or webhook behavior.

## Bot command

Run this on that machine. `PHONEPI_HTTP_PORT` is `11043` on HP and `11045` on the box.

```bash
TOKEN=$(sed -n 's/^\(export \)\{0,1\}PHONEPI_WS_TOKEN=//p' ~/.phonepi/env)
curl -sS -X POST "http://127.0.0.1:${PHONEPI_HTTP_PORT:-11043}/api/command" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"command":"watch_vibrate","arguments":{"title":"Grok Bot","body":"Hey, look at your watch","pattern":"double_pulse","intensity":"medium"}}'
```

Do not echo `$TOKEN`. Do not put the token in the URL.

A first silent test can omit every field. The defaults are a medium double pulse, title `Grok Bot`, body `Hey, look at your watch`.

```bash
curl -sS -X POST "http://127.0.0.1:${PHONEPI_HTTP_PORT:-11043}/api/command" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"command":"watch_vibrate","arguments":{}}'
```

Chief of Staff, or any other bot, sets `title`:

```bash
curl -sS -X POST "http://127.0.0.1:${PHONEPI_HTTP_PORT:-11043}/api/command" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"command":"watch_vibrate","arguments":{"title":"Chief of Staff","body":"Stand up"}}'
```

### How to read the result

| HTTP | Meaning |
| --- | --- |
| 401 | Bearer token missing or wrong |
| 400 | Bad `pattern`, `intensity`, length, link, credential text, or unknown field. The phone was not called. |
| 403 | Command name is not allowlisted. The name is `watch_vibrate`. |
| 503 | Phone socket is down |
| 429 | More than 10 calls in a minute for this caller |
| 200 | The phone answered. Parse `text` and check `status`. |

Success inside `text` looks like `status` `success`, `sound` `false`, `card` `requested`, and `nodes` at least 1. Recent activity on the phone logs the pattern and the node count, not the card text.

`status` `error` with the phone still connected means no watch node, or the watch app is not installed. The error string says which.

`POST /api/tool` rejects this command with 403. Use `POST /api/command` only.

Open PhoneWatch once and allow notifications before the first remote buzz, or the haptic can land without a card.

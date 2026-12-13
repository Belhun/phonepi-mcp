# PhonePi docs

Index of feature docs. The combined setup list for Alex is [ALEX-CHECKLIST.md](ALEX-CHECKLIST.md). Never print `PHONEPI_WS_TOKEN`, `PHONEPI_READ_TOKEN`, wake-hook secrets, or webhook URLs.

| Doc | What it covers |
| --- | --- |
| [ALEX-CHECKLIST.md](ALEX-CHECKLIST.md) | Sideload (release-signed APKs), grants, PhonePi quiet, Ask assistant, Wear, read-token / wake-hook env names |
| [BOT-SKILL.md](BOT-SKILL.md) | Bot-facing tools and commands (sensitive reads need `PHONEPI_READ_TOKEN`; prompt/reply `text` is an object, not a string) |
| [presence.md](presence.md) | `get_presence`, work hours config, pause/clear |
| [health.md](health.md) | Health Connect / Samsung Health, `get_health_summary` |
| [assistant-notifications.md](assistant-notifications.md) | Watch-actionable notifications, Ask assistant, inbound prompts, wake hook |
| [phonewatch.md](phonewatch.md) | Silent Pixel Watch 5 buzz and on-watch card (`watch_vibrate`) |
| [send-text.md](send-text.md) | `request_send_text` / `get_send_status` |
| [release-signing.md](release-signing.md) | Companion and Wear release key (same `applicationId`) |
| [location-timeline-feasibility.md](location-timeline-feasibility.md) | Why PhonePi cannot pull Google Timeline |
| [LEARNINGS.md](LEARNINGS.md) | Standing notes for this repo |
| [CLUSTER.md](CLUSTER.md) | HP > Dell > box cluster, status/control, deploy env names |
| [specs/webhook-message-trigger.md](specs/webhook-message-trigger.md) | Incoming-text webhook for Home · Phone & Texts |

Companion **0.3.10** (versionCode **22**). Server **1.0.33**. Wear app **0.1.1** (versionCode **2**). Cluster: HP primary, Dell standby, box fallback. See [CLUSTER.md](CLUSTER.md).

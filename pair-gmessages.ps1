# Pair PhonePi with Google Messages.
# QR pairing no longer works and is not supported.
# Use Google account sign-in + BotGuard pairing instead:
#   Linux:  ./scripts/pairing/pair-google-auto.sh --local
#   Manual: ./scripts/pairing/pair-google.sh cookies.txt
# See docs/SETUP.md.

$ErrorActionPreference = "Stop"
Write-Error "QR pairing is disabled. Google Messages QR pairing no longer works and is not supported. Use Google account sign-in + BotGuard pairing (pair-google). See docs/SETUP.md."
exit 1

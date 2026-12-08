package client

import (
	"strings"
	"unicode"
)

const (
	catchupSkewMS   = 2000
	catchupWindowMS = 15 * 60 * 1000
)

// InboundKind is the event-tap decision for a Google Messages event.
type InboundKind int

const (
	InboundDrop InboundKind = iota
	InboundLive
	InboundCatchup
)

// FilterInput is the subset of a WrappedMessage the tap needs.
type FilterInput struct {
	MessageID      string
	ConversationID string
	IsMe           bool
	IsOld          bool
	Status         string
	Body           string
	HasMedia       bool
	TimestampMS    int64
	ListenLostAtMS int64
	HadLiveListen  bool
	NowMS          int64
}

// ClassifyInbound applies the webhook event filter.
// IsOld is dropped unless it falls in a reconnect down window.
func ClassifyInbound(in FilterInput) InboundKind {
	if strings.TrimSpace(in.MessageID) == "" {
		return InboundDrop
	}
	if in.IsMe {
		return InboundDrop
	}
	if !contentBearing(in) {
		return InboundDrop
	}
	if statusDropped(in.Status) {
		return InboundDrop
	}
	if !in.IsOld {
		return InboundLive
	}
	if !in.HadLiveListen || in.ListenLostAtMS <= 0 {
		return InboundDrop
	}
	if in.TimestampMS < in.ListenLostAtMS-catchupSkewMS {
		return InboundDrop
	}
	now := in.NowMS
	if now > 0 && in.TimestampMS < now-catchupWindowMS {
		return InboundDrop
	}
	return InboundCatchup
}

func contentBearing(in FilterInput) bool {
	if in.HasMedia {
		return true
	}
	return strings.TrimSpace(in.Body) != ""
}

func statusDropped(status string) bool {
	st := strings.ToUpper(status)
	if strings.Contains(st, "DELETED") {
		return true
	}
	if strings.Contains(st, "RECEIPT") {
		return true
	}
	return false
}

const senderMaxRunes = 64

// DisplaySender returns a display name, else last four digits, never E.164.
// Control characters are stripped and the result is clipped to 64 runes.
func DisplaySender(name, number string) string {
	n := clipSender(name)
	if n != "unknown" && n != "" {
		return n
	}
	digits := make([]rune, 0, 16)
	for _, r := range number {
		if unicode.IsDigit(r) {
			digits = append(digits, r)
		}
	}
	if len(digits) >= 4 {
		return string(digits[len(digits)-4:])
	}
	if len(digits) > 0 {
		return string(digits)
	}
	return "unknown"
}

func clipSender(raw string) string {
	runes := make([]rune, 0, senderMaxRunes)
	for _, r := range raw {
		if r < 32 || r == 127 {
			continue
		}
		runes = append(runes, r)
		if len(runes) >= senderMaxRunes {
			break
		}
	}
	out := strings.TrimSpace(string(runes))
	if out == "" {
		return "unknown"
	}
	return out
}

// TruncatePreview collapses whitespace and caps length. Empty if body is empty.
func TruncatePreview(body string, n int) string {
	if n <= 0 {
		n = 80
	}
	collapsed := strings.Join(strings.Fields(body), " ")
	if collapsed == "" {
		return ""
	}
	runes := []rune(collapsed)
	if len(runes) <= n {
		return collapsed
	}
	return string(runes[:n])
}

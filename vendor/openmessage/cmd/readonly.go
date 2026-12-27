package cmd

// Optional Linux hardening for a read-only bridge copy.
// - Read-only guard: only GET/HEAD on read endpoints, plus POST /api/tool for an
//   allowlist of read tools. Send/react/draft/mark-read/unpair/backfill and the
//   MCP SSE endpoint are refused. Enable with OPENMESSAGES_READONLY=1.
//   Default is off so existing main MCP send/react tools keep working.
// - Bind address: OPENMESSAGES_BIND (default 127.0.0.1) instead of all interfaces.

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// Narrow send exception (PhonePi send gateway, 127.0.0.1:11044).
// POST /api/tool with tool=send_message is allowed ONLY when:
//   - the request comes from loopback,
//   - it carries header X-PhonePi-Send-Key equal (constant-time) to the contents of
//     ~/.phonepi/bridge-send.key (>=32 chars, regular file, no group/other permission bits),
//   - arguments.conversation_id is set (no new-conversation creation from a raw number).
//
// The key file is re-read on every request, so deleting it re-locks sending without a restart.
// There is deliberately no env override for the key path.
const sendKeyHeader = "X-PhonePi-Send-Key"

var sendKeyPath = func() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".phonepi", "bridge-send.key")
}

func loadSendKey() string {
	p := sendKeyPath()
	if p == "" {
		return ""
	}
	fi, err := os.Lstat(p)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o077 != 0 {
		return ""
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	k := strings.TrimSpace(string(b))
	if len(k) < 32 {
		return ""
	}
	return k
}

func isLoopback(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func keyedSendAllowed(r *http.Request, args map[string]any) bool {
	got := r.Header.Get(sendKeyHeader)
	if got == "" || !isLoopback(r.RemoteAddr) {
		return false
	}
	want := loadSendKey()
	if want == "" || subtle.ConstantTimeCompare([]byte(got), []byte(want)) != 1 {
		return false
	}
	cid, _ := args["conversation_id"].(string)
	return strings.TrimSpace(cid) != ""
}

var readOnlyTools = map[string]bool{
	"get_status":         true,
	"list_conversations": true,
	"get_conversation":   true,
	"search_messages":    true,
	"get_messages":       true,
	"list_contacts":      true,
}

var blockedPrefixes = []string{
	"/mcp", "/api/send", "/api/react", "/api/new-conversation", "/api/mark-read",
	"/api/drafts", "/api/unpair", "/api/backfill",
}

func bindAddr() string {
	if b := os.Getenv("OPENMESSAGES_BIND"); b != "" {
		return b
	}
	return "127.0.0.1"
}

func readOnlyEnabled() bool {
	v := strings.TrimSpace(strings.ToLower(os.Getenv("OPENMESSAGES_READONLY")))
	return v == "1" || v == "true" || v == "yes"
}

func roDeny(w http.ResponseWriter, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(map[string]any{"text": "read-only bridge: " + msg, "isError": true})
}

func readOnlyGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		for _, pre := range blockedPrefixes {
			if strings.HasPrefix(p, pre) {
				roDeny(w, "endpoint disabled")
				return
			}
		}
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			if p == "/api/tool" {
				roDeny(w, "use POST")
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		if r.Method == http.MethodPost && p == "/api/tool" {
			body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
			if err != nil {
				roDeny(w, "bad body")
				return
			}
			var req struct {
				Tool      string         `json:"tool"`
				Arguments map[string]any `json:"arguments"`
			}
			if json.Unmarshal(body, &req) == nil && req.Tool == "send_message" && keyedSendAllowed(r, req.Arguments) {
				r.Body = io.NopCloser(bytes.NewReader(body))
				next.ServeHTTP(w, r)
				return
			}
			if json.Unmarshal(body, &req) != nil || !readOnlyTools[req.Tool] {
				roDeny(w, "tool not allowed: "+req.Tool)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(body))
			next.ServeHTTP(w, r)
			return
		}
		roDeny(w, "method not allowed")
	})
}

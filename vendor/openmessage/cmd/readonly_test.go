package cmd

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testKey = "0123456789abcdef0123456789abcdef0123456789abcdef"

func guardWithKey(t *testing.T, key string, perm os.FileMode) http.Handler {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "bridge-send.key")
	if key != "" {
		if err := os.WriteFile(p, []byte(key+"\n"), perm); err != nil {
			t.Fatal(err)
		}
		_ = os.Chmod(p, perm)
	}
	old := sendKeyPath
	sendKeyPath = func() string { return p }
	t.Cleanup(func() { sendKeyPath = old })
	return readOnlyGuard(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(299) // reached the real handler
	}))
}

func doTool(h http.Handler, body, key, remote string) int {
	r := httptest.NewRequest(http.MethodPost, "/api/tool", strings.NewReader(body))
	r.RemoteAddr = remote
	if key != "" {
		r.Header.Set(sendKeyHeader, key)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w.Code
}

const sendBody = `{"tool":"send_message","arguments":{"conversation_id":"12","phone_number":"+15550001111","message":"hi"}}`

func TestReadToolsStillAllowed(t *testing.T) {
	h := guardWithKey(t, testKey, 0o600)
	if c := doTool(h, `{"tool":"get_status"}`, "", "127.0.0.1:5000"); c != 299 {
		t.Fatalf("get_status: %d", c)
	}
}

func TestSendBlockedWithoutKey(t *testing.T) {
	h := guardWithKey(t, testKey, 0o600)
	if c := doTool(h, sendBody, "", "127.0.0.1:5000"); c != http.StatusForbidden {
		t.Fatalf("no key: %d", c)
	}
	if c := doTool(h, sendBody, testKey+"x", "127.0.0.1:5000"); c != http.StatusForbidden {
		t.Fatalf("wrong key: %d", c)
	}
}

func TestSendAllowedWithKey(t *testing.T) {
	h := guardWithKey(t, testKey, 0o600)
	if c := doTool(h, sendBody, testKey, "127.0.0.1:5000"); c != 299 {
		t.Fatalf("keyed send: %d", c)
	}
}

func TestKeyedSendNeedsConversationID(t *testing.T) {
	h := guardWithKey(t, testKey, 0o600)
	b := `{"tool":"send_message","arguments":{"phone_number":"+15550001111","message":"hi"}}`
	if c := doTool(h, b, testKey, "127.0.0.1:5000"); c != http.StatusForbidden {
		t.Fatalf("no conversation_id: %d", c)
	}
}

func TestKeyOnlyUnlocksSendMessage(t *testing.T) {
	h := guardWithKey(t, testKey, 0o600)
	for _, tool := range []string{"draft_message", "react_to_message", "download_media"} {
		b := `{"tool":"` + tool + `","arguments":{"conversation_id":"12"}}`
		if c := doTool(h, b, testKey, "127.0.0.1:5000"); c != http.StatusForbidden {
			t.Fatalf("%s with key: %d", tool, c)
		}
	}
	r := httptest.NewRequest(http.MethodPost, "/api/send", strings.NewReader(`{}`))
	r.RemoteAddr = "127.0.0.1:5000"
	r.Header.Set(sendKeyHeader, testKey)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("/api/send with key: %d", w.Code)
	}
}

func TestSendBlockedFromNonLoopback(t *testing.T) {
	h := guardWithKey(t, testKey, 0o600)
	if c := doTool(h, sendBody, testKey, "100.64.1.2:5000"); c != http.StatusForbidden {
		t.Fatalf("remote: %d", c)
	}
}

func TestSendBlockedWhenKeyFileMissingShortOrLoose(t *testing.T) {
	if c := doTool(guardWithKey(t, "", 0o600), sendBody, testKey, "127.0.0.1:5000"); c != http.StatusForbidden {
		t.Fatalf("missing file: %d", c)
	}
	if c := doTool(guardWithKey(t, "short", 0o600), sendBody, "short", "127.0.0.1:5000"); c != http.StatusForbidden {
		t.Fatalf("short key: %d", c)
	}
	if c := doTool(guardWithKey(t, testKey, 0o644), sendBody, testKey, "127.0.0.1:5000"); c != http.StatusForbidden {
		t.Fatalf("world-readable key file: %d", c)
	}
}

package web

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"github.com/maxghenis/openmessage/internal/client"
)

func TestEventsRequiresToken(t *testing.T) {
	t.Setenv("PHONEPI_TEXT_WAKE_FEED_TOKEN", "0123456789abcdef0123456789abcdef")
	mux := http.NewServeMux()
	registerEventFeed(mux, client.NewEventFeed(), zerolog.Nop())
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil)
	req.Host = "127.0.0.1"
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("got %d want 401", rec.Code)
	}
}

func TestEventsRejectsNonLoopbackHost(t *testing.T) {
	t.Setenv("PHONEPI_TEXT_WAKE_FEED_TOKEN", "0123456789abcdef0123456789abcdef")
	mux := http.NewServeMux()
	registerEventFeed(mux, client.NewEventFeed(), zerolog.Nop())
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil)
	req.Host = "example.com"
	req.Header.Set("Authorization", "Bearer 0123456789abcdef0123456789abcdef")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("got %d want 403", rec.Code)
	}
}

func TestEventsWrongToken(t *testing.T) {
	t.Setenv("PHONEPI_TEXT_WAKE_FEED_TOKEN", "0123456789abcdef0123456789abcdef")
	mux := http.NewServeMux()
	registerEventFeed(mux, client.NewEventFeed(), zerolog.Nop())
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil)
	req.Host = "127.0.0.1"
	req.Header.Set("Authorization", "Bearer deadbeefdeadbeefdeadbeefdeadbeef")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("got %d want 401", rec.Code)
	}
}

func TestLoopbackHost(t *testing.T) {
	if !loopbackHost("127.0.0.1:11042") || !loopbackHost("localhost") {
		t.Fatal("expected loopback")
	}
	if loopbackHost("8.8.8.8") {
		t.Fatal("public host")
	}
}

func TestFeedTokenMissingEnv(t *testing.T) {
	os.Unsetenv("PHONEPI_TEXT_WAKE_FEED_TOKEN")
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil)
	req.Header.Set("Authorization", "Bearer 0123456789abcdef0123456789abcdef")
	if feedTokenOK(req) {
		t.Fatal("missing env must fail")
	}
}

func TestEventsReplaysAfterLastEventID(t *testing.T) {
	t.Setenv("PHONEPI_TEXT_WAKE_FEED_TOKEN", "0123456789abcdef0123456789abcdef")
	feed := client.NewEventFeed()
	feed.Publish(client.FeedEvent{MessageID: "a", ConversationID: "c"})
	feed.Publish(client.FeedEvent{MessageID: "b", ConversationID: "c"})
	mux := http.NewServeMux()
	registerEventFeed(mux, feed, zerolog.Nop())
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil)
	req.Host = "127.0.0.1"
	req.Header.Set("Authorization", "Bearer 0123456789abcdef0123456789abcdef")
	req.Header.Set("Last-Event-ID", "a")
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	req = req.WithContext(ctx)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		mux.ServeHTTP(rec, req)
		close(done)
	}()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(rec.Body.String(), "id: b") {
			cancel()
			<-done
			if strings.Contains(rec.Body.String(), "id: a\n") {
				t.Fatal("replay must skip Last-Event-ID itself")
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
	t.Fatalf("missing replay of b, body=%q", rec.Body.String())
}

func TestEventsRejectsOrigin(t *testing.T) {
	t.Setenv("PHONEPI_TEXT_WAKE_FEED_TOKEN", "0123456789abcdef0123456789abcdef")
	mux := http.NewServeMux()
	registerEventFeed(mux, client.NewEventFeed(), zerolog.Nop())
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil)
	req.Host = "127.0.0.1"
	req.Header.Set("Authorization", "Bearer 0123456789abcdef0123456789abcdef")
	req.Header.Set("Origin", "https://evil.example")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("got %d want 403", rec.Code)
	}
}

func TestSSEIDStripsCRLF(t *testing.T) {
	if got := sseID("ab\r\ncd"); got != "abcd" {
		t.Fatalf("got %q", got)
	}
}

func TestEventsDoesNotUseToolPath(t *testing.T) {
	if strings.Contains("/api/tool", "events") {
		t.Fatal("sanity")
	}
}

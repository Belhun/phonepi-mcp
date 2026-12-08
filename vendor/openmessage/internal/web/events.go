package web

import (
	"crypto/subtle"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/rs/zerolog"

	"github.com/maxghenis/openmessage/internal/client"
)

const feedTokenHeader = "X-PhonePi-Text-Wake-Feed-Token"

func registerEventFeed(mux *http.ServeMux, feed *client.EventFeed, logger zerolog.Logger) {
	mux.HandleFunc("/api/events", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			httpError(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !loopbackHost(r.Host) {
			httpError(w, "loopback host required", http.StatusForbidden)
			return
		}
		if strings.TrimSpace(r.Header.Get("Origin")) != "" {
			httpError(w, "origin not allowed", http.StatusForbidden)
			return
		}
		if !feedTokenOK(r) {
			httpError(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusOK)
			return
		}
		if feed == nil {
			httpError(w, "event feed unavailable", http.StatusServiceUnavailable)
			return
		}

		flusher, ok := w.(http.Flusher)
		if !ok {
			httpError(w, "streaming unsupported", http.StatusInternalServerError)
			return
		}

		ch, unsub, okSub := feed.Subscribe()
		if !okSub {
			httpError(w, "too many subscribers", http.StatusServiceUnavailable)
			return
		}
		defer unsub()

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusOK)
		flusher.Flush()

		lastID := sseID(r.Header.Get("Last-Event-ID"))
		for _, evt := range feed.ReplayAfter(lastID) {
			if err := writeSSE(w, evt); err != nil {
				return
			}
			flusher.Flush()
		}

		heartbeat := time.NewTicker(15 * time.Second)
		defer heartbeat.Stop()

		ctx := r.Context()
		for {
			select {
			case <-ctx.Done():
				return
			case <-heartbeat.C:
				if _, err := w.Write([]byte(": ping\n\n")); err != nil {
					return
				}
				flusher.Flush()
			case evt, ok := <-ch:
				if !ok {
					return
				}
				if err := writeSSE(w, evt); err != nil {
					return
				}
				flusher.Flush()
			}
		}
	})
}

func writeSSE(w http.ResponseWriter, evt client.FeedEvent) error {
	body, err := json.Marshal(evt)
	if err != nil {
		return err
	}
	id := sseID(evt.MessageID)
	if _, err := w.Write([]byte("id: " + id + "\n")); err != nil {
		return err
	}
	if _, err := w.Write([]byte("event: text\n")); err != nil {
		return err
	}
	if _, err := w.Write([]byte("data: " + string(body) + "\n\n")); err != nil {
		return err
	}
	return nil
}

func sseID(id string) string {
	return strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' {
			return -1
		}
		return r
	}, id)
}

func feedTokenOK(r *http.Request) bool {
	want := strings.TrimSpace(os.Getenv("PHONEPI_TEXT_WAKE_FEED_TOKEN"))
	if len(want) < 32 {
		return false
	}
	lower := strings.ToLower(want)
	if strings.Contains(lower, "placeholder") ||
		strings.Contains(lower, "changeme") ||
		strings.Contains(lower, "example") {
		return false
	}
	got := bearerToken(r.Header.Get("Authorization"))
	if got == "" {
		got = strings.TrimSpace(r.Header.Get(feedTokenHeader))
	}
	if len(got) != len(want) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

func bearerToken(header string) string {
	const prefix = "Bearer "
	if len(header) < len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return ""
	}
	return strings.TrimSpace(header[len(prefix):])
}

func loopbackHost(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.Trim(strings.ToLower(host), "[]")
	return host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "0:0:0:0:0:0:0:1"
}

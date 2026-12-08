package client

import (
	"sync"
	"time"
)

const liveReplayCap = 50
const maxSubscribers = 8

// FeedEvent is one SSE data line on GET /api/events.
type FeedEvent struct {
	MessageID      string `json:"messageId"`
	ConversationID string `json:"conversationId"`
	Sender         string `json:"sender"`
	ReceivedAt     string `json:"receivedAt"`
	IsGroup        bool   `json:"isGroup"`
	IsOld          bool   `json:"isOld"`
	Preview        string `json:"preview,omitempty"`
}

// EventFeed is the loopback tap. Live ids are kept for Last-Event-ID replay.
type EventFeed struct {
	mu             sync.Mutex
	live           []FeedEvent
	subs           map[chan FeedEvent]struct{}
	listenLostAtMS int64
	hadLiveListen  bool
}

func NewEventFeed() *EventFeed {
	return &EventFeed{subs: make(map[chan FeedEvent]struct{})}
}

func (f *EventFeed) MarkListenLost(nowMS int64) {
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.hadLiveListen {
		return
	}
	if f.listenLostAtMS == 0 {
		if nowMS <= 0 {
			nowMS = time.Now().UnixMilli()
		}
		f.listenLostAtMS = nowMS
	}
}

func (f *EventFeed) MarkListenLive() {
	if f == nil {
		return
	}
	f.mu.Lock()
	hadGap := f.listenLostAtMS > 0
	f.hadLiveListen = true
	f.mu.Unlock()
	if hadGap {
		time.AfterFunc(5*time.Second, f.ClearListenLost)
	}
}

func (f *EventFeed) ClearListenLost() {
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listenLostAtMS = 0
}

func (f *EventFeed) Window() (listenLostAtMS int64, hadLiveListen bool) {
	if f == nil {
		return 0, false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.listenLostAtMS, f.hadLiveListen
}

func (f *EventFeed) Publish(evt FeedEvent) {
	if f == nil || evt.MessageID == "" {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if !evt.IsOld {
		f.live = append(f.live, evt)
		if len(f.live) > liveReplayCap {
			f.live = append([]FeedEvent(nil), f.live[len(f.live)-liveReplayCap:]...)
		}
	}
	for ch := range f.subs {
		select {
		case ch <- evt:
		default:
		}
	}
}

// Subscribe returns a buffered channel of live events and an unsubscribe func.
// ok is false when the subscriber cap (8) is already full.
func (f *EventFeed) Subscribe() (ch <-chan FeedEvent, unsub func(), ok bool) {
	if f == nil {
		closed := make(chan FeedEvent)
		close(closed)
		return closed, func() {}, false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.subs) >= maxSubscribers {
		closed := make(chan FeedEvent)
		close(closed)
		return closed, func() {}, false
	}
	out := make(chan FeedEvent, 32)
	f.subs[out] = struct{}{}
	return out, func() {
		f.mu.Lock()
		delete(f.subs, out)
		f.mu.Unlock()
		close(out)
	}, true
}

// ReplayAfter returns recent live events after lastID (exclusive).
// Empty lastID returns the whole live buffer.
func (f *EventFeed) ReplayAfter(lastID string) []FeedEvent {
	if f == nil {
		return nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if lastID == "" {
		out := make([]FeedEvent, len(f.live))
		copy(out, f.live)
		return out
	}
	idx := -1
	for i, evt := range f.live {
		if evt.MessageID == lastID {
			idx = i
		}
	}
	if idx < 0 {
		out := make([]FeedEvent, len(f.live))
		copy(out, f.live)
		return out
	}
	rest := f.live[idx+1:]
	out := make([]FeedEvent, len(rest))
	copy(out, rest)
	return out
}

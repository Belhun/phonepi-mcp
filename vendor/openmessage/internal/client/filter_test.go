package client

import (
	"strings"
	"testing"
)

func TestClassifyInbound_LiveOneToOne(t *testing.T) {
	got := ClassifyInbound(FilterInput{
		MessageID: "m1", Body: "hi", TimestampMS: 1000,
	})
	if got != InboundLive {
		t.Fatalf("got %v want live", got)
	}
}

func TestClassifyInbound_IsMeDropped(t *testing.T) {
	got := ClassifyInbound(FilterInput{
		MessageID: "m1", Body: "hi", IsMe: true,
	})
	if got != InboundDrop {
		t.Fatalf("got %v want drop", got)
	}
}

func TestClassifyInbound_EmptyIDDropped(t *testing.T) {
	got := ClassifyInbound(FilterInput{Body: "hi"})
	if got != InboundDrop {
		t.Fatalf("got %v want drop", got)
	}
}

func TestClassifyInbound_NoBodyNoMediaDropped(t *testing.T) {
	got := ClassifyInbound(FilterInput{MessageID: "m1", Status: "DELIVERED_RECEIPT"})
	if got != InboundDrop {
		t.Fatalf("got %v want drop", got)
	}
}

func TestClassifyInbound_DeletedDropped(t *testing.T) {
	got := ClassifyInbound(FilterInput{
		MessageID: "m1", Body: "x", Status: "MESSAGE_DELETED",
	})
	if got != InboundDrop {
		t.Fatalf("got %v want drop", got)
	}
}

func TestClassifyInbound_MediaOnlyLive(t *testing.T) {
	got := ClassifyInbound(FilterInput{
		MessageID: "m1", HasMedia: true,
	})
	if got != InboundLive {
		t.Fatalf("got %v want live", got)
	}
}

func TestClassifyInbound_OldWithoutWindowDropped(t *testing.T) {
	got := ClassifyInbound(FilterInput{
		MessageID: "m1", Body: "hi", IsOld: true, TimestampMS: 9_000,
	})
	if got != InboundDrop {
		t.Fatalf("cold-start IsOld must drop, got %v", got)
	}
}

func TestClassifyInbound_OldInsideWindowCatchup(t *testing.T) {
	got := ClassifyInbound(FilterInput{
		MessageID:      "m1",
		Body:           "hi",
		IsOld:          true,
		TimestampMS:    10_000,
		ListenLostAtMS: 9_000,
		HadLiveListen:  true,
		NowMS:          11_000,
	})
	if got != InboundCatchup {
		t.Fatalf("got %v want catchup", got)
	}
}

func TestClassifyInbound_OldBeforeLostDropped(t *testing.T) {
	got := ClassifyInbound(FilterInput{
		MessageID:      "m1",
		Body:           "hi",
		IsOld:          true,
		TimestampMS:    1_000,
		ListenLostAtMS: 9_000,
		HadLiveListen:  true,
		NowMS:          10_000,
	})
	if got != InboundDrop {
		t.Fatalf("startup history must drop, got %v", got)
	}
}

func TestTruncatePreview(t *testing.T) {
	if got := TruncatePreview("hello\nthere", 80); got != "hello there" {
		t.Fatalf("got %q", got)
	}
	if got := TruncatePreview("abcdefghij", 4); got != "abcd" {
		t.Fatalf("got %q", got)
	}
}

func TestDisplaySender_LastFour(t *testing.T) {
	if got := DisplaySender("", "+15551234567"); got != "4567" {
		t.Fatalf("got %q", got)
	}
	if got := DisplaySender("Sam", "+15551234567"); got != "Sam" {
		t.Fatalf("got %q", got)
	}
}

func TestDisplaySender_StripsControlsAndClips(t *testing.T) {
	got := DisplaySender("Sam\n" + strings.Repeat("x", 80), "")
	if strings.Contains(got, "\n") {
		t.Fatalf("control char leaked: %q", got)
	}
	if len([]rune(got)) != 64 {
		t.Fatalf("len %d want 64 (%q)", len([]rune(got)), got)
	}
}

func TestEventFeed_SubscriberCap(t *testing.T) {
	f := NewEventFeed()
	var unsubs []func()
	for i := 0; i < 8; i++ {
		_, unsub, ok := f.Subscribe()
		if !ok {
			t.Fatalf("subscribe %d should succeed", i)
		}
		unsubs = append(unsubs, unsub)
	}
	_, _, ok := f.Subscribe()
	if ok {
		t.Fatal("9th subscriber must fail")
	}
	unsubs[0]()
	_, unsub, ok := f.Subscribe()
	if !ok {
		t.Fatal("after unsubscribe, a slot should open")
	}
	unsub()
	for _, u := range unsubs[1:] {
		u()
	}
}

func TestEventFeed_ReplayAfter(t *testing.T) {
	f := NewEventFeed()
	f.Publish(FeedEvent{MessageID: "a"})
	f.Publish(FeedEvent{MessageID: "b"})
	f.Publish(FeedEvent{MessageID: "c", IsOld: true})
	got := f.ReplayAfter("a")
	if len(got) != 1 || got[0].MessageID != "b" {
		t.Fatalf("replay after a: %+v", got)
	}
	all := f.ReplayAfter("")
	if len(all) != 2 {
		t.Fatalf("live buffer should omit IsOld, got %d", len(all))
	}
}

func TestEventFeed_ListenLostOnlyAfterLive(t *testing.T) {
	f := NewEventFeed()
	f.MarkListenLost(1000)
	lost, had := f.Window()
	if had || lost != 0 {
		t.Fatalf("cold start must not set window: lost=%d had=%v", lost, had)
	}
	f.MarkListenLive()
	f.MarkListenLost(2000)
	lost, had = f.Window()
	if !had || lost != 2000 {
		t.Fatalf("after live, lost=%d had=%v", lost, had)
	}
}

package tools

import (
	"fmt"
	"strings"
	"testing"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"

	"github.com/maxghenis/openmessage/internal/db"
)

func TestSelectOutgoingSIM_ConversationSIMBeatsFirstIsMeAndDefaultEnv(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "+15551230001")

	business := selfParticipant("part-biz", "+15551230001", 1)
	personal := selfParticipant("part-me", "+15551230002", 2)
	conv := &gmproto.Conversation{
		DefaultOutgoingID: "part-biz",
		Participants: []*gmproto.Participant{
			business,
			personal,
		},
		SimCard: simCard("part-me", "+15551230002", "(555) 123-0002", 2, false),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonConv {
		t.Fatalf("reason = %q, want %s", choice.Reason, SIMReasonConv)
	}
	if choice.ParticipantID != "part-me" {
		t.Fatalf("participant = %q, want part-me", choice.ParticipantID)
	}
	if choice.Number != "+15551230002" {
		t.Fatalf("sender number = %q, want personal", choice.Number)
	}
	if choice.SIM == nil || choice.SIMNumber != 2 || choice.SIM.GetSIMNumber() != 2 {
		t.Fatalf("SIM = %+v, want participant SIM 2", choice.SIM)
	}
	if choice.SIM == business.GetSimPayload() {
		t.Fatal("selected the business SIM payload")
	}
	const wantFormat = "sender_number=+15551230002 sim_number=2 reason=conv_sim_card participant_id=part-me"
	if choice.Format() != wantFormat {
		t.Fatalf("format = %q", choice.Format())
	}
}

func TestSelectOutgoingSIM_ExplicitOverride(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	business := selfParticipant("part-biz", "+15551230001", 1)
	personal := selfParticipant("part-me", "+15551230002", 2)
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{business, personal},
		SimCard:      simCard("part-me", "+15551230002", "", 2, false),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{PreferredNumber: "(555) 123-0001"})
	if choice.Reason != SIMReasonExplicit {
		t.Fatalf("reason = %q, want %s", choice.Reason, SIMReasonExplicit)
	}
	if choice.ParticipantID != "part-biz" || choice.SIMNumber != 1 {
		t.Fatalf("got participant %s sim %d", choice.ParticipantID, choice.SIMNumber)
	}
}

func TestSelectOutgoingSIM_ExplicitMissDoesNotFallThrough(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "+15551230002")

	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
		SimCard: simCard("part-me", "+15551230002", "", 2, false),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{PreferredNumber: "+15559990000"})
	if choice.Reason != SIMReasonExplicitMiss || !choice.Unresolved() || choice.ParticipantID != "" || choice.SIM != nil {
		t.Fatalf("explicit miss must not choose another SIM: %+v", choice)
	}
}

func TestSelectOutgoingSIM_NilConvWithPreferenceIsMiss(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")
	choice := SelectOutgoingSIM(nil, OutgoingSIMOptions{PreferredNumber: "2"})
	if choice.Reason != SIMReasonExplicitMiss || !choice.Unresolved() {
		t.Fatalf("got %+v", choice)
	}
	errText := choice.RejectReaction(false, "2")
	if errText == "" {
		t.Fatal("reaction must not send when from_number has no conversation")
	}
}

func TestSelectOutgoingSIM_UnownedCardNotAttachedWhenMultipleSelves(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")
	personal := selfParticipant("part-me", "+15551230002", 0)
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 0),
			personal,
		},
		SimCard: simCard("", "", "", 9, false),
	}
	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{PreferredNumber: "+15551230002"})
	if choice.Reason != SIMReasonExplicit || choice.ParticipantID != "part-me" || choice.SIM != nil {
		t.Fatalf("unowned card must not ride along: %+v", choice)
	}
	if msg := choice.RejectReaction(true, "+15551230002"); msg == "" {
		t.Fatal("reaction must refuse a selected sender with no SIM payload")
	}
}

func TestSelectOutgoingSIM_SingleSelfUsesUnownedCardPayload(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-me", "+15551230002", 0),
		},
		SimCard: simCard("", "", "", 2, false),
	}
	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonSingle || choice.SIM == nil || choice.SIMNumber != 2 {
		t.Fatalf("single self should keep the card payload: %+v", choice)
	}
	if msg := choice.RejectReaction(true, ""); msg != "" {
		t.Fatalf("single-self reaction should be allowed, got %q", msg)
	}
}

func TestPhonesMatchInternational00Prefix(t *testing.T) {
	if !phonesMatch("0015551230002", "+15551230002") {
		t.Fatal("00 prefix did not match E.164")
	}
	if phonesMatch("0015551230002", "+15551230001") {
		t.Fatal("00 prefix matched a different number")
	}
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
	}
	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{PreferredNumber: "0015551230002"})
	if choice.Reason != SIMReasonExplicit || choice.ParticipantID != "part-me" {
		t.Fatalf("got %+v", choice)
	}
}

func TestSelectOutgoingSIM_TombstoneSurvivesNewerIncomingMessages(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")
	store, err := db.New(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })

	status := gmproto.MessageStatusType_MESSAGE_STATUS_TOMBSTONE_ACTIVE_SELF_IDENTITY_CHANGED.String()
	mustStore(t, store, &db.Message{MessageID: "good", ConversationID: "conv-1", SenderNumber: "+15551230002", TimestampMS: 100, Status: "OUTGOING_COMPLETE", IsFromMe: true})
	mustStore(t, store, &db.Message{MessageID: "bad", ConversationID: "conv-1", SenderNumber: "+15551230001", TimestampMS: 200, Status: "OUTGOING_COMPLETE", IsFromMe: true})
	mustStore(t, store, &db.Message{MessageID: "tomb", ConversationID: "conv-1", SenderNumber: "+15551230001", TimestampMS: 300, Status: status, IsFromMe: true})
	for i := 0; i < 60; i++ {
		mustStore(t, store, &db.Message{
			MessageID:      fmt.Sprintf("in-%d", i),
			ConversationID: "conv-1",
			SenderNumber:   "+15558675309",
			TimestampMS:    int64(1000 + i),
			Status:         "INCOMING_COMPLETE",
			IsFromMe:       false,
		})
	}

	conv := &gmproto.Conversation{
		ConversationID:    "conv-1",
		DefaultOutgoingID: "part-biz",
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
		SimCard: simCard("part-biz", "+15551230001", "", 1, false),
		LatestMessage: &gmproto.LatestMessage{
			LatestMessageStatus: &gmproto.LatestMessageStatus{
				Status: gmproto.MessageStatusType_INCOMING_COMPLETE,
			},
		},
	}
	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{
		Messages: OutgoingMessagesFromStore(store, "conv-1"),
	})
	if choice.Reason != SIMReasonConv || choice.ParticipantID != "part-me" || choice.SIMNumber != 2 {
		t.Fatalf("newer incoming messages hid the tombstone: %+v", choice)
	}
}

func mustStore(t *testing.T, store *db.Store, m *db.Message) {
	t.Helper()
	if err := store.UpsertMessage(m); err != nil {
		t.Fatal(err)
	}
}

func TestExplicitFromNumberRefusesNilSIMOnSendPaths(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")
	personal := selfParticipant("part-me", "+15551230002", 0)
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			personal,
		},
		SimCard: simCard("part-biz", "+15551230001", "", 1, false),
	}
	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{PreferredNumber: "+15551230002"})
	if choice.Reason != SIMReasonExplicit || choice.SIM != nil {
		t.Fatalf("setup: got %+v", choice)
	}
	for _, path := range []string{"text", "media", "draft"} {
		t.Run(path, func(t *testing.T) {
			msg := choice.RejectExplicitFromNumber("+15551230002")
			if msg == "" || !strings.Contains(msg, "NOT DELIVERED") {
				t.Fatalf("%s send would proceed without a SIM payload: %q", path, msg)
			}
		})
	}
}

func TestExplicitFromNumberAllowsMatchingSIM(t *testing.T) {
	choice := OutgoingSIM{
		ParticipantID: "part-me",
		SIM:           &gmproto.SIMPayload{SIMNumber: 2},
		Number:        "+15551230002",
		SIMNumber:     2,
		Reason:        SIMReasonExplicit,
	}
	if msg := choice.RejectExplicitFromNumber("+15551230002"); msg != "" {
		t.Fatalf("matching SIM should send, got %q", msg)
	}
	if msg := choice.RejectExplicitFromNumber(""); msg != "" {
		t.Fatalf("empty from_number should not use the explicit guard, got %q", msg)
	}
}

func TestSelectOutgoingSIM_ExplicitSIMSlot(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{PreferredNumber: "2"})
	if choice.Reason != SIMReasonExplicit || choice.ParticipantID != "part-me" || choice.SIMNumber != 2 {
		t.Fatalf("got %+v", choice)
	}
}

func TestSelectOutgoingSIM_DefaultEnvMatchesFormattedNumber(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "(555) 123-0002")

	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonDefaultEnv {
		t.Fatalf("reason = %q, want %s", choice.Reason, SIMReasonDefaultEnv)
	}
	if choice.ParticipantID != "part-me" || choice.Number != "+15551230002" {
		t.Fatalf("got participant %s number %s", choice.ParticipantID, choice.Number)
	}
}

func TestSelectOutgoingSIM_OptionDefaultBeatsEnv(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "+15551230001")

	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{DefaultNumber: "5551230002"})
	if choice.Reason != SIMReasonDefaultEnv || choice.ParticipantID != "part-me" {
		t.Fatalf("got reason %s participant %s", choice.Reason, choice.ParticipantID)
	}
}

func TestSelectOutgoingSIM_DefaultSIMData(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
		SimCard: simCard("", "", "", 2, true),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonDefaultData || choice.ParticipantID != "part-me" || choice.SIMNumber != 2 {
		t.Fatalf("got reason %s participant %s sim %d", choice.Reason, choice.ParticipantID, choice.SIMNumber)
	}
}

func TestSelectOutgoingSIM_NonDefaultSIMNumberIsConversationSIM(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "+15551230002")

	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-me", "+15551230002", 2),
			selfParticipant("part-biz", "+15551230001", 1),
		},
		SimCard: simCard("", "", "", 1, false),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonConv || choice.ParticipantID != "part-biz" || choice.SIMNumber != 1 {
		t.Fatalf("got reason %s participant %s sim %d", choice.Reason, choice.ParticipantID, choice.SIMNumber)
	}
}

func TestSelectOutgoingSIM_AmbiguousDoesNotUseFirstIsMe(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
		SimCard: simCard("", "", "", 0, false),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonAmbiguous {
		t.Fatalf("reason = %q, want %s", choice.Reason, SIMReasonAmbiguous)
	}
	if choice.ParticipantID != "" || choice.SIM != nil {
		t.Fatalf("ambiguous choice must not pick a sender: %+v", choice)
	}
	if !choice.Unresolved() {
		t.Fatal("expected unresolved choice")
	}
}

func TestSelectOutgoingSIM_SingleIsMe(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	only := selfParticipant("part-me", "+15551230002", 2)
	conv := &gmproto.Conversation{Participants: []*gmproto.Participant{only}}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonSingle || choice.ParticipantID != "part-me" || choice.SIM != only.SimPayload {
		t.Fatalf("got %+v", choice)
	}
}

func TestSelectOutgoingSIM_UsesParticipantPayloadNotMismatchedConvPayload(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	personal := selfParticipant("part-me", "+15551230002", 2)
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			personal,
		},
		SimCard: simCard("part-me", "+15551230002", "", 1, false),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.ParticipantID != "part-me" {
		t.Fatalf("participant = %s", choice.ParticipantID)
	}
	if choice.SIM != personal.SimPayload || choice.SIMNumber != 2 {
		t.Fatalf("SIM = %+v number %d, want participant payload 2", choice.SIM, choice.SIMNumber)
	}
}

func TestSelectOutgoingSIM_FallsBackToMatchingConvPayload(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	personal := selfParticipant("part-me", "+15551230002", 0)
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			personal,
		},
		SimCard: simCard("part-me", "+15551230002", "", 2, false),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.ParticipantID != "part-me" || choice.Reason != SIMReasonConv {
		t.Fatalf("got %+v", choice)
	}
	if choice.SIM == nil || choice.SIMNumber != 2 {
		t.Fatalf("expected conversation SIM payload, got %+v", choice.SIM)
	}
	if choice.SIM == personal.SimPayload {
		t.Fatal("personal participant has no payload to use")
	}
}

func TestSelectOutgoingSIM_DoesNotUseOtherSIMPayloadWhenParticipantHasNone(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	personal := selfParticipant("part-me", "+15551230002", 0)
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			personal,
		},
		SimCard: simCard("part-biz", "+15551230001", "", 1, false),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{PreferredNumber: "+15551230002"})
	if choice.Reason != SIMReasonExplicit || choice.ParticipantID != "part-me" {
		t.Fatalf("got %+v", choice)
	}
	if choice.SIM != nil {
		t.Fatalf("must not attach the other SIM payload: %+v", choice.SIM)
	}
}

func TestSelectOutgoingSIM_TombstoneIgnoresFlippedOutgoingID(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	conv := &gmproto.Conversation{
		DefaultOutgoingID: "part-biz",
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
		SimCard:       simCard("part-me", "+15551230002", "", 2, false),
		LatestMessage: identityChangedLatest(),
	}
	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{
		Messages: []OutgoingSIMMessage{{
			Status:       "OUTGOING_COMPLETE",
			IsFromMe:     true,
			SenderNumber: "+15551230001",
			TimestampMS:  200,
		}},
	})
	if choice.Reason != SIMReasonConv || choice.ParticipantID != "part-me" || choice.SIMNumber != 2 {
		t.Fatalf("got reason %s participant %s sim %d", choice.Reason, choice.ParticipantID, choice.SIMNumber)
	}
}

func TestSelectOutgoingSIM_TombstoneHistoryRestoresPreChangeSIM(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	conv := &gmproto.Conversation{
		DefaultOutgoingID: "part-biz",
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
		// SIM card flipped with the bad send.
		SimCard: simCard("part-biz", "+15551230001", "", 1, false),
	}
	status := gmproto.MessageStatusType_MESSAGE_STATUS_TOMBSTONE_ACTIVE_SELF_IDENTITY_CHANGED.String()
	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{
		Messages: []OutgoingSIMMessage{
			{Status: "OUTGOING_COMPLETE", IsFromMe: true, SenderNumber: "+15551230002", TimestampMS: 100},
			{Status: "OUTGOING_COMPLETE", IsFromMe: true, SenderNumber: "+15551230001", TimestampMS: 200},
			{Status: status, IsFromMe: true, SenderNumber: "+15551230001", TimestampMS: 300},
		},
	})
	if choice.Reason != SIMReasonConv || choice.ParticipantID != "part-me" || choice.SIMNumber != 2 {
		t.Fatalf("got reason %s participant %s sim %d", choice.Reason, choice.ParticipantID, choice.SIMNumber)
	}
}

func TestSelectOutgoingSIM_TombstoneWithoutHistoryUsesDefaultEnv(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "+1 (555) 123-0002")

	conv := &gmproto.Conversation{
		DefaultOutgoingID: "part-biz",
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
		SimCard:       simCard("part-biz", "+15551230001", "", 1, false),
		LatestMessage: identityChangedLatest(),
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonDefaultEnv || choice.ParticipantID != "part-me" {
		t.Fatalf("got reason %s participant %s", choice.Reason, choice.ParticipantID)
	}
}

func TestSelectOutgoingSIM_DefaultOutgoingIDWhenNoTombstone(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "+15551230001")

	conv := &gmproto.Conversation{
		DefaultOutgoingID: "part-me",
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonConv || choice.ParticipantID != "part-me" {
		t.Fatalf("got reason %s participant %s", choice.Reason, choice.ParticipantID)
	}
}

func TestSelectOutgoingSIM_SIMParticipantID(t *testing.T) {
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			selfParticipant("part-me", "+15551230002", 2),
		},
		SimCard: &gmproto.SIMCard{
			SIMParticipant: &gmproto.SIMParticipant{ID: "part-me"},
		},
	}

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	if choice.Reason != SIMReasonConv || choice.ParticipantID != "part-me" || choice.SIMNumber != 2 {
		t.Fatalf("got %+v", choice)
	}
}

func TestBuildSendPayloadUsesSelectedIdentity(t *testing.T) {
	personal := selfParticipant("part-me", "+15551230002", 2)
	conv := &gmproto.Conversation{
		Participants: []*gmproto.Participant{
			selfParticipant("part-biz", "+15551230001", 1),
			personal,
		},
		SimCard: simCard("part-me", "+15551230002", "", 9, false),
	}
	t.Setenv("PHONEPI_DEFAULT_SIM_NUMBER", "")

	choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{})
	payload := buildSendPayload("conv-1", "hello", choice.ParticipantID, choice.SIM)
	if payload.GetMessagePayload().GetParticipantID() != "part-me" {
		t.Fatalf("participantID = %q", payload.GetMessagePayload().GetParticipantID())
	}
	if payload.GetSIMPayload() == nil || payload.GetSIMPayload().GetSIMNumber() != 2 {
		t.Fatalf("SIM payload = %+v", payload.GetSIMPayload())
	}
	if payload.GetSIMPayload().GetSIMNumber() == conv.GetSimCard().GetSIMData().GetSIMPayload().GetSIMNumber() {
		t.Fatal("send payload used the conversation SIM number instead of the chosen participant")
	}
}

func selfParticipant(id, number string, simNumber int32) *gmproto.Participant {
	p := &gmproto.Participant{
		ID: &gmproto.SmallInfo{
			Type:          gmproto.IdentifierType_PHONE,
			Number:        number,
			ParticipantID: id,
		},
		IsMe:            true,
		FormattedNumber: number,
	}
	if simNumber > 0 {
		p.SimPayload = &gmproto.SIMPayload{SIMNumber: simNumber}
	}
	return p
}

func simCard(participantID, international, formatted string, simNumber int32, isDefault bool) *gmproto.SIMCard {
	card := &gmproto.SIMCard{
		SIMData: &gmproto.SIMData{
			Bool1:                    isDefault,
			InternationalPhoneNumber: international,
			FormattedPhoneNumber:     formatted,
		},
	}
	if simNumber > 0 {
		card.SIMData.SIMPayload = &gmproto.SIMPayload{SIMNumber: simNumber}
	}
	if participantID != "" {
		card.SIMParticipant = &gmproto.SIMParticipant{ID: participantID}
	}
	return card
}

func identityChangedLatest() *gmproto.LatestMessage {
	return &gmproto.LatestMessage{
		LatestMessageStatus: &gmproto.LatestMessageStatus{
			Status: gmproto.MessageStatusType_MESSAGE_STATUS_TOMBSTONE_ACTIVE_SELF_IDENTITY_CHANGED,
		},
	}
}

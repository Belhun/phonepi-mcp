package tools

import (
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"strings"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"

	"github.com/maxghenis/openmessage/internal/db"
)

const (
	// SIMReasonExplicit means the caller passed from_number or a SIM slot.
	SIMReasonExplicit = "explicit_override"
	// SIMReasonExplicitMiss means the requested sender matched no isMe participant.
	SIMReasonExplicitMiss = "explicit_override_miss"
	// SIMReasonConv means the conversation SIM card, its participant, or its outgoing id.
	SIMReasonConv = "conv_sim_card"
	// SIMReasonDefaultEnv means PHONEPI_DEFAULT_SIM_NUMBER matched an isMe participant.
	SIMReasonDefaultEnv = "default_sim_env"
	// SIMReasonDefaultData means SIMData.bool1 (the default flag) plus a unique SIM number.
	SIMReasonDefaultData = "default_sim_data"
	// SIMReasonSingle means the conversation has one isMe participant.
	SIMReasonSingle = "single_is_me"
	// SIMReasonAmbiguous means more than one isMe participant and no SIM signal.
	SIMReasonAmbiguous = "ambiguous"
	// SIMReasonNone means the conversation has no isMe participant.
	SIMReasonNone = "none"

	defaultSIMEnv = "PHONEPI_DEFAULT_SIM_NUMBER"
)

// identityChangedStatus matches the status string stored for a self-identity tombstone.
var identityChangedStatus = gmproto.MessageStatusType_MESSAGE_STATUS_TOMBSTONE_ACTIVE_SELF_IDENTITY_CHANGED.String()

// OutgoingSIM is the self identity chosen for a send or reaction.
type OutgoingSIM struct {
	ParticipantID string
	SIM           *gmproto.SIMPayload
	Number        string
	SIMNumber     int32
	Reason        string
}

// RejectReaction reports why a reaction must not be sent.
// Text sends can keep a participant id with no SIM payload. Reactions cannot.
// A request with no conversation and no from_number keeps the old nil-SIM path.
func (c OutgoingSIM) RejectReaction(hasConversation bool, fromNumber string) string {
	if strings.TrimSpace(fromNumber) != "" && (!hasConversation || c.Unresolved() || c.SIM == nil) {
		return fmt.Sprintf("from_number was not applied (reason=%s). Pass conversation_id for a thread whose SIM payload matches that sender.", c.Reason)
	}
	if hasConversation && c.Unresolved() {
		return fmt.Sprintf("could not choose an outgoing SIM (reason=%s). Set PHONEPI_DEFAULT_SIM_NUMBER or pass from_number.", c.Reason)
	}
	if hasConversation && c.SIM == nil && c.Reason != SIMReasonSingle && c.Reason != SIMReasonNone {
		return fmt.Sprintf("reaction has no SIM payload for the selected sender (reason=%s)", c.Reason)
	}
	return ""
}

// Unresolved reports that no self identity was chosen.
func (c OutgoingSIM) Unresolved() bool {
	switch c.Reason {
	case SIMReasonAmbiguous, SIMReasonNone, SIMReasonExplicitMiss, "":
		return true
	default:
		return c.ParticipantID == "" && c.SIM == nil
	}
}

// Format is the stable sender line used in logs and dry-run output.
func (c OutgoingSIM) Format() string {
	return fmt.Sprintf("sender_number=%s sim_number=%d reason=%s participant_id=%s",
		c.Number, c.SIMNumber, c.Reason, c.ParticipantID)
}

// OutgoingSIMMessage is stored message metadata used to avoid a flipped self identity.
type OutgoingSIMMessage struct {
	Status        string
	IsFromMe      bool
	SenderNumber  string
	ParticipantID string
	TimestampMS   int64
}

// OutgoingSIMOptions carries an explicit override and optional thread history.
// An empty DefaultNumber reads PHONEPI_DEFAULT_SIM_NUMBER.
type OutgoingSIMOptions struct {
	PreferredNumber string
	DefaultNumber   string
	Messages        []OutgoingSIMMessage
}

// SelectOutgoingSIM chooses which isMe identity a send should use.
//
// Priority:
//  1. explicit_override: PreferredNumber matches a phone or a 1-2 digit SIM slot.
//     A preference that matches nobody is explicit_override_miss and is not sent.
//  2. conv_sim_card: conversation SIM phone, SIM participant id, non-default SIM
//     number, pre-tombstone self, or defaultOutgoingID when no identity-change
//     tombstone is present.
//  3. default_sim_env: PHONEPI_DEFAULT_SIM_NUMBER.
//  4. default_sim_data: SIMData.bool1 is set and one isMe SIM number matches the card.
//  5. single_is_me: only one isMe participant.
//
// MESSAGE_STATUS_TOMBSTONE_ACTIVE_SELF_IDENTITY_CHANGED means a previous send
// changed the active self. defaultOutgoingID and a SIM card that now points at
// that same self are ignored. An earlier from-me number, other than that
// flipped self, is kept as the thread SIM.
func SelectOutgoingSIM(conv *gmproto.Conversation, opt OutgoingSIMOptions) OutgoingSIM {
	if strings.TrimSpace(opt.DefaultNumber) == "" {
		opt.DefaultNumber = strings.TrimSpace(os.Getenv(defaultSIMEnv))
	}
	if conv == nil {
		if strings.TrimSpace(opt.PreferredNumber) != "" {
			return OutgoingSIM{Reason: SIMReasonExplicitMiss}
		}
		return OutgoingSIM{Reason: SIMReasonNone}
	}
	selves := selfParticipants(conv)
	if len(selves) == 0 {
		return OutgoingSIM{Reason: SIMReasonNone}
	}

	if pref := strings.TrimSpace(opt.PreferredNumber); pref != "" {
		if p := matchPreferred(selves, pref); p != nil {
			return choiceFrom(p, conv, selves, SIMReasonExplicit)
		}
		return OutgoingSIM{Reason: SIMReasonExplicitMiss}
	}

	tombstone, tombTS := identityChange(conv, opt.Messages)
	var flipped *gmproto.Participant
	if tombstone {
		flipped = matchIdentity(selves, conv.GetDefaultOutgoingID())
	}

	if p := matchSimCardPhoneOrParticipant(conv, selves); p != nil && !sameParticipant(p, flipped) {
		return choiceFrom(p, conv, selves, SIMReasonConv)
	}
	if p := uniqueSIMNumber(conv, selves, flipped); p != nil && !conv.GetSimCard().GetSIMData().GetBool1() {
		return choiceFrom(p, conv, selves, SIMReasonConv)
	}
	if tombstone {
		if p := historicalSelf(selves, opt.Messages, tombTS, flipped); p != nil {
			return choiceFrom(p, conv, selves, SIMReasonConv)
		}
	} else if p := matchIdentity(selves, conv.GetDefaultOutgoingID()); p != nil {
		return choiceFrom(p, conv, selves, SIMReasonConv)
	}
	if p := matchNumber(selves, opt.DefaultNumber); p != nil {
		return choiceFrom(p, conv, selves, SIMReasonDefaultEnv)
	}
	if p := uniqueSIMNumber(conv, selves, flipped); p != nil && conv.GetSimCard().GetSIMData().GetBool1() {
		return choiceFrom(p, conv, selves, SIMReasonDefaultData)
	}
	if len(selves) == 1 {
		return choiceFrom(selves[0], conv, selves, SIMReasonSingle)
	}
	return OutgoingSIM{Reason: SIMReasonAmbiguous}
}

// LogOutgoingSIM records the chosen sender number and why it was chosen.
func LogOutgoingSIM(logger zerolog.Logger, conversationID string, choice OutgoingSIM) {
	logger.Info().
		Str("conversation_id", conversationID).
		Str("sender_number", choice.Number).
		Int32("sim_number", choice.SIMNumber).
		Str("reason", choice.Reason).
		Str("participant_id", choice.ParticipantID).
		Msg("selected outgoing SIM")
}

// OutgoingMessagesFromStore loads the identity-change tombstone and the from-me
// messages before it. Newer incoming rows cannot push that tombstone out of view.
func OutgoingMessagesFromStore(store *db.Store, conversationID string) []OutgoingSIMMessage {
	if store == nil || conversationID == "" {
		return nil
	}
	msgs, err := store.MessagesBeforeIdentityChange(conversationID, identityChangedStatus)
	if err != nil || len(msgs) == 0 {
		return nil
	}
	out := make([]OutgoingSIMMessage, 0, len(msgs))
	for _, m := range msgs {
		if m == nil {
			continue
		}
		out = append(out, OutgoingSIMMessage{
			Status:       m.Status,
			IsFromMe:     m.IsFromMe,
			SenderNumber: m.SenderNumber,
			TimestampMS:  m.TimestampMS,
		})
	}
	return out
}

// normalizePhoneNumber formats US numbers as E.164 (+1...) when possible.
func normalizePhoneNumber(phone string) string {
	phone = strings.TrimSpace(phone)
	if phone == "" {
		return phone
	}
	if strings.HasPrefix(phone, "+") {
		return phone
	}
	digits := phoneDigits(phone)
	switch len(digits) {
	case 10:
		return "+1" + digits
	case 11:
		if digits[0] == '1' {
			return "+" + digits
		}
	}
	return phone
}

// buildSendPayload matches the web UI send path (MessageInfo array, TmpID, SIM).
func buildSendPayload(conversationID, message, participantID string, sim *gmproto.SIMPayload) *gmproto.SendMessageRequest {
	tmpID := fmt.Sprintf("tmp_%012d", rand.Int63n(1e12))
	return &gmproto.SendMessageRequest{
		ConversationID: conversationID,
		MessagePayload: &gmproto.MessagePayload{
			TmpID: tmpID,
			MessageInfo: []*gmproto.MessageInfo{{
				Data: &gmproto.MessageInfo_MessageContent{
					MessageContent: &gmproto.MessageContent{
						Content: message,
					},
				},
			}},
			ConversationID: conversationID,
			ParticipantID:  participantID,
			TmpID2:         tmpID,
		},
		SIMPayload: sim,
		TmpID:      tmpID,
	}
}

func selfParticipants(conv *gmproto.Conversation) []*gmproto.Participant {
	var out []*gmproto.Participant
	for _, p := range conv.GetParticipants() {
		if p.GetIsMe() {
			out = append(out, p)
		}
	}
	return out
}

func choiceFrom(p *gmproto.Participant, conv *gmproto.Conversation, selves []*gmproto.Participant, reason string) OutgoingSIM {
	sim := payloadFor(p, conv, selves)
	var simNumber int32
	if sim != nil {
		simNumber = sim.GetSIMNumber()
	}
	return OutgoingSIM{
		ParticipantID: participantIdentity(p),
		SIM:           sim,
		Number:        senderNumber(p, conv, selves),
		SIMNumber:     simNumber,
		Reason:        reason,
	}
}

func participantIdentity(p *gmproto.Participant) string {
	if id := p.GetID().GetParticipantID(); id != "" {
		return id
	}
	return p.GetID().GetNumber()
}

func senderNumber(p *gmproto.Participant, conv *gmproto.Conversation, selves []*gmproto.Participant) string {
	if n := p.GetID().GetNumber(); n != "" {
		return n
	}
	if n := p.GetFormattedNumber(); n != "" {
		return n
	}
	if sameParticipant(matchSimCardPhoneOrParticipant(conv, selves), p) || sameParticipant(uniqueSIMNumber(conv, selves, nil), p) {
		data := conv.GetSimCard().GetSIMData()
		if n := data.GetInternationalPhoneNumber(); n != "" {
			return n
		}
		return data.GetFormattedPhoneNumber()
	}
	return ""
}

func payloadFor(chosen *gmproto.Participant, conv *gmproto.Conversation, selves []*gmproto.Participant) *gmproto.SIMPayload {
	if sim := chosen.GetSimPayload(); sim != nil {
		return sim
	}
	convSim := conv.GetSimCard().GetSIMData().GetSIMPayload()
	if convSim == nil {
		return nil
	}
	owner := simCardOwner(conv, selves)
	if sameParticipant(owner, chosen) || (owner == nil && len(selves) == 1) {
		return convSim
	}
	return nil
}

func simCardOwner(conv *gmproto.Conversation, selves []*gmproto.Participant) *gmproto.Participant {
	if p := matchSimCardPhoneOrParticipant(conv, selves); p != nil {
		return p
	}
	return uniqueSIMNumber(conv, selves, nil)
}

func matchPreferred(selves []*gmproto.Participant, preferred string) *gmproto.Participant {
	if p := matchNumber(selves, preferred); p != nil {
		return p
	}
	digits := phoneDigits(preferred)
	if len(digits) == 0 || len(digits) > 2 {
		return nil
	}
	slot, err := strconv.ParseInt(digits, 10, 32)
	if err != nil || slot == 0 {
		return nil
	}
	var hit *gmproto.Participant
	for _, p := range selves {
		if p.GetSimPayload().GetSIMNumber() != int32(slot) {
			continue
		}
		if hit != nil {
			return nil
		}
		hit = p
	}
	return hit
}

func matchNumber(selves []*gmproto.Participant, number string) *gmproto.Participant {
	if strings.TrimSpace(number) == "" {
		return nil
	}
	for _, p := range selves {
		if phonesMatch(p.GetID().GetNumber(), number) || phonesMatch(p.GetFormattedNumber(), number) {
			return p
		}
	}
	return nil
}

func matchIdentity(selves []*gmproto.Participant, id string) *gmproto.Participant {
	if id == "" {
		return nil
	}
	for _, p := range selves {
		if p.GetID().GetParticipantID() == id || p.GetID().GetNumber() == id {
			return p
		}
	}
	return nil
}

func matchSimCardPhoneOrParticipant(conv *gmproto.Conversation, selves []*gmproto.Participant) *gmproto.Participant {
	data := conv.GetSimCard().GetSIMData()
	if data != nil {
		for _, candidate := range []string{data.GetInternationalPhoneNumber(), data.GetFormattedPhoneNumber()} {
			if p := matchNumber(selves, candidate); p != nil {
				return p
			}
		}
	}
	simPart := conv.GetSimCard().GetSIMParticipant().GetID()
	if p := matchIdentity(selves, simPart); p != nil {
		return p
	}
	return matchNumber(selves, simPart)
}

func uniqueSIMNumber(conv *gmproto.Conversation, selves []*gmproto.Participant, skip *gmproto.Participant) *gmproto.Participant {
	want := conv.GetSimCard().GetSIMData().GetSIMPayload().GetSIMNumber()
	if want == 0 {
		return nil
	}
	var hit *gmproto.Participant
	for _, p := range selves {
		if sameParticipant(p, skip) || p.GetSimPayload().GetSIMNumber() != want {
			continue
		}
		if hit != nil {
			return nil
		}
		hit = p
	}
	return hit
}

func sameParticipant(a, b *gmproto.Participant) bool {
	return a != nil && a == b
}

func identityChange(conv *gmproto.Conversation, msgs []OutgoingSIMMessage) (bool, int64) {
	present := conv.GetLatestMessage().GetLatestMessageStatus().GetStatus() ==
		gmproto.MessageStatusType_MESSAGE_STATUS_TOMBSTONE_ACTIVE_SELF_IDENTITY_CHANGED
	var earliest int64
	hasTS := false
	for _, m := range msgs {
		if m.Status != identityChangedStatus {
			continue
		}
		present = true
		if !hasTS || m.TimestampMS < earliest {
			earliest = m.TimestampMS
			hasTS = true
		}
	}
	if !hasTS {
		return present, 0
	}
	return true, earliest
}

func historicalSelf(selves []*gmproto.Participant, msgs []OutgoingSIMMessage, tombTS int64, flipped *gmproto.Participant) *gmproto.Participant {
	if flipped == nil || tombTS == 0 {
		return nil
	}
	var best *gmproto.Participant
	var bestTS int64
	found := false
	for _, m := range msgs {
		if !m.IsFromMe || m.TimestampMS >= tombTS || m.Status == identityChangedStatus {
			continue
		}
		p := matchNumber(selves, m.SenderNumber)
		if p == nil {
			p = matchIdentity(selves, m.ParticipantID)
		}
		if p == nil || sameParticipant(p, flipped) {
			continue
		}
		if !found || m.TimestampMS >= bestTS {
			best = p
			bestTS = m.TimestampMS
			found = true
		}
	}
	return best
}

func phoneDigits(phone string) string {
	var b strings.Builder
	for _, r := range phone {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func phoneKey(phone string) string {
	digits := phoneDigits(phone)
	if strings.HasPrefix(digits, "00") && len(digits) > 4 {
		digits = digits[2:]
	}
	if len(digits) == 10 {
		return "1" + digits
	}
	return digits
}

func phonesMatch(a, b string) bool {
	ka, kb := phoneKey(a), phoneKey(b)
	return ka != "" && ka == kb
}

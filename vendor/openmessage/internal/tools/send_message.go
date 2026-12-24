package tools

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/mark3labs/mcp-go/mcp"
	"github.com/mark3labs/mcp-go/server"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"

	"github.com/maxghenis/openmessage/internal/app"
	"github.com/maxghenis/openmessage/internal/db"
)

func sendMessageTool() mcp.Tool {
	return mcp.NewTool("send_message",
		mcp.WithDescription("Send a text message (SMS/RCS) to a phone number. Returns delivery status from Google Messages; success means the bridge accepted the send, not merely that the RPC completed."),
		mcp.WithString("phone_number", mcp.Required(), mcp.Description("Recipient phone number with country code (e.g., +15551230000)")),
		mcp.WithString("message", mcp.Required(), mcp.Description("Message text to send")),
		mcp.WithString("conversation_id", mcp.Description("Optional existing conversation ID (helps dual-SIM routing; from list_conversations)")),
		mcp.WithString("from_number", mcp.Description("Optional sender phone number or SIM slot. Overrides conversation SIM selection.")),
		mcp.WithBoolean("dry_run", mcp.Description("If true, report the selected sender number and do not send.")),
		mcp.WithDestructiveHintAnnotation(false),
		mcp.WithIdempotentHintAnnotation(false),
	)
}

func sendMessageHandler(a *app.App) server.ToolHandlerFunc {
	return func(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		args := req.GetArguments()
		phone := normalizePhoneNumber(strArg(args, "phone_number"))
		message := strArg(args, "message")
		conversationID := strArg(args, "conversation_id")
		fromNumber := strArg(args, "from_number")
		var dryRaw any
		dryPresent := false
		if args != nil {
			dryRaw, dryPresent = args["dry_run"]
		}
		dryRun, dryErr := ParseDryRun(dryRaw, dryPresent)
		if dryErr != nil {
			return errorResult("NOT DELIVERED: invalid dry_run. The message was not sent."), nil
		}

		if phone == "" {
			return errorResult("phone_number is required"), nil
		}
		if message == "" {
			return errorResult("message is required"), nil
		}
		if a.Client == nil {
			return errorResult("not connected to Google Messages"), nil
		}

		var conv *gmproto.Conversation
		var err error

		if conversationID != "" {
			conv, err = a.Client.GM.GetConversation(ctx, conversationID)
			if err != nil {
				return errorResult(fmt.Sprintf("failed to load conversation %s: %v", conversationID, err)), nil
			}
		} else {
			convResp, convErr := a.Client.GM.GetOrCreateConversation(ctx, &gmproto.GetOrCreateConversationRequest{
				Numbers: []*gmproto.ContactNumber{{
					MysteriousInt: 7,
					Number:        phone,
					Number2:       phone,
				}},
			})
			if convErr != nil {
				return errorResult(fmt.Sprintf("failed to get/create conversation: %v", convErr)), nil
			}
			conv = convResp.GetConversation()
			if conv == nil {
				return errorResult("no conversation returned"), nil
			}
			conversationID = conv.GetConversationID()
			// Refresh full conversation for participant + SIM metadata.
			if full, fullErr := a.Client.GM.GetConversation(ctx, conversationID); fullErr == nil && full != nil {
				conv = full
			}
		}

		choice := SelectOutgoingSIM(conv, OutgoingSIMOptions{
			PreferredNumber: fromNumber,
			Messages:        OutgoingMessagesFromStore(a.Store, conversationID),
		})
		LogOutgoingSIM(a.Logger, conversationID, choice)
		if dryRun {
			return textResult(fmt.Sprintf(
				"DRY RUN: not sent.\n%s\nconversation_id: %s\nphone: %s",
				choice.Format(), conversationID, phone,
			)), nil
		}
		if msg := choice.RejectExplicitFromNumber(fromNumber); msg != "" {
			return errorResult(msg), nil
		}
		if choice.Unresolved() {
			return errorResult(fmt.Sprintf(
				"NOT DELIVERED: could not choose an outgoing SIM (reason=%s). Set PHONEPI_DEFAULT_SIM_NUMBER or pass from_number. conversation_id=%s phone=%s.",
				choice.Reason, conversationID, phone,
			)), nil
		}
		participantID, sim := choice.ParticipantID, choice.SIM
		payload := buildSendPayload(conversationID, message, participantID, sim)

		resp, err := a.Client.GM.SendMessage(ctx, payload)
		if err != nil {
			return errorResult(fmt.Sprintf("send failed (transport error): %v", err)), nil
		}

		status := resp.GetStatus()
		statusName := status.String()
		if status != gmproto.SendMessageResponse_SUCCESS {
			hint := sendFailureHint(sim == nil)
			return errorResult(fmt.Sprintf(
				"NOT DELIVERED: Google Messages rejected the send (status=%s). conversation_id=%s phone=%s. %s %s",
				statusName, conversationID, phone, choice.Format(), hint,
			)), nil
		}

		now := time.Now().UnixMilli()
		if a.Store != nil {
			_ = a.Store.UpsertMessage(&db.Message{
				MessageID:      payload.TmpID,
				ConversationID: conversationID,
				Body:           message,
				IsFromMe:       true,
				TimestampMS:    now,
				Status:         "OUTGOING_SENDING",
			})
			_ = a.Store.UpdateConversationTimestamp(conversationID, now)
		}

		return textResult(fmt.Sprintf(
			"DELIVERED: Google Messages accepted the send (status=%s).\nconversation_id: %s\nphone: %s\nmessage_id: %s\n%s\n\nThe message should appear in the thread on your phone shortly. If it does not, open http://localhost:11042 and check the conversation.",
			statusName, conversationID, phone, payload.TmpID, choice.Format(),
		)), nil
	}
}

func sendFailureHint(missingSIM bool) string {
	parts := []string{
		"The message was not sent.",
	}
	if missingSIM {
		parts = append(parts, "No active SIM was resolved for this conversation (common on dual-SIM phones).")
	}
	parts = append(parts,
		"Try gm_draft_message with conversation_id so the user can send from the web UI, or send manually at http://localhost:11042.",
	)
	return strings.Join(parts, " ")
}

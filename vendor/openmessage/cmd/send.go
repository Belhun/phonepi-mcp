package cmd

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"

	"github.com/maxghenis/openmessage/internal/app"
	"github.com/maxghenis/openmessage/internal/tools"
)

func RunSend(logger zerolog.Logger, conversationID, message string) error {
	a, err := app.New(logger)
	if err != nil {
		return fmt.Errorf("init app: %w", err)
	}
	defer a.Close()

	if err := a.LoadAndConnect(); err != nil {
		return fmt.Errorf("connect: %w", err)
	}

	conv, err := a.Client.GM.GetConversation(context.Background(), conversationID)
	if err != nil {
		return fmt.Errorf("get conversation: %w", err)
	}
	if conv == nil {
		return fmt.Errorf("conversation %s not found", conversationID)
	}
	choice := tools.SelectOutgoingSIM(conv, tools.OutgoingSIMOptions{
		Messages: tools.OutgoingMessagesFromStore(a.Store, conversationID),
	})
	tools.LogOutgoingSIM(logger, conversationID, choice)
	if choice.Unresolved() {
		return fmt.Errorf("could not resolve outgoing SIM for %s (reason=%s)", conversationID, choice.Reason)
	}

	tmpID := uuid.NewString()
	_, err = a.Client.GM.SendMessage(context.Background(), &gmproto.SendMessageRequest{
		ConversationID: conversationID,
		TmpID:          tmpID,
		MessagePayload: &gmproto.MessagePayload{
			TmpID:          tmpID,
			TmpID2:         tmpID,
			ConversationID: conversationID,
			ParticipantID:  choice.ParticipantID,
			MessageInfo: []*gmproto.MessageInfo{
				{
					Data: &gmproto.MessageInfo_MessageContent{
						MessageContent: &gmproto.MessageContent{
							Content: message,
						},
					},
				},
			},
		},
		SIMPayload: choice.SIM,
	})
	if err != nil {
		return fmt.Errorf("send: %w", err)
	}

	logger.Info().Str("conversation", conversationID).Msg("Message sent")
	return nil
}

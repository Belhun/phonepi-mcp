package cmd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"

	"github.com/maxghenis/openmessage/internal/app"
	"github.com/maxghenis/openmessage/internal/client"
)

const cookiesInputFile = "cookies-input.txt"

func RunPairGoogle(logger zerolog.Logger) error {
	dataDir := app.DefaultDataDir()
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return fmt.Errorf("create data dir: %w", err)
	}

	inputPath := filepath.Join(dataDir, cookiesInputFile)
	raw, err := os.ReadFile(inputPath)
	if err != nil {
		return fmt.Errorf("read %s: %w (paste cookies in Settings first)", cookiesInputFile, err)
	}
	defer os.Remove(inputPath)

	pairInput, err := ParseGooglePairInput(string(raw))
	if err != nil {
		writePairState(PairState{State: "error", Mode: "google", Error: err.Error()})
		return err
	}

	sessionPath := filepath.Join(dataDir, "session.json")
	writePairState(PairState{State: "starting", Mode: "google"})

	cli := client.NewForPairing(logger)
	cli.GM.AuthData.SetCookies(pairInput.Cookies)

	hasBotGuard := pairInput.BotGuardToken != nil
	logger.Info().
		Int("cookie_count", len(pairInput.Cookies)).
		Bool("botguard_token_present", hasBotGuard).
		Msg("Starting Google account pairing")

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-sigCh
		cancel()
		cli.GM.Disconnect()
	}()

	if err := cli.GM.FetchConfig(ctx); err != nil {
		msg := fmt.Sprintf("Google config fetch failed: %v", err)
		writePairState(PairState{State: "error", Mode: "google", Error: msg})
		return fmt.Errorf("%s", msg)
	}

	cli.GM.SetEventHandler(func(evt any) {
		switch evt := evt.(type) {
		case *events.ListenFatalError:
			logger.Error().Err(evt.Error).Msg("Fatal error during Google pairing")
		default:
			logger.Debug().Type("type", evt).Msg("Event during Google pairing")
		}
	})

	emoji, ps, err := cli.GM.StartGaiaPairing(ctx, ctx, pairInput.BotGuardToken)
	if err != nil {
		cli.GM.Disconnect()
		logGaiaError(logger, err)
		msg := gaiaPairingError(err)
		writePairState(PairState{State: "error", Mode: "google", Error: msg})
		return fmt.Errorf("%s", msg)
	}

	logger.Info().Str("emoji", emoji).Msg("Tap this emoji on your phone")
	writePairState(PairState{State: "emoji_wait", Mode: "google", Emoji: emoji})
	fmt.Println("EMOJI:", emoji)

	phoneID, err := cli.GM.FinishGaiaPairing(ctx, ps)
	cli.GM.Disconnect()
	if err != nil {
		logGaiaError(logger, err)
		msg := gaiaPairingError(err)
		writePairState(PairState{State: "error", Mode: "google", Error: msg})
		return fmt.Errorf("%s", msg)
	}
	logger.Info().Str("phone_id", phoneID).Msg("Google pairing confirmed on phone")

	sessionData, err := cli.SessionData()
	if err != nil {
		writePairState(PairState{State: "error", Mode: "google", Error: err.Error()})
		return fmt.Errorf("get session data: %w", err)
	}
	if err := client.SaveSession(sessionPath, sessionData); err != nil {
		writePairState(PairState{State: "error", Mode: "google", Error: err.Error()})
		return fmt.Errorf("save session: %w", err)
	}

	writePairState(PairState{State: "paired", Mode: "google"})
	fmt.Println("Session saved to", sessionPath)
	if hint := os.Getenv("OPENMESSAGES_SERVE_HINT"); hint != "" {
		fmt.Println(hint)
	} else {
		fmt.Println("You can now run: openmessage serve")
	}
	return nil
}

func extractTachyonErrorCode(err error) int64 {
	var reqErr events.RequestError
	if !errors.As(err, &reqErr) || reqErr.Data == nil {
		return 0
	}
	for _, class := range reqErr.Data.GetClass() {
		if te := class.GetTachyonError(); te != nil && te.GetCode() != 0 {
			return te.GetCode()
		}
	}
	return 0
}

func logGaiaError(logger zerolog.Logger, err error) {
	evt := logger.Error().Err(err)
	if code := extractTachyonErrorCode(err); code != 0 {
		evt = evt.Int64("tachyon_error", code)
	}
	if errors.Is(err, events.ErrAttestationRequired) {
		evt = evt.Bool("attestation_required", true)
	}
	evt.Msg("Google Gaia pairing failed")
}

func gaiaPairingError(err error) string {
	switch {
	case err == nil:
		return ""
	case err.Error() == "gaia pairing requires cookies":
		return "Google cookies missing or expired. Paste a fresh cURL from a Firefox private window."
	case errors.Is(err, events.ErrAttestationRequired):
		return fmt.Sprintf("Google pairing requires BotGuard browser attestation (tachyon_error=49): %v", err)
	default:
		if code := extractTachyonErrorCode(err); code != 0 {
			return fmt.Sprintf("%v (tachyon_error=%d)", err, code)
		}
		return err.Error()
	}
}

// WriteCookiesInput stores raw cookie input for pair-google.
func WriteCookiesInput(dataDir, raw string) error {
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dataDir, cookiesInputFile), []byte(raw), 0o600)
}

// ReadPairStateJSON returns the current pair-status.json contents for tests.
func ReadPairStateJSON(dataDir string) (PairState, error) {
	b, err := os.ReadFile(filepath.Join(dataDir, "pair-status.json"))
	if err != nil {
		return PairState{}, err
	}
	var state PairState
	if err := json.Unmarshal(b, &state); err != nil {
		return PairState{}, err
	}
	return state, nil
}

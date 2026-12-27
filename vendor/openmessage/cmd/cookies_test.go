package cmd

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
)

func TestParseGoogleCookiesJSON(t *testing.T) {
	raw := `{"SID":"a","HSID":"b","SSID":"c","OSID":"d","APISID":"e","SAPISID":"f"}`
	got, err := ParseGoogleCookiesInput(raw)
	if err != nil {
		t.Fatal(err)
	}
	if got["SID"] != "a" || got["OSID"] != "d" {
		t.Fatalf("unexpected cookies: %#v", got)
	}
}

func TestParseGoogleCookiesFromWindowsCurl(t *testing.T) {
	raw := `curl.exe ^"https://messages.google.com/web/config?pli=1^" ^
  -H ^"Cookie: SID=sidval; HSID=hsidval; SSID=ssidval; OSID=osidval; APISID=apisidval; SAPISID=sapisidval^" ^
  -H ^"User-Agent: Mozilla/5.0^"`
	got, err := ParseGoogleCookiesInput(raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range requiredGoogleCookies {
		if got[name] == "" {
			t.Fatalf("missing %s in %#v", name, got)
		}
	}
	if got["SID"] != "sidval" {
		t.Fatalf("SID=%q", got["SID"])
	}
}

func TestParseGoogleCookiesFromSingleQuotedCurl(t *testing.T) {
	raw := `curl 'https://messages.google.com/web/config' -H 'Cookie: SID=sidval; HSID=hsidval; SSID=ssidval; OSID=osidval; APISID=apisidval; SAPISID=sapisidval'`
	got, err := ParseGoogleCookiesInput(raw)
	if err != nil {
		t.Fatal(err)
	}
	if got["SAPISID"] != "sapisidval" {
		t.Fatalf("SAPISID=%q", got["SAPISID"])
	}
}

func TestParseGoogleCookiesMissingRequired(t *testing.T) {
	_, err := ParseGoogleCookiesInput(`{"SID":"only"}`)
	if err == nil || !strings.Contains(err.Error(), "missing required cookies") {
		t.Fatalf("expected missing cookie error, got %v", err)
	}
}

func TestParseGooglePairInputEnvelopeWithBotGuardString(t *testing.T) {
	bgInner := `{"token":"snap123","salt":"SALT-UUID","user_agent":"Mozilla/5.0 Test","sec_ch_ua":"\"Chromium\";v=\"131\"","sec_ch_ua_mobile":"?0","sec_ch_ua_platform":"\"Linux\""}`
	raw := `{"cookies":{"SID":"a","HSID":"b","SSID":"c","OSID":"d","APISID":"e","SAPISID":"f"},"botguard_token":` + jsonMustMarshalString(bgInner) + `}`
	inp, err := ParseGooglePairInput(raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if inp.Cookies["OSID"] != "d" {
		t.Fatalf("unexpected OSID")
	}
	if inp.BotGuardToken == nil || inp.BotGuardToken.GetToken() == nil {
		t.Fatalf("expected parsed BotGuardToken")
	}
	if inp.BotGuardToken.GetToken().GetSnapshot() != "snap123" {
		t.Fatalf("unexpected snapshot: %q", inp.BotGuardToken.GetToken().GetSnapshot())
	}
	if string(inp.BotGuardToken.GetToken().GetSalt()) != "SALT-UUID" {
		t.Fatalf("unexpected salt")
	}
	if inp.BotGuardToken.GetHeaders()["User-Agent"] != "Mozilla/5.0 Test" {
		t.Fatalf("unexpected User-Agent header")
	}
}

func TestParseGooglePairInputEnvelopeWithBotGuardObject(t *testing.T) {
	raw := `{"cookies":{"SID":"a","HSID":"b","SSID":"c","OSID":"d","APISID":"e","SAPISID":"f"},"botguard_token":{"token":"snap456","salt":"SALT-2","user_agent":"UA2"}}`
	inp, err := ParseGooglePairInput(raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if inp.BotGuardToken == nil || inp.BotGuardToken.GetToken().GetSnapshot() != "snap456" {
		t.Fatalf("expected BotGuardToken from object")
	}
}

func TestParseGooglePairInputPlainJSONBackwardsCompat(t *testing.T) {
	raw := `{"SID":"a","HSID":"b","SSID":"c","OSID":"d","APISID":"e","SAPISID":"f"}`
	inp, err := ParseGooglePairInput(raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if inp.BotGuardToken != nil {
		t.Fatalf("expected nil BotGuardToken for plain JSON")
	}
	if inp.Cookies["SID"] != "a" {
		t.Fatalf("unexpected SID")
	}
}

func TestGaiaPairingErrorTachyon49(t *testing.T) {
	msg := gaiaPairingError(fmt.Errorf("failed to prepare gaia pairing: %w", events.ErrAttestationRequired))
	if !strings.Contains(msg, "tachyon_error=49") {
		t.Fatalf("expected tachyon_error=49 in %q", msg)
	}
}

func jsonMustMarshalString(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		panic(err)
	}
	return string(b)
}

package cmd

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
)

var requiredGoogleCookies = []string{"SID", "HSID", "SSID", "OSID", "APISID", "SAPISID"}

// GooglePairInput holds validated cookies and an optional BotGuard attestation token.
type GooglePairInput struct {
	Cookies       map[string]string
	BotGuardToken *libgm.BotGuardToken
}

type pairInputEnvelope struct {
	Cookies       map[string]string `json:"cookies"`
	BotGuardToken json.RawMessage   `json:"botguard_token"`
}

// ParseGoogleCookiesInput accepts a JSON cookie map, an envelope JSON with "cookies", or a browser cURL command.
func ParseGoogleCookiesInput(raw string) (map[string]string, error) {
	inp, err := ParseGooglePairInput(raw)
	if err != nil {
		return nil, err
	}
	return inp.Cookies, nil
}

// ParseGooglePairInput accepts:
//   - envelope JSON: {"cookies": {...}, "botguard_token": "<json>" | {...}}
//   - plain JSON cookie map: {"SID": "...", ...}
//   - browser cURL command containing a Cookie header
func ParseGooglePairInput(raw string) (*GooglePairInput, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, fmt.Errorf("empty cookie input")
	}
	if strings.HasPrefix(raw, "{") {
		return parsePairInputJSON(raw)
	}
	if strings.Contains(strings.ToLower(raw), "curl") || strings.Contains(strings.ToLower(raw), "cookie:") {
		cookies, err := parseCookiesFromCurl(raw)
		if err != nil {
			return nil, err
		}
		return &GooglePairInput{Cookies: cookies}, nil
	}
	return nil, fmt.Errorf("paste JSON cookies or a cURL command copied from Firefox devtools")
}

func parsePairInputJSON(raw string) (*GooglePairInput, error) {
	var env pairInputEnvelope
	if err := json.Unmarshal([]byte(raw), &env); err == nil && len(env.Cookies) > 0 {
		cookies, err := validateGoogleCookies(env.Cookies)
		if err != nil {
			return nil, err
		}
		bgToken, err := parseBotGuardRaw(env.BotGuardToken)
		if err != nil {
			return nil, err
		}
		return &GooglePairInput{
			Cookies:       cookies,
			BotGuardToken: bgToken,
		}, nil
	}
	cookies, err := parseCookiesJSON(raw)
	if err != nil {
		return nil, err
	}
	return &GooglePairInput{Cookies: cookies}, nil
}

func parseBotGuardRaw(raw json.RawMessage) (*libgm.BotGuardToken, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return nil, fmt.Errorf("invalid botguard_token string: %w", err)
		}
		return libgm.ParseBotGuardToken(strings.TrimSpace(s))
	}
	if trimmed[0] == '{' {
		return libgm.ParseBotGuardToken(string(trimmed))
	}
	return nil, fmt.Errorf("invalid botguard_token format: expected JSON string or object")
}

func parseCookiesJSON(raw string) (map[string]string, error) {
	var cookies map[string]string
	if err := json.Unmarshal([]byte(raw), &cookies); err != nil {
		return nil, fmt.Errorf("invalid JSON cookies: %w", err)
	}
	return validateGoogleCookies(cookies)
}

func parseCookiesFromCurl(raw string) (map[string]string, error) {
	normalized := normalizeCurl(raw)
	cookieLine, ok := extractCookieHeader(normalized)
	if !ok {
		return nil, fmt.Errorf("no Cookie header found in cURL command")
	}
	parsed, err := http.ParseCookie(cookieLine)
	if err != nil {
		return nil, fmt.Errorf("parse Cookie header: %w", err)
	}
	cookies := make(map[string]string, len(parsed))
	for _, c := range parsed {
		cookies[c.Name] = c.Value
	}
	return validateGoogleCookies(cookies)
}

func normalizeCurl(raw string) string {
	raw = strings.ReplaceAll(raw, "^\r\n", " ")
	raw = strings.ReplaceAll(raw, "^\n", " ")
	raw = strings.ReplaceAll(raw, "^", "")
	raw = strings.ReplaceAll(raw, "\\\r\n", " ")
	raw = strings.ReplaceAll(raw, "\\\n", " ")
	return raw
}

var cookieHeaderRE = regexp.MustCompile(`(?i)(?:-H|--header)\s+"([^"]*cookie:\s*[^"]+)"`)
var cookieHeaderSQRE = regexp.MustCompile(`(?i)(?:-H|--header)\s+'([^']*cookie:\s*[^']+)'`)

func cookieValueFromHeader(line string) (string, bool) {
	line = strings.TrimSpace(line)
	if idx := strings.Index(strings.ToLower(line), "cookie:"); idx >= 0 {
		line = strings.TrimSpace(line[idx+len("cookie:"):])
	}
	return line, line != ""
}

func extractCookieHeader(normalized string) (string, bool) {
	if m := cookieHeaderRE.FindStringSubmatch(normalized); len(m) == 2 {
		return cookieValueFromHeader(m[1])
	}
	if m := cookieHeaderSQRE.FindStringSubmatch(normalized); len(m) == 2 {
		return cookieValueFromHeader(m[1])
	}
	lower := strings.ToLower(normalized)
	idx := strings.Index(lower, "cookie:")
	if idx < 0 {
		return "", false
	}
	rest := normalized[idx+len("cookie:"):]
	rest = strings.TrimSpace(rest)
	if end := strings.IndexAny(rest, `"'`); end >= 0 {
		rest = rest[:end]
	}
	return strings.TrimSpace(rest), rest != ""
}

func validateGoogleCookies(cookies map[string]string) (map[string]string, error) {
	if len(cookies) == 0 {
		return nil, fmt.Errorf("no cookies found")
	}
	var missing []string
	for _, name := range requiredGoogleCookies {
		if strings.TrimSpace(cookies[name]) == "" {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("missing required cookies: %s", strings.Join(missing, ", "))
	}
	return cookies, nil
}

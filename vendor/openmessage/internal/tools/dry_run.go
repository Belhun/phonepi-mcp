package tools

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

// ParseDryRun reads a dry_run flag. Omitted, empty, and explicit false values
// are false. Known truthy values are true. Any other present value is an error
// so a typo cannot fall through into a real send.
func ParseDryRun(v any, present bool) (bool, error) {
	if !present || v == nil {
		return false, nil
	}
	switch t := v.(type) {
	case bool:
		return t, nil
	case string:
		switch strings.ToLower(strings.TrimSpace(t)) {
		case "", "false", "0", "no", "off":
			return false, nil
		case "true", "1", "yes", "on":
			return true, nil
		default:
			return false, fmt.Errorf("invalid dry_run")
		}
	case float64:
		return t != 0, nil
	case float32:
		return t != 0, nil
	case int:
		return t != 0, nil
	case int32:
		return t != 0, nil
	case int64:
		return t != 0, nil
	case json.Number:
		if t == "" {
			return false, nil
		}
		n, err := t.Float64()
		if err != nil {
			return false, fmt.Errorf("invalid dry_run")
		}
		return n != 0, nil
	default:
		return false, fmt.Errorf("invalid dry_run")
	}
}

// DryRun unmarshals JSON dry_run values with the same fail-closed rules as ParseDryRun.
type DryRun struct {
	Value bool
}

func (d *DryRun) UnmarshalJSON(b []byte) error {
	b = bytes.TrimSpace(b)
	if bytes.Equal(b, []byte("null")) {
		d.Value = false
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return fmt.Errorf("invalid dry_run")
	}
	val, err := ParseDryRun(v, true)
	if err != nil {
		return err
	}
	d.Value = val
	return nil
}

// RejectExplicitFromNumber refuses a text, media, or draft send when the caller
// named a sender and that identity has no SIM payload to put on the wire.
func (c OutgoingSIM) RejectExplicitFromNumber(fromNumber string) string {
	if strings.TrimSpace(fromNumber) == "" {
		return ""
	}
	if c.SIM != nil && !c.Unresolved() {
		return ""
	}
	return fmt.Sprintf("NOT DELIVERED: from_number did not match a SIM payload (reason=%s). The message was not sent.", c.Reason)
}

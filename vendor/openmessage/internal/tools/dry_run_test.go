package tools

import (
	"encoding/json"
	"testing"
)

func TestParseDryRunTable(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		in      any
		omit    bool
		want    bool
		wantErr bool
	}{
		{name: "omitted", omit: true, want: false},
		{name: "nil", in: nil, want: false},
		{name: "empty string", in: "", want: false},
		{name: "whitespace", in: "  ", want: false},
		{name: "bool true", in: true, want: true},
		{name: "bool false", in: false, want: false},
		{name: "string true", in: "true", want: true},
		{name: "string TRUE", in: "TRUE", want: true},
		{name: "string false", in: "false", want: false},
		{name: "string False", in: " False ", want: false},
		{name: "string yes", in: "yes", want: true},
		{name: "string on", in: "on", want: true},
		{name: "string 1", in: "1", want: true},
		{name: "string 0", in: "0", want: false},
		{name: "string no", in: "no", want: false},
		{name: "string off", in: "off", want: false},
		{name: "float 0", in: float64(0), want: false},
		{name: "float 1", in: float64(1), want: true},
		{name: "float 2", in: float64(2), want: true},
		{name: "int 0", in: 0, want: false},
		{name: "int 1", in: 1, want: true},
		{name: "json number 0", in: json.Number("0"), want: false},
		{name: "json number 1", in: json.Number("1"), want: true},
		{name: "array", in: []any{"yes"}, wantErr: true},
		{name: "object", in: map[string]any{"v": true}, wantErr: true},
		{name: "unknown string", in: "maybe", wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := map[string]any{}
			if !tc.omit {
				args["dry_run"] = tc.in
			}
			got, err := ParseDryRun(args["dry_run"], !tc.omit)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ParseDryRun(%v) err=nil, want error (must not send)", tc.in)
				}
				return
			}
			if err != nil {
				t.Fatalf("ParseDryRun(%v) unexpected error: %v", tc.in, err)
			}
			if got != tc.want {
				t.Fatalf("ParseDryRun(%v)=%v, want %v", tc.in, got, tc.want)
			}
		})
	}
}

func TestDryRunJSON(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw     string
		want    bool
		wantErr bool
	}{
		{raw: `true`, want: true},
		{raw: `false`, want: false},
		{raw: `null`, want: false},
		{raw: `"true"`, want: true},
		{raw: `"yes"`, want: true},
		{raw: `"on"`, want: true},
		{raw: `"1"`, want: true},
		{raw: `"false"`, want: false},
		{raw: `"0"`, want: false},
		{raw: `1`, want: true},
		{raw: `0`, want: false},
		{raw: `["yes"]`, wantErr: true},
		{raw: `{"v":true}`, wantErr: true},
		{raw: `"maybe"`, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.raw, func(t *testing.T) {
			var flag DryRun
			err := json.Unmarshal([]byte(tc.raw), &flag)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("unmarshal %s succeeded", tc.raw)
				}
				return
			}
			if err != nil {
				t.Fatalf("unmarshal %s: %v", tc.raw, err)
			}
			if flag.Value != tc.want {
				t.Fatalf("unmarshal %s = %v, want %v", tc.raw, flag.Value, tc.want)
			}
		})
	}
}

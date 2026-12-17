package sip

import (
	"encoding/json"
	"os"
	"testing"
)

type credentialCase struct {
	Name     string `json:"name"`
	To       string `json:"to"`
	Outbound string `json:"outbound"`
	B2BUA    string `json:"b2bua"`
	Want     bool   `json:"want"`
}

func credentialCases(t *testing.T) []credentialCase {
	t.Helper()
	raw, err := os.ReadFile("testdata/credential_targets.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []credentialCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	return file.Cases
}

func TestCredentialsAllowed(t *testing.T) {
	for _, c := range credentialCases(t) {
		if got := credentialsAllowed(c.To, c.Outbound, c.B2BUA); got != c.Want {
			t.Errorf("%s: %v, want %v", c.Name, got, c.Want)
		}
	}
}

func TestCredentialsFor(t *testing.T) {
	s := &Server{authUsername: "user", authPassword: "pass", outbound: "sbc.example:5061;transport=tls"}
	user, pass := s.credentialsFor("sip:+44@sbc.example:5061;transport=tls", nil)
	if user != "user" || pass != "pass" {
		t.Error("a call to the SBC lost its credentials")
	}
	if _, pass := s.credentialsFor("sip:someone@elsewhere.example", nil); pass != "" {
		t.Error("a host the caller chose got the credentials")
	}
	if _, pass := s.credentialsFor("sip:+44@10.0.0.9:5070;transport=tcp", map[string]string{"X-Lk-RealIp": "10.0.0.9"}); pass != "pass" {
		t.Error("the registration's B2BUA lost the credentials")
	}
	// An older deploy with no PIPECAT_SIP_OUTBOUND for sipbridge: as before.
	s.outbound = ""
	if _, pass := s.credentialsFor("sip:someone@elsewhere.example", nil); pass != "pass" {
		t.Error("with no SBC known the credentials must go as before")
	}
}

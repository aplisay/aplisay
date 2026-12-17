package sip

import (
	"strconv"
	"strings"

	"github.com/rs/zerolog/log"
)

// credentialsFor is the digest credentials an outbound INVITE to target may
// answer a challenge with. sipgo answers a 401 or 407 from whichever host
// the INVITE reaches, so a target the caller chose (a sip: URI given as it
// is) could collect a digest answer. They go only to the SBC
// (PIPECAT_SIP_OUTBOUND) or to the registration B2BUA the call names in
// X-Lk-RealIp, whose platform ports challenge with the same pair. The worker
// applies the same rule (voiceblender_gateway.py, _credentials_allowed) and
// both test it against testdata/credential_targets.json.
//
// With PIPECAT_SIP_OUTBOUND unset sipbridge does not know the SBC, and every
// challenge is answered, as before: an older deploy keeps its calls out.
func (s *Server) credentialsFor(target string, headers map[string]string) (string, string) {
	if s.authPassword == "" || s.outbound == "" {
		return s.authUsername, s.authPassword
	}
	b2bua := ""
	for k, v := range headers {
		if strings.EqualFold(k, "X-Lk-RealIp") {
			b2bua = v
		}
	}
	if credentialsAllowed(target, s.outbound, b2bua) {
		return s.authUsername, s.authPassword
	}
	log.Info().Str("target", target).Msg("sip: target is not the SBC or the call's B2BUA: no credentials for a challenge")
	return "", ""
}

// credentialsAllowed is the rule, with no state.
func credentialsAllowed(target, outbound, b2bua string) bool {
	to, ok := sipSocket(target)
	if !ok {
		return false
	}
	if outbound != "" {
		if sbc, ok := sipSocket("sip:" + stripSIPScheme(outbound)); ok && sbc == to {
			return true
		}
	}
	host := strings.SplitN(stripSIPScheme(b2bua), ";", 2)[0]
	if host == "" {
		return false
	}
	// The B2BUA listens on several platform ports: the host decides.
	b, ok := sipSocket("sip:" + host)
	return ok && b.host == to.host
}

type socket struct {
	host      string
	port      int
	transport string
}

// sipSocket is the host, port and transport of a sip: or sips: URI, with
// the defaults filled in.
func sipSocket(uri string) (socket, bool) {
	scheme, rest, ok := strings.Cut(strings.TrimSpace(uri), ":")
	scheme = strings.ToLower(scheme)
	if !ok || (scheme != "sip" && scheme != "sips") {
		return socket{}, false
	}
	if _, after, found := strings.Cut(rest, "@"); found {
		rest = after
	}
	rest, _, _ = strings.Cut(rest, "?")
	hostport, params, _ := strings.Cut(rest, ";")
	transport := ""
	for _, p := range strings.Split(params, ";") {
		if k, v, _ := strings.Cut(p, "="); strings.EqualFold(k, "transport") && v != "" {
			transport = strings.ToLower(v)
		}
	}
	if transport == "" {
		transport = "udp"
		if scheme == "sips" {
			transport = "tls"
		}
	}
	host, portS := hostport, ""
	if strings.HasPrefix(host, "[") {
		end := strings.Index(host, "]")
		if end < 0 {
			return socket{}, false
		}
		host, portS = host[:end+1], strings.TrimPrefix(host[end+1:], ":")
	} else if h, p, found := strings.Cut(host, ":"); found {
		host, portS = h, p
	}
	if host == "" {
		return socket{}, false
	}
	port := 5060
	if transport == "tls" {
		port = 5061
	}
	if portS != "" {
		n, err := strconv.Atoi(portS)
		if err != nil {
			return socket{}, false
		}
		port = n
	}
	return socket{strings.ToLower(host), port, transport}, true
}

func stripSIPScheme(v string) string {
	v = strings.TrimSpace(v)
	low := strings.ToLower(v)
	switch {
	case strings.HasPrefix(low, "sips:"):
		return v[5:]
	case strings.HasPrefix(low, "sip:"):
		return v[4:]
	}
	return v
}

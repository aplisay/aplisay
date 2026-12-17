package rtp

import (
	"bytes"
	"context"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pionrtp "github.com/pion/rtp"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// Audio from an address the SDP did not name is logged once for each new
// address, up to a cap for each call, and still reaches the call.
func TestAudioFromAnotherAddressIsLoggedNotRefused(t *testing.T) {
	logs := &lockedBuffer{}
	old := log.Logger
	log.Logger = zerolog.New(logs)
	defer func() { log.Logger = old }()

	s, err := NewSession("127.0.0.1", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	sdp, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer sdp.Close()
	a := sdp.LocalAddr().(*net.UDPAddr)
	if err := s.SetRemote(a.IP.String(), a.Port); err != nil {
		t.Fatal(err)
	}
	s.SetCallID("call-1")
	var got atomic.Int32
	s.SetPayloadHandler(func(PayloadType, uint16, []byte, bool) { got.Add(1) })
	s.Start(context.Background())

	send := func(from *net.UDPConn, seq uint16) {
		pkt := &pionrtp.Packet{Header: pionrtp.Header{Version: 2, PayloadType: 0, SequenceNumber: seq}, Payload: make([]byte, 160)}
		raw, _ := pkt.Marshal()
		if _, err := from.WriteToUDP(raw, s.LocalAddr()); err != nil {
			t.Fatal(err)
		}
	}
	sent := 0
	// The SDP's own address: never logged.
	for i := 0; i < 3; i++ {
		send(sdp, uint16(sent))
		sent++
	}
	// Eight other addresses, each sending three packets.
	for k := 0; k < 8; k++ {
		other, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 3; i++ {
			send(other, uint16(sent))
			sent++
		}
		other.Close()
	}
	deadline := time.Now().Add(3 * time.Second)
	for got.Load() < int32(sent) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if int(got.Load()) != sent {
		t.Fatalf("delivered %d of %d packets: audio from another address must not be dropped", got.Load(), sent)
	}
	lines := strings.Count(logs.String(), "audio from an address the SDP did not name")
	if lines != maxOtherSourcesLogged {
		t.Errorf("logged %d lines, want %d (one for each new address, capped): %s", lines, maxOtherSourcesLogged, logs.String())
	}
	if !strings.Contains(logs.String(), `"level":"info"`) || !strings.Contains(logs.String(), `"call_id":"call-1"`) {
		t.Errorf("want INFO lines naming the call: %s", logs.String())
	}
	if strings.Contains(logs.String(), `"source":"`+a.String()+`"`) {
		t.Error("the SDP's own address was logged")
	}
}

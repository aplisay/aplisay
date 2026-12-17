package call

import (
	"sync/atomic"
	"testing"
	"time"
)

func bareCall() *Call {
	return &Call{closed: make(chan struct{})}
}

func TestLimitBridgeEndsTheBridge(t *testing.T) {
	c := bareCall()
	var ended atomic.Int32
	c.limitBridge(10*time.Millisecond, func() { ended.Add(1) })
	time.Sleep(100 * time.Millisecond)
	if got := ended.Load(); got != 1 {
		t.Fatalf("end ran %d times, want 1", got)
	}
}

func TestLimitBridgeStopsWhenTheCallCloses(t *testing.T) {
	c := bareCall()
	var ended atomic.Int32
	c.limitBridge(20*time.Millisecond, func() { ended.Add(1) })
	c.Close()
	if c.maxTimer != nil {
		t.Fatal("timer left after Close")
	}
	time.Sleep(60 * time.Millisecond)
	if got := ended.Load(); got != 0 {
		t.Fatalf("end ran %d times after Close, want 0", got)
	}
	// A closed call takes no new limit.
	c.limitBridge(time.Millisecond, func() { ended.Add(1) })
	if c.maxTimer != nil {
		t.Fatal("timer set on a closed call")
	}
}

func TestLimitBridgeStopsWhenUnbridged(t *testing.T) {
	c := bareCall()
	var ended atomic.Int32
	c.limitBridge(20*time.Millisecond, func() { ended.Add(1) })
	c.ClearPeer()
	time.Sleep(60 * time.Millisecond)
	if got := ended.Load(); got != 0 {
		t.Fatalf("end ran %d times after the bridge was undone, want 0", got)
	}
}

func TestLimitBridgeReplacesTheTimer(t *testing.T) {
	c := bareCall()
	var first, second atomic.Int32
	c.limitBridge(20*time.Millisecond, func() { first.Add(1) })
	c.limitBridge(30*time.Millisecond, func() { second.Add(1) })
	time.Sleep(100 * time.Millisecond)
	if first.Load() != 0 || second.Load() != 1 {
		t.Fatalf("first=%d second=%d, want 0 and 1", first.Load(), second.Load())
	}
	c.Close()
}

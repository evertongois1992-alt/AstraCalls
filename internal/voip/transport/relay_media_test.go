package transport

import (
	"io"
	"log/slog"
	"testing"
	"wacalls/internal/voip/core"
)

func TestThreeRelaysAndExactAudioDedup(t *testing.T) {
	if maxOpenRelays != 3 || maxDialRelays != 3 {
		t.Fatal("all three offered paths must remain eligible")
	}
	m := NewSctpRelayManager(slog.New(slog.NewTextHandler(io.Discard, nil)))
	m.SetMediaCallID("call-test")
	received := 0
	m.SetOnReceive(func([]byte) { received++ })
	a := &relayConnection{id: "a", state: relayStateOpen, callID: "call-test"}
	b := &relayConnection{id: "b", state: relayStateOpen, callID: "call-test"}
	c := &relayConnection{id: "c", state: relayStateOpen, callID: "call-test"}
	m.connections[a.id], m.connections[b.id], m.connections[c.id] = a, b, c
	if m.ConnectedCount() != 3 {
		t.Fatal("expected three connected paths")
	}
	p := make([]byte, 20)
	p[0], p[1], p[3] = 0x80, byte(core.PayloadTypeWhatsAppOpus), 1
	m.receiveRelayPacket(a, p)
	m.receiveRelayPacket(b, p)
	m.receiveRelayPacket(c, p)
	if received != 1 || a.audioPackets != 1 || b.audioPackets != 1 || c.audioPackets != 1 ||
		b.audioDuplicates != 1 || c.audioDuplicates != 1 {
		t.Fatalf("duplicate audio forwarded or per-path diagnostics wrong: received=%d", received)
	}
	p[3]++
	m.receiveRelayPacket(c, p)
	if received != 2 {
		t.Fatal("a distinct audio packet must be delivered")
	}
	m.SetMediaCallID("next-call")
	m.receiveRelayPacket(c, p)
	if received != 3 {
		t.Fatal("packet history must not leak between calls")
	}
}

func TestStaleRelayCallbackCannotDeliverOrCloseReplacement(t *testing.T) {
	m := NewSctpRelayManager(slog.New(slog.NewTextHandler(io.Discard, nil)))
	old := &relayConnection{id: "a", state: relayStateOpen}
	replacement := &relayConnection{id: "a", state: relayStateOpen}
	m.connections["a"] = replacement
	m.SetOnReceive(func([]byte) { t.Fatal("stale callback delivered media") })
	m.receiveRelayPacket(old, []byte{0x80, 0})
	m.closeConnectionInstance(old, relayStateClosed)
	if m.connections["a"] != replacement {
		t.Fatal("old callback removed the replacement route")
	}
}

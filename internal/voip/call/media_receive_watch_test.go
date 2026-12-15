package call

import (
	"testing"
	"time"
)

func TestMediaReceiveWatchBoundedAndRearmsOnProgress(t *testing.T) {
	var w mediaReceiveWatch
	t0 := time.Unix(100, 0)
	for _, test := range []struct {
		seconds int
		frames uint64
		want int
		recovered bool
	}{
		{0, 0, 0, false},
		{2, 0, 0, false},
		{3, 0, 1, false},
		{4, 0, 0, false},
		{7, 0, 2, false},
		{12, 0, 3, false},
		{30, 0, 0, false},
		{31, 1, 0, true},
		{32, 2, 0, false},
		{35, 2, 1, false},
	} {
		got, recovered := w.tick(t0.Add(time.Duration(test.seconds)*time.Second), test.frames, false)
		if got != test.want || recovered != test.recovered {
			t.Fatalf("t=%d attempt=%d recovered=%v, want %d/%v", test.seconds, got, recovered, test.want, test.recovered)
		}
	}
}

func TestMediaReceiveWatchPausedDoesNotRetry(t *testing.T) {
	var w mediaReceiveWatch
	t0 := time.Unix(100, 0)
	w.tick(t0, 0, false)
	attempt, _ := w.tick(t0.Add(30*time.Second), 0, true)
	if attempt != 0 {
		t.Fatal("hold/mute must not trigger media recovery")
	}
	attempt, _ = w.tick(t0.Add(31*time.Second), 0, false)
	if attempt != 0 {
		t.Fatal("resume should get a new grace interval")
	}
}

package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	bolt "go.etcd.io/bbolt"
)

func TestStartupTokens(t *testing.T) {
	a, b := strings.Repeat("a", 32), strings.Repeat("b", 32)
	for _, tc := range []struct {
		admin, use string
		valid      bool
	}{
		{a, "", true}, {a, b, true}, {a, a, false}, {a, b[:31], false}, {a[:31], b, false},
		{a + " ", b, false}, {a, b + "\t", false}, {a, b + "\n", false}, {a, b + "\u00a0", false},
	} {
		if validTokens(tc.admin, tc.use) != tc.valid {
			t.Fatal("incorrect token validation")
		}
	}
}

func TestCostRequiresBothPrices(t *testing.T) {
	var calls atomic.Int32
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); providerReply(w) }))
	defer p.Close()
	d := testDir(t)
	s := testService(t, d, p.URL)
	defer func() { s.close() }()
	in := configFor(p.URL)
	in.MaxCost = 1
	for i, prices := range [][2]float64{{0, 0}, {1, 0}, {0, 1}} {
		in.InputPrice, in.OutputPrice = prices[0], prices[1]
		if _, e := s.updateConfig(in); e != nil {
			t.Fatal(e)
		}
		id := jobID(100 + i)
		if _, e := s.submit(Submit{id, "live", false, []Item{item(100 + i)}}); e != nil {
			t.Fatal(e)
		}
		j := waitJob(t, s, id, "paused")
		if j.Reason != reasons["prices"] || !j.UsageKnown || j.Pending != 1 {
			t.Fatal(j)
		}
		response := httpCall(t, s, "POST", "/v1/test", adminTest, "", nil, 400)
		if !strings.Contains(response.Body.String(), reasons["prices"]) {
			t.Fatal(response.Body.String())
		}
	}
	s.close()
	s = testService(t, d, p.URL)
	if j := waitJob(t, s, jobID(102), "paused"); j.Reason != reasons["prices"] || calls.Load() != 0 {
		t.Fatal(j, calls.Load())
	}
	in.InputPrice = 1
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	if _, e := s.action(jobID(102), "resume"); e != nil {
		t.Fatal(e)
	}
	if j := waitJob(t, s, jobID(102), "completed"); j.Cost <= 0 || calls.Load() != 1 {
		t.Fatal(j, calls.Load())
	}
}

func TestCreditPausesAcrossRestart(t *testing.T) {
	for _, status := range []int{402, 429} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var calls atomic.Int32
			p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(status)
				if status == 429 {
					fmt.Fprint(w, `{"error":{"code":"insufficient_quota","message":"private provider detail"}}`)
				}
			}))
			defer p.Close()
			d := testDir(t)
			s := testService(t, d, p.URL)
			defer func() { s.close() }()
			in := configFor(p.URL)
			in.Concurrency = 1
			if _, e := s.updateConfig(in); e != nil {
				t.Fatal(e)
			}
			if _, e := s.submit(Submit{jobID(110), "bulk", false, []Item{item(110), item(111)}}); e != nil {
				t.Fatal(e)
			}
			j := waitJob(t, s, jobID(110), "paused")
			if j.Failed != 1 || !strings.Contains(j.Reason, reasons["credit"]) || strings.Contains(j.Reason, "private") {
				t.Fatal(j)
			}
			s.close()
			s = testService(t, d, p.URL)
			if _, e := s.submit(Submit{jobID(111), "live", false, []Item{item(112)}}); e != nil {
				t.Fatal(e)
			}
			j = waitJob(t, s, jobID(111), "paused")
			if !strings.Contains(j.Reason, reasons["credit"]) || calls.Load() != 1 {
				t.Fatal(j, calls.Load())
			}
			httpCall(t, s, "POST", "/v1/test", adminTest, "", nil, 409)
			if calls.Load() != 1 {
				t.Fatal("paused provider called")
			}
		})
	}
}

func TestInvalidResponseLimit(t *testing.T) {
	for _, status := range []int{200, 400} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var calls atomic.Int32
			p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(status)
				fmt.Fprint(w, `not JSON`)
			}))
			defer p.Close()
			d := testDir(t)
			s := testService(t, d, p.URL)
			defer func() { s.close() }()
			in := configFor(p.URL)
			in.Concurrency = 32
			if _, e := s.updateConfig(in); e != nil {
				t.Fatal(e)
			}
			items := make([]Item, 12)
			for i := range items {
				items[i] = item(120 + i)
			}
			id := jobID(120)
			if _, e := s.submit(Submit{id, "bulk", false, items}); e != nil {
				t.Fatal(e)
			}
			j := waitJob(t, s, id, "paused")
			if j.Reason != reasons["invalid-limit"] || calls.Load() != 5 || j.Pending == 0 {
				t.Fatal(j, calls.Load())
			}
			s.close()
			s = testService(t, d, p.URL)
			if e := s.db.View(func(tx *bolt.Tx) error {
				j, e := loadJob(tx, id)
				if e == nil && (j.InvalidStreak != 5 || j.State != "paused") {
					t.Fatal(j)
				}
				return e
			}); e != nil {
				t.Fatal(e)
			}
			time.Sleep(200 * time.Millisecond)
			if calls.Load() != 5 {
				t.Fatal("invalid responses were retried after pause")
			}
		})
	}
}

func TestInvalidStreakSurvivesInterruption(t *testing.T) {
	var calls atomic.Int32
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(400)
	}))
	defer p.Close()
	d := testDir(t)
	s := testService(t, d, p.URL)
	defer func() { s.close() }()
	in := configFor(p.URL)
	in.RPM = 60
	in.Concurrency = 1
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	items := make([]Item, 8)
	for i := range items {
		items[i] = item(160 + i)
	}
	id := jobID(160)
	if _, e := s.submit(Submit{id, "bulk", false, items}); e != nil {
		t.Fatal(e)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		var j record
		if e := s.db.View(func(tx *bolt.Tx) error { var e error; j, e = loadJob(tx, id); return e }); e != nil {
			t.Fatal(e)
		}
		if j.InvalidStreak > 0 && j.Active == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no invalid response persisted")
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.close()
	s = testService(t, d, p.URL)
	if j := waitJob(t, s, id, "paused"); j.Reason != reasons["invalid-limit"] || calls.Load() != 5 {
		t.Fatal(j, calls.Load())
	}
}

func TestStorageStartupFailClosed(t *testing.T) {
	d := testDir(t)
	s := testService(t, d, "")
	other, e := openService(d, nil, nil, adminTest, useTest)
	if e == nil {
		other.close()
		s.close()
		t.Fatal("second writer opened database")
	}
	if e := s.db.Update(func(tx *bolt.Tx) error { return tx.Bucket(settingsB).Put(configK, []byte("corrupt")) }); e != nil {
		s.close()
		t.Fatal(e)
	}
	s.close()
	other, e = openService(d, nil, nil, adminTest, useTest)
	if e == nil {
		other.close()
		t.Fatal("corrupt config admitted")
	}
}

func TestAmbiguousPaidResultExplicitRetry(t *testing.T) {
	for _, status := range []int{0, 408, 503} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var calls atomic.Int32
			p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if calls.Add(1) > 1 {
					providerReply(w)
					return
				}
				if status == 0 {
					conn, _, e := w.(http.Hijacker).Hijack()
					if e != nil {
						t.Error(e)
						return
					}
					conn.Close()
					return
				}
				w.WriteHeader(status)
			}))
			defer p.Close()
			d := testDir(t)
			s := testService(t, d, p.URL)
			defer func() { s.close() }()
			if _, e := s.updateConfig(configFor(p.URL)); e != nil {
				t.Fatal(e)
			}
			id := jobID(140)
			if _, e := s.submit(Submit{id, "live", true, []Item{item(140)}}); e != nil {
				t.Fatal(e)
			}
			j := waitJob(t, s, id, "uncertain")
			if j.Uncertain != 1 || j.Failed != 0 || j.Reason != reasons["uncertain"] {
				t.Fatal(j)
			}
			s.close()
			s = testService(t, d, p.URL)
			other := jobID(141)
			if _, e := s.submit(Submit{other, "live", true, []Item{item(140)}}); e != nil {
				t.Fatal(e)
			}
			waitJob(t, s, other, "uncertain")
			if calls.Load() != 1 {
				t.Fatal("ambiguous charge repeated")
			}
			if _, e := s.action(id, "retry"); e != nil {
				t.Fatal(e)
			}
			waitJob(t, s, id, "completed")
			if calls.Load() != 2 {
				t.Fatal(calls.Load())
			}
		})
	}
}

func TestPublishOnlyWithCapacity(t *testing.T) {
	started, release := make(chan struct{}, 1), make(chan struct{})
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		providerReply(w)
	}))
	defer p.Close()
	s := testService(t, testDir(t), p.URL)
	defer s.close()
	defer close(release)
	in := configFor(p.URL)
	in.Concurrency = 1
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	items := make([]Item, 2000)
	for i := range items {
		items[i] = item(1000 + i)
	}
	id := jobID(150)
	if _, e := s.submit(Submit{id, "bulk", false, items}); e != nil {
		t.Fatal(e)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("no dispatch")
	}
	time.Sleep(350 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	st, e := s.js.Stream(ctx, "BULK")
	if e != nil {
		t.Fatal(e)
	}
	info, e := st.Info(ctx)
	if e != nil {
		t.Fatal(e)
	}
	if info.State.Msgs != 1 {
		t.Fatal("published beyond available capacity", info.State.Msgs)
	}
	if _, e := s.action(id, "cancel"); e != nil {
		t.Fatal(e)
	}
}

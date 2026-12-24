package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPriorityBudgetAndAuth(t *testing.T) {
	var calls atomic.Int32
	order := make(chan string, 20)
	release := make(chan struct{})
	var deny atomic.Bool
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Messages  []struct{ Content string }
			Reasoning string `json:"reasoning_effort"`
		}
		if json.NewDecoder(r.Body).Decode(&in) != nil || len(in.Messages) != 2 || !strings.HasSuffix(in.Messages[0].Content, guardrails) || in.Reasoning != "low" {
			t.Error("provider request shape")
		}
		var source struct{ Sections []Section }
		if json.Unmarshal([]byte(in.Messages[1].Content), &source) != nil || len(source.Sections) != 1 {
			t.Error("provider source")
		}
		n := calls.Add(1)
		order <- source.Sections[0].Text
		if n == 1 {
			<-release
		}
		if deny.Load() {
			w.WriteHeader(401)
			return
		}
		providerReply(w)
	}))
	defer p.Close()
	s := testService(t, testDir(t), p.URL)
	defer s.close()
	in := configFor(p.URL)
	in.Concurrency = 1
	in.ReasoningEffort = "low"
	in.SummaryPrompt = "Custom style"
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	one, two, live := item(11), item(12), item(13)
	one.Sections[0].Text = "Bulk one."
	two.Sections[0].Text = "Bulk two."
	live.Sections[0].Text = "Live one."
	if _, e := s.submit(Submit{jobID(11), "bulk", false, []Item{one, two}}); e != nil {
		close(release)
		t.Fatal(e)
	}
	select {
	case <-order:
	case <-time.After(10 * time.Second):
		close(release)
		t.Fatal("no first call")
	}
	if _, e := s.submit(Submit{jobID(12), "live", false, []Item{live}}); e != nil {
		close(release)
		t.Fatal(e)
	}
	close(release)
	select {
	case got := <-order:
		if got != "Live one." {
			t.Fatal("live did not overtake bulk", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no live call")
	}
	waitJob(t, s, jobID(11), "completed")
	waitJob(t, s, jobID(12), "completed")
	in.MaxTokens = 15
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	if _, e := s.submit(Submit{jobID(13), "bulk", false, []Item{item(14), item(15)}}); e != nil {
		t.Fatal(e)
	}
	j := waitJob(t, s, jobID(13), "paused")
	if j.Completed != 1 || j.Pending != 1 || j.InputTokens+j.OutputTokens != 15 {
		t.Fatal(j)
	}
	if _, e := s.action(jobID(13), "cancel"); e != nil {
		t.Fatal(e)
	}
	deny.Store(true)
	in.MaxTokens = 0
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	if _, e := s.submit(Submit{jobID(14), "bulk", false, []Item{item(16), item(17)}}); e != nil {
		t.Fatal(e)
	}
	j = waitJob(t, s, jobID(14), "paused")
	if j.Failed != 1 || j.Pending != 1 {
		t.Fatal(j)
	}
	n := calls.Load()
	if _, e := s.submit(Submit{jobID(15), "live", false, []Item{item(18)}}); e != nil {
		t.Fatal(e)
	}
	waitJob(t, s, jobID(15), "paused")
	if calls.Load() != n {
		t.Fatal("auth circuit allowed further calls")
	}
}
func TestProviderRetryAndRedirect(t *testing.T) {
	var calls atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("redirect followed") }))
	defer target.Close()
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, target.URL, 302)
			return
		}
		if calls.Add(1) == 1 {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(429)
			return
		}
		providerReply(w)
	}))
	defer p.Close()
	s := testService(t, testDir(t), p.URL)
	defer s.close()
	in := configFor(p.URL)
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	started := time.Now()
	if _, e := s.submit(Submit{jobID(21), "manual", false, []Item{item(21)}}); e != nil {
		t.Fatal(e)
	}
	j := waitJob(t, s, jobID(21), "completed")
	if calls.Load() != 2 || j.UsageKnown || time.Since(started) < time.Second {
		t.Fatal(calls.Load(), j)
	}
	in.ProviderURL = p.URL + "/redirect"
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	httpCall(t, s, "POST", "/v1/test", adminTest, "", nil, 502)
}

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	bolt "go.etcd.io/bbolt"
)

const adminTest = "synthetic-test-admin-token-1234567890"
const useTest = "synthetic-test-use-token"
const originTest = "https://foundry.example"

func testDir(t *testing.T) string {
	t.Helper()
	d, e := os.MkdirTemp(".", "test-data-")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	return d
}
func testService(t *testing.T, d, provider string) *Service {
	t.Helper()
	p := map[string]bool{}
	if provider != "" {
		p[provider] = true
	}
	s, e := openService(d, map[string]bool{originTest: true}, p, adminTest, useTest)
	if e != nil {
		t.Fatal(e)
	}
	return s
}
func httpCall(t *testing.T, s *Service, method, path, token, origin string, value any, status int) *httptest.ResponseRecorder {
	t.Helper()
	var b []byte
	if value != nil {
		b, _ = json.Marshal(value)
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(b))
	r.Header.Set("Content-Type", "application/json")
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s %s: got %d want %d: %s", method, path, w.Code, status, w.Body.String())
	}
	return w
}
func item(n int) Item {
	return Item{Hash: fmt.Sprintf("s4:%064x", n), Name: "Synthetic", Sections: []Section{{ID: 0, Kind: "common", Text: "Take 1 fire damage."}}, Context: []Control{}}
}
func jobID(n int) string { return fmt.Sprintf("12345678-0000-4000-8000-%012x", n) }
func waitJob(t *testing.T, s *Service, id, state string) Job {
	t.Helper()
	deadline := time.Now().Add(12 * time.Second)
	for time.Now().Before(deadline) {
		var j record
		e := s.db.View(func(tx *bolt.Tx) error { var e error; j, e = loadJob(tx, id); return e })
		if e != nil {
			t.Fatal(e)
		}
		if j.State == state {
			return j.public()
		}
		time.Sleep(20 * time.Millisecond)
	}
	var j record
	_ = s.db.View(func(tx *bolt.Tx) error { j, _ = loadJob(tx, id); return nil })
	t.Fatalf("job %s: want %s, got %+v", id, state, j)
	return Job{}
}
func configFor(url string) configInput {
	c := defaults()
	c.ProviderURL = url
	c.Model = "synthetic"
	return configInput{Settings: c.Settings}
}
func providerReply(w http.ResponseWriter) {
	fmt.Fprint(w, `{"choices":[{"finish_reason":"stop","message":{"content":"{\"sections\":[{\"id\":0,\"bullets\":[\"Damage: 1 fire\"]}]}"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`)
}
func TestValidation(t *testing.T) {
	it := item(1)
	it.Sections[0].Text = "Gain [LINK_0_SPELL_NAME]."
	it.Context = []Control{{ID: "[LINK_0_SPELL_NAME]", Type: "UUID", Label: "Spell name"}}
	v, e := validateSummary([]byte(`{"sections":[{"id":0,"bullets":["Effect: [LINK_0_SPELL_NAME]"]}]}`), &it)
	if e != nil || !strings.Contains(string(v), "{{0}}") {
		t.Fatalf("%s %v", v, e)
	}
	for _, v := range []string{`{"sections":[{"id":0,"bullets":["Effect: {{0}}"]}]}`, `{"sections":[{"id":0,"bullets":["[LINK_0_SPELL_NAME] [LINK_0_SPELL_NAME]"]}]}`, `{"sections":[{"id":0,"bullets":["<b>[LINK_0_SPELL_NAME]</b>"]}]}`, `{"sections":[{"id":0,"bullets":["> [LINK_0_SPELL_NAME]"]}]}`, `{"sections":[{"id":0,"bullets":["[LINK_0_SPELL_NAME] \ud800"]}]}`} {
		if _, e := validateSummary([]byte(v), &it); e == nil {
			t.Fatalf("accepted %s", v)
		}
	}
	it.Sections = append(it.Sections, Section{ID: 1, Kind: "common", Text: "Target takes damage."})
	if _, e := validateSummary([]byte(`{"sections":[{"id":0,"bullets":["Effect"]},{"id":1,"bullets":["[LINK_0_SPELL_NAME]"]}]}`), &it); e == nil {
		t.Fatal("wrong section accepted")
	}
}
func TestHTTPAndCache(t *testing.T) {
	s := testService(t, testDir(t), "")
	defer s.close()
	w := httpCall(t, s, "GET", "/v1/settings", "", originTest, nil, 401)
	if w.Header().Get("Access-Control-Allow-Origin") != originTest {
		t.Fatal("CORS missing on auth failure")
	}
	httpCall(t, s, "GET", "/v1/settings", adminTest, "https://evil.example", nil, 403)
	r := httptest.NewRequest("OPTIONS", "/v1/settings", nil)
	r.Header.Set("Origin", originTest)
	r.Header.Set("Access-Control-Request-Method", "PUT")
	r.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
	r.Header.Set("Access-Control-Request-Private-Network", "true")
	w = httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 204 || w.Header().Get("Access-Control-Allow-Private-Network") != "true" {
		t.Fatal(w.Code, w.Header())
	}
	in := export{4, []entry{{item(1).Hash, json.RawMessage(`{"original":true}`)}}}
	httpCall(t, s, "POST", "/v1/import", useTest, originTest, in, 403)
	httpCall(t, s, "POST", "/v1/import", adminTest, originTest, in, 200)
	w = httpCall(t, s, "GET", "/v1/cache/"+item(1).Hash, useTest, originTest, nil, 200)
	if !strings.Contains(w.Body.String(), `"original":true`) {
		t.Fatal(w.Body.String())
	}
	httpCall(t, s, "GET", "/v1/cache/"+item(2).Hash, useTest, "", nil, 404)
	httpCall(t, s, "POST", "/v1/jobs", useTest, "", Submit{jobID(1), "live", false, []Item{item(1)}}, 200)
	j := waitJob(t, s, jobID(1), "completed")
	if j.Skipped != 1 {
		t.Fatal(j)
	}
}
func TestWorkersDedupRestart(t *testing.T) {
	var calls atomic.Int32
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		providerReply(w)
	}))
	defer p.Close()
	d := testDir(t)
	s := testService(t, d, p.URL)
	_, e := s.updateConfig(configFor(p.URL))
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.submit(Submit{jobID(1), "bulk", true, []Item{item(1)}}); e != nil {
		t.Fatal(e)
	}
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		close(release)
		s.close()
		t.Fatal("not dispatched")
	}
	if _, e = s.submit(Submit{jobID(2), "live", true, []Item{item(1)}}); e != nil {
		close(release)
		s.close()
		t.Fatal(e)
	}
	close(release)
	j := waitJob(t, s, jobID(1), "completed")
	if j.Completed != 1 || j.InputTokens != 10 || !j.UsageKnown {
		t.Fatal(j)
	}
	j = waitJob(t, s, jobID(2), "completed")
	if j.Skipped != 1 || calls.Load() != 1 {
		t.Fatal(j, calls.Load())
	}
	s.close()
	s = testService(t, d, p.URL)
	defer s.close()
	httpCall(t, s, "GET", "/v1/cache/"+item(1).Hash, useTest, "", nil, 200)
	if _, e = s.submit(Submit{jobID(1), "bulk", true, []Item{item(1)}}); e != nil {
		t.Fatal(e)
	}
	if calls.Load() != 1 {
		t.Fatal("idempotency")
	}
}
func TestRecoveryUncertainAndUnpublished(t *testing.T) {
	var calls atomic.Int32
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); providerReply(w) }))
	defer p.Close()
	d := testDir(t)
	s := testService(t, d, p.URL)
	s.mu.Lock()
	e := s.db.Update(func(tx *bolt.Tx) error {
		c := defaults()
		c.ProviderURL = p.URL
		c.Model = "synthetic"
		if e := put(tx.Bucket(settingsB), configK, c); e != nil {
			return e
		}
		for i, state := range []string{"inflight", "pending"} {
			id := jobID(i + 1)
			j := record{Job: Job{ID: id, Kind: "live", State: "running", Total: 1, Pending: 1, UsageKnown: true, Failures: []Failure{}}, Revision: c.Revision, Created: time.Now().UnixNano()}
			if e := saveJob(tx, j); e != nil {
				return e
			}
			b, e := tx.Bucket(itemsB).CreateBucket([]byte(id))
			if e != nil {
				return e
			}
			if e := put(b, []byte("0"), work{Item: item(i + 1), State: state, Queued: true}); e != nil {
				return e
			}
		}
		return nil
	})
	s.cancel()
	s.mu.Unlock()
	s.close()
	if e != nil {
		t.Fatal(e)
	}
	s = testService(t, d, p.URL)
	defer s.close()
	waitJob(t, s, jobID(1), "uncertain")
	waitJob(t, s, jobID(2), "completed")
	if calls.Load() != 1 {
		t.Fatal(calls.Load())
	}
	if _, e := s.action(jobID(1), "retry"); e != nil {
		t.Fatal(e)
	}
	waitJob(t, s, jobID(1), "completed")
	if calls.Load() != 2 {
		t.Fatal(calls.Load())
	}
}
func TestSettingsKeyBinding(t *testing.T) {
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected inference") }))
	defer p.Close()
	s := testService(t, testDir(t), p.URL)
	defer s.close()
	in := configFor(p.URL + "/a")
	key := "synthetic-provider-key"
	in.Key = &key
	w := httpCall(t, s, "PUT", "/v1/settings", adminTest, "", in, 200)
	if strings.Contains(w.Body.String(), key) {
		t.Fatal("key exposed")
	}
	in.Key = nil
	in.ProviderURL = p.URL + "/b"
	c, e := s.updateConfig(in)
	if e != nil || c.Key != "" {
		t.Fatal("key reused", e)
	}
	in.ProviderURL = "https://untrusted.example/v1"
	if _, e := s.updateConfig(in); e == nil {
		t.Fatal("accepted untrusted origin")
	}
}

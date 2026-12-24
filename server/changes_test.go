package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	bolt "go.etcd.io/bbolt"
)

const originalTest = `{"original":true}`
const replacementTest = `{"sections":[{"id":0,"bullets":["Replacement"]}]}`

func getChanges(t *testing.T, s *Service, cursor string) changePage {
	t.Helper()
	w := httpCall(t, s, "GET", "/v1/changes?cursor="+url.QueryEscape(cursor), useTest, originTest, nil, 200)
	var page changePage
	if e := json.Unmarshal(w.Body.Bytes(), &page); e != nil || page.Entries == nil || page.Cursor == "" || len(page.Entries) > changePageRows {
		t.Fatalf("invalid changes page: %s (%v)", w.Body, e)
	}
	return page
}

// Use the baseline binary's exact cache write and leave sync metadata untouched.
func baselineCacheWrite(t *testing.T, dir string, from, to int, summary string) {
	t.Helper()
	db, e := bolt.Open(filepath.Join(dir, "clarity.db"), 0600, &bolt.Options{Timeout: time.Second})
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	if e = db.Update(func(tx *bolt.Tx) error {
		b, e := tx.CreateBucketIfNotExists(cacheB)
		if e != nil {
			return e
		}
		for n := from; n <= to; n++ {
			seq, e := b.NextSequence()
			if e != nil {
				return e
			}
			if e := put(b, []byte(item(n).Hash), cached{json.RawMessage(summary), seq}); e != nil {
				return e
			}
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
}

func TestChangesSnapshotAndBaselineRollback(t *testing.T) {
	d := testDir(t)
	baselineCacheWrite(t, d, 1, changePageRows+1, originalTest)
	var cursor string
	func() {
		s := testService(t, d, "")
		defer s.close()
		first := getChanges(t, s, "")
		if !first.Reset || !first.More || first.Total != changePageRows+1 || len(first.Entries) != changePageRows {
			t.Fatalf("first snapshot page: reset=%t more=%t total=%d size=%d", first.Reset, first.More, first.Total, len(first.Entries))
		}
		httpCall(t, s, "POST", "/v1/import", adminTest, "", export{4, []entry{{item(0).Hash, json.RawMessage(originalTest)}}}, 200)
		if e := s.db.Update(func(tx *bolt.Tx) error {
			return saveCache(tx, item(1).Hash, json.RawMessage(replacementTest))
		}); e != nil {
			t.Fatal(e)
		}
		second := getChanges(t, s, first.Cursor)
		if second.Reset || !second.More || second.Total != changePageRows+2 || len(second.Entries) != 1 || second.Entries[0].Hash != item(changePageRows+1).Hash {
			t.Fatal(second)
		}
		catchup := getChanges(t, s, second.Cursor)
		if catchup.Reset || catchup.More || len(catchup.Entries) != 2 || catchup.Entries[0].Hash != item(0).Hash || catchup.Entries[1].Hash != item(1).Hash || string(catchup.Entries[1].Summary) != replacementTest {
			t.Fatal(catchup)
		}
		cursor = catchup.Cursor
	}()
	// The downgraded service can read/write the same DB and has no knowledge
	// of the sync bucket. Its updated rows must survive the next startup.
	baselineCacheWrite(t, d, 0, 1, replacementTest)
	baselineCacheWrite(t, d, changePageRows+2, changePageRows+2, originalTest)
	s := testService(t, d, "")
	defer s.close()
	page := getChanges(t, s, cursor)
	if !page.Reset || !page.More || page.Total != changePageRows+3 || len(page.Entries) != changePageRows || string(page.Entries[0].Summary) != replacementTest {
		t.Fatalf("rollback page: reset=%t more=%t total=%d size=%d", page.Reset, page.More, page.Total, len(page.Entries))
	}
	page = getChanges(t, s, page.Cursor)
	if page.Reset || page.More || len(page.Entries) != 3 || page.Entries[2].Hash != item(changePageRows+2).Hash {
		t.Fatal(page)
	}
}

func TestChangesBoundedAndAtomic(t *testing.T) {
	s := testService(t, testDir(t), "")
	defer s.close()
	initial := getChanges(t, s, "bad-cursor")
	if !initial.Reset || initial.More || initial.Total != 0 || len(initial.Entries) != 0 {
		t.Fatal(initial)
	}
	// An invalid entry after a valid one rolls back the cache and journal.
	in := export{4, []entry{{item(2).Hash, json.RawMessage(originalTest)}, {"bad-hash", json.RawMessage(originalTest)}}}
	httpCall(t, s, "POST", "/v1/import", adminTest, "", in, 400)
	if page := getChanges(t, s, initial.Cursor); page.Cursor != initial.Cursor || page.Total != 0 || len(page.Entries) != 0 || page.Reset || page.More {
		t.Fatal(page)
	}
	if e := s.db.Update(func(tx *bolt.Tx) error {
		for range retainedChanges + 1 {
			if e := saveCache(tx, item(1).Hash, json.RawMessage(originalTest)); e != nil {
				return e
			}
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	if e := s.db.View(func(tx *bolt.Tx) error {
		if n := tx.Bucket(changesB).Stats().KeyN; n != retainedChanges {
			t.Fatalf("journal size %d", n)
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	if page := getChanges(t, s, initial.Cursor); !page.Reset || page.More || page.Total != 1 || len(page.Entries) != 1 {
		t.Fatal(page)
	}
	// Cursor at the retention boundary is valid; superseded revisions may
	// yield an empty page, but it must still advance toward the latest row.
	page := getChanges(t, s, s.cacheEpoch+".1")
	if page.Reset || !page.More || len(page.Entries) != 0 || page.Cursor == s.cacheEpoch+".1" {
		t.Fatal(page)
	}
	for i := 0; page.More && i < retainedChanges/changePageRows; i++ {
		page = getChanges(t, s, page.Cursor)
		if page.Reset {
			t.Fatal(page)
		}
	}
	if page.More || len(page.Entries) != 1 || page.Entries[0].Hash != item(1).Hash {
		t.Fatal(page)
	}
}

func TestChangesAdvancePastJobSequenceGaps(t *testing.T) {
	s := testService(t, testDir(t), "")
	defer s.close()
	before := getChanges(t, s, "")
	for i := 1; i <= 2; i++ {
		if i == 2 {
			httpCall(t, s, "POST", "/v1/import", adminTest, "", export{4, []entry{{item(3).Hash, json.RawMessage(originalTest)}}}, 200)
		}
		httpCall(t, s, "POST", "/v1/jobs", useTest, "", Submit{jobID(i), "manual", false, []Item{item(i)}}, 200)
		page := getChanges(t, s, before.Cursor)
		if page.Reset || page.More || page.Cursor == before.Cursor || len(page.Entries) != i-1 {
			t.Fatal(page)
		}
		before = page
	}
	if page := getChanges(t, s, before.Cursor); page.More || page.Reset || page.Cursor != before.Cursor || len(page.Entries) != 0 {
		t.Fatal(page)
	}
}

func TestChangesByteBudget(t *testing.T) {
	s := testService(t, testDir(t), "")
	defer s.close()
	before := getChanges(t, s, "")
	bullet := strings.Repeat(`\u0026`, 2048)
	summary := json.RawMessage(`{"sections":[{"id":0,"bullets":["` + strings.Repeat(bullet+`","`, 255) + bullet + `"]}]}`)
	httpCall(t, s, "POST", "/v1/import", adminTest, "", export{4, []entry{{item(1).Hash, summary}, {item(2).Hash, summary}}}, 200)
	for _, cursor := range []string{"", before.Cursor} {
		first := getChanges(t, s, cursor)
		if !first.More || len(first.Entries) != 1 || first.Entries[0].Hash != item(1).Hash {
			t.Fatalf("first page has %d entries, more=%t", len(first.Entries), first.More)
		}
		second := getChanges(t, s, first.Cursor)
		if second.More || second.Reset || len(second.Entries) != 1 || second.Entries[0].Hash != item(2).Hash {
			t.Fatalf("second page has %d entries, more=%t, reset=%t", len(second.Entries), second.More, second.Reset)
		}
	}
}

func TestStatusCircuitIsRedacted(t *testing.T) {
	const provider = "https://provider.invalid"
	const secret = "internal circuit diagnostic"
	s := testService(t, testDir(t), provider)
	defer s.close()
	in := configFor(provider)
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	if e := s.db.Update(func(tx *bolt.Tx) error {
		c, e := loadConfig(tx)
		if e != nil {
			return e
		}
		c.Circuit = secret
		return put(tx.Bucket(settingsB), configK, c)
	}); e != nil {
		t.Fatal(e)
	}
	for _, token := range []string{useTest, adminTest} {
		w := httpCall(t, s, "GET", "/v1/status", token, originTest, nil, 200)
		var status statusResponse
		if e := json.Unmarshal(w.Body.Bytes(), &status); e != nil || status.Ready || status.ProviderReason != "circuit" || strings.Contains(w.Body.String(), secret) {
			t.Fatalf("status %s (%v)", w.Body, e)
		}
	}
}

func TestChangesReadinessAndForcedReceipt(t *testing.T) {
	var calls atomic.Int32
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		providerReply(w)
	}))
	defer p.Close()
	s := testService(t, testDir(t), p.URL)
	defer s.close()
	for _, path := range []string{"/v1/status", "/v1/changes"} {
		httpCall(t, s, "GET", path, "", originTest, nil, 401)
		httpCall(t, s, "GET", path, useTest, "https://denied.example", nil, 403)
	}
	httpCall(t, s, "GET", "/v1/not-present", useTest, originTest, nil, 404)
	httpCall(t, s, "GET", "/v1/changes?cursor="+strings.Repeat("a", 1024), useTest, originTest, nil, 400)
	status := func(ready bool, reason string, total uint64) {
		t.Helper()
		w := httpCall(t, s, "GET", "/v1/status", useTest, originTest, nil, 200)
		var out statusResponse
		if e := json.Unmarshal(w.Body.Bytes(), &out); e != nil || out != (statusResponse{Total: total, Ready: ready, ProviderReason: reason}) || strings.Contains(w.Body.String(), "synthetic-provider-secret") || strings.Contains(w.Body.String(), p.URL) {
			t.Fatalf("status %s (%v)", w.Body, e)
		}
	}
	status(false, "config", 0)
	w := httpCall(t, s, "GET", "/v1/status", adminTest, originTest, nil, 200)
	var admin statusResponse
	if e := json.Unmarshal(w.Body.Bytes(), &admin); e != nil || !admin.Admin {
		t.Fatalf("admin status %s (%v)", w.Body, e)
	}
	in := configFor(p.URL)
	key := "synthetic-provider-secret"
	in.Key = &key
	in.MaxCost = 1
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	status(false, "prices", 0)
	in.InputPrice, in.OutputPrice = 1, 1
	if _, e := s.updateConfig(in); e != nil {
		t.Fatal(e)
	}
	httpCall(t, s, "POST", "/v1/import", adminTest, "", export{4, []entry{{item(1).Hash, json.RawMessage(originalTest)}}}, 200)
	status(true, "", 1)
	before := getChanges(t, s, "")
	if calls.Load() != 0 {
		t.Fatal("free endpoints called provider")
	}
	job := Submit{jobID(1), "manual", true, []Item{item(1)}}
	httpCall(t, s, "POST", "/v1/jobs", useTest, "", job, 200)
	receipt := waitJob(t, s, job.ID, "completed")
	if receipt.Completed != 1 || receipt.InputTokens != 10 || receipt.OutputTokens != 5 || receipt.Cost != 0.000015 {
		t.Fatal(receipt)
	}
	page := getChanges(t, s, before.Cursor)
	if page.Reset || page.More || page.Total != 1 || len(page.Entries) != 1 || page.Entries[0].Hash != item(1).Hash || !strings.Contains(string(page.Entries[0].Summary), "Damage: 1 fire") {
		t.Fatal(page)
	}
	httpCall(t, s, "POST", "/v1/jobs", useTest, "", job, 200)
	httpCall(t, s, "POST", "/v1/jobs/"+job.ID+"/retry", useTest, "", struct{}{}, 409)
	status(true, "", 1)
	if after := getChanges(t, s, page.Cursor); after.Cursor != page.Cursor || len(after.Entries) != 0 || calls.Load() != 1 {
		t.Fatalf("unexpected change or duplicate provider request: %+v, calls=%d", after, calls.Load())
	}
}

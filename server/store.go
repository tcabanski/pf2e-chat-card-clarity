package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync"
	"time"

	ns "github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
	bolt "go.etcd.io/bbolt"
)

var jobsB = []byte("jobs")
var archiveB = []byte("job-ids")
var uncertainB = []byte("uncertain-hashes")
var itemsB = []byte("items")
var readyB = []byte("ready-items") // Index of pending source items, not a second broker.
var cacheB = []byte("cache")
var settingsB = []byte("settings")
var configK = []byte("config")
var rateK = []byte("rate")

type rateState struct{ Next, Blocked time.Time }

func (s *Service) saveRate(tx *bolt.Tx) error {
	return put(tx.Bucket(settingsB), rateK, rateState{s.next, s.blocked})
}
func (s *Service) reserve(tx *bolt.Tx, c Config) error {
	if c.RPM == 0 {
		return nil
	}
	s.next = time.Now().Add(max(time.Nanosecond, time.Minute/time.Duration(c.RPM)))
	return s.saveRate(tx)
}

var missing = errors.New("Not found.")
var conflict = errors.New("Job action unavailable.")

type Failure struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}
type Job struct {
	ID           string    `json:"id"`
	Kind         string    `json:"kind"`
	Force        bool      `json:"force"`
	State        string    `json:"state"`
	Total        int       `json:"total"`
	Pending      int       `json:"pending"`
	Skipped      int       `json:"skipped"`
	Failed       int       `json:"failed"`
	Completed    int       `json:"completed"`
	Uncertain    int       `json:"uncertain"`
	InputTokens  int64     `json:"inputTokens"`
	OutputTokens int64     `json:"outputTokens"`
	UsageKnown   bool      `json:"usageKnown"`
	CostKnown    bool      `json:"costKnown"`
	Cost         float64   `json:"cost"`
	ElapsedMs    int64     `json:"elapsedMs"`
	Reason       string    `json:"reason"`
	Failures     []Failure `json:"failures"`
}
type record struct {
	Job
	Created       int64
	Revision      uint64
	Active        int
	Started       int64
	Stopped       bool
	RevisionSeq   uint64
	InvalidStreak int
}
type work struct {
	Item
	State     string
	Queued    bool
	Attempts  int
	Correct   bool
	NotBefore int64
	Reason    string
}
type ref struct {
	ID    string
	Index string
}
type readyItem struct {
	Hash      string
	NotBefore int64
}

// Keep the small readiness index in the same transaction as its source.
func saveWork(tx *bolt.Tx, r ref, w work) error {
	if e := put(tx.Bucket(itemsB).Bucket([]byte(r.ID)), []byte(r.Index), w); e != nil {
		return e
	}
	b, e := tx.Bucket(readyB).CreateBucketIfNotExists([]byte(r.ID))
	if e != nil {
		return e
	}
	if w.State == "pending" {
		return put(b, []byte(r.Index), readyItem{w.Hash, w.NotBefore})
	}
	return b.Delete([]byte(r.Index))
}
func deleteWork(tx *bolt.Tx, r ref) error {
	if e := tx.Bucket(itemsB).Bucket([]byte(r.ID)).Delete([]byte(r.Index)); e != nil {
		return e
	}
	if b := tx.Bucket(readyB).Bucket([]byte(r.ID)); b != nil {
		return b.Delete([]byte(r.Index))
	}
	return nil
}

type cached struct {
	Summary json.RawMessage
	Seq     uint64
}
type Submit struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Force bool   `json:"force"`
	Items []Item `json:"items"`
}

func (in *Submit) UnmarshalJSON(b []byte) error {
	type input Submit
	var raw map[string]json.RawMessage
	if json.Unmarshal(b, &raw) != nil {
		return invalid
	}
	for _, k := range []string{"id", "kind", "force", "items"} {
		if len(raw[k]) == 0 || string(raw[k]) == "null" {
			return invalid
		}
	}
	var items []map[string]json.RawMessage
	if json.Unmarshal(raw["items"], &items) != nil || len(items) > 5000 {
		return invalid
	}
	for _, item := range items {
		for _, k := range []string{"hash", "name", "sections", "context"} {
			if len(item[k]) == 0 || string(item[k]) == "null" {
				return invalid
			}
		}
	}
	return decode(b, (*input)(in))
}

type Service struct {
	db                 *bolt.DB
	broker             *ns.Server
	nc                 *nats.Conn
	js                 jetstream.JetStream
	consumers          [2]jetstream.Consumer
	allowed, providers map[string]bool
	admin, token       string
	mu                 sync.Mutex
	active             map[string]bool
	count              int
	next               time.Time
	blocked            time.Time
	ctx                context.Context
	cancel             context.CancelFunc
	wg                 sync.WaitGroup
	wake               chan struct{}
	cacheEpoch         string
	cacheStart         uint64
}

func put(b *bolt.Bucket, k []byte, v any) error {
	data, e := json.Marshal(v)
	if e != nil {
		return e
	}
	return b.Put(k, data)
}
func get(b *bolt.Bucket, k []byte, v any) error {
	if b == nil {
		return missing
	}
	data := b.Get(k)
	if data == nil {
		return missing
	}
	return json.Unmarshal(data, v)
}

// Snapshot keys before writing to avoid cursor invalidation.
func eachMutable(b *bolt.Bucket, fn func([]byte, []byte) error) error {
	var keys [][]byte
	if e := b.ForEach(func(k, v []byte) error { keys = append(keys, append([]byte(nil), k...)); return nil }); e != nil {
		return e
	}
	for _, k := range keys {
		if e := fn(k, b.Get(k)); e != nil {
			return e
		}
	}
	return nil
}
func loadJob(tx *bolt.Tx, id string) (record, error) {
	var j record
	e := get(tx.Bucket(jobsB), []byte(id), &j)
	if e == missing {
		e = get(tx.Bucket(archiveB), []byte(id), &j)
	}
	return j, e
}
func saveJob(tx *bolt.Tx, j record) error { return put(tx.Bucket(jobsB), []byte(j.ID), j) }
func loadConfig(tx *bolt.Tx) (Config, error) {
	var c Config
	e := get(tx.Bucket(settingsB), configK, &c)
	return c, e
}
func (j *record) settle() {
	if j.Pending == 0 {
		if j.Stopped {
			j.State = "cancelled"
		} else if j.Uncertain > 0 {
			j.State = "uncertain"
		} else if j.Failed > 0 {
			j.State = "failed"
		} else {
			j.State = "completed"
		}
		j.stopClock()
	} else if j.State != "paused" && j.State != "cancelled" {
		if j.Active > 0 || j.Started != 0 {
			j.State = "running"
		} else {
			j.State = "pending"
		}
	}
}
func (j *record) stopClock() {
	if j.Started != 0 {
		j.ElapsedMs += max(0, time.Now().UnixMilli()-j.Started)
		j.Started = 0
	}
}
func (j record) public() Job {
	if j.Started != 0 {
		j.ElapsedMs += max(0, time.Now().UnixMilli()-j.Started)
	}
	return j.Job
}
func (j *record) pause(reason string) { j.State = "paused"; j.Reason = reason; j.stopClock() }
func (j *record) failure(w work, category string) {
	if len(j.Failures) < 50 {
		j.Failures = append(j.Failures, Failure{w.Name, category})
	}
}
func openService(dir string, allowed, providers map[string]bool, admin, token string) (*Service, error) {
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	if info, e := os.Lstat(dir); e != nil || !info.IsDir() {
		return nil, errors.New("Invalid data directory")
	}
	if e := os.Chmod(dir, 0700); e != nil {
		return nil, e
	}
	dbPath := filepath.Join(dir, "clarity.db")
	if info, e := os.Lstat(dbPath); e == nil && !info.Mode().IsRegular() || e != nil && !os.IsNotExist(e) {
		return nil, errors.New("Invalid database file")
	}
	db, e := bolt.Open(dbPath, 0600, &bolt.Options{Timeout: time.Second})
	if e != nil {
		return nil, e
	}
	if e := os.Chmod(dbPath, 0600); e != nil {
		db.Close()
		return nil, e
	}
	s := &Service{db: db, allowed: allowed, providers: providers, admin: admin, token: token, active: map[string]bool{}, wake: make(chan struct{}, 1)}
	s.ctx, s.cancel = context.WithCancel(context.Background())
	ok := false
	defer func() {
		if !ok {
			s.close()
		}
	}()
	e = db.Update(func(tx *bolt.Tx) error {
		for _, b := range [][]byte{jobsB, itemsB, cacheB, settingsB, archiveB, uncertainB} {
			if _, e := tx.CreateBucketIfNotExists(b); e != nil {
				return e
			}
		}
		if tx.Bucket(settingsB).Get(configK) == nil {
			if e := put(tx.Bucket(settingsB), configK, defaults()); e != nil {
				return e
			}
		} else if _, e := loadConfig(tx); e != nil {
			return e
		}
		var rate rateState
		if e := get(tx.Bucket(settingsB), rateK, &rate); e != nil && e != missing {
			return e
		}
		s.next, s.blocked = rate.Next, rate.Blocked
		return s.initChanges(tx)
	})
	if e != nil {
		return nil, e
	}
	s.broker, e = ns.NewServer(&ns.Options{DontListen: true, NoSigs: true, NoLog: true, JetStream: true, StoreDir: filepath.Join(dir, "jetstream")})
	if e != nil {
		return nil, e
	}
	go s.broker.Start()
	if !s.broker.ReadyForConnections(10 * time.Second) {
		return nil, errors.New("Broker not ready")
	}
	s.nc, e = nats.Connect("", nats.InProcessServer(s.broker))
	if e != nil {
		return nil, e
	}
	s.js, e = jetstream.New(s.nc)
	if e != nil {
		return nil, e
	}
	ctx, cancel := context.WithTimeout(s.ctx, 10*time.Second)
	defer cancel()
	for i, name := range []string{"LIVE", "BULK"} {
		st, e := s.js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{Name: name, Subjects: []string{"work." + name}, Storage: jetstream.FileStorage, Retention: jetstream.WorkQueuePolicy, Discard: jetstream.DiscardNew})
		if e != nil {
			return nil, e
		}
		// bbolt owns acceptance and in-flight recovery; discard stale broker refs.
		if e := st.Purge(ctx); e != nil {
			return nil, e
		}
		s.consumers[i], e = st.CreateOrUpdateConsumer(ctx, jetstream.ConsumerConfig{Durable: "worker", AckPolicy: jetstream.AckExplicitPolicy, AckWait: 10 * time.Minute, MaxAckPending: 10000})
		if e != nil {
			return nil, e
		}
	}
	e = s.recover()
	if e != nil {
		return nil, e
	}
	s.wg.Add(1)
	go s.loop()
	ok = true
	return s, nil
}
func (s *Service) close() {
	s.cancel()
	s.wg.Wait()
	if s.nc != nil {
		s.nc.Close()
	}
	if s.broker != nil {
		s.broker.Shutdown()
		s.broker.WaitForShutdown()
	}
	s.db.Close()
}
func (s *Service) signal() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}
func (s *Service) recover() error {
	return s.db.Update(func(tx *bolt.Tx) error {
		if e := tx.DeleteBucket(readyB); e != nil && e != bolt.ErrBucketNotFound {
			return e
		}
		if _, e := tx.CreateBucket(readyB); e != nil {
			return e
		}
		return eachMutable(tx.Bucket(jobsB), func(k, v []byte) error {
			j, e := loadJob(tx, string(k))
			if e != nil {
				return e
			}
			b := tx.Bucket(itemsB).Bucket(k)
			if b == nil {
				if j.Pending > 0 {
					return errors.New("Missing job items")
				}
				return nil
			}
			j.stopClock()
			j.Active = 0
			pending := 0
			e = eachMutable(b, func(k, v []byte) error {
				var w work
				if e := json.Unmarshal(v, &w); e != nil {
					return e
				}
				switch w.State {
				case "inflight":
					j.UsageKnown = false
					if e := tx.Bucket(uncertainB).Put([]byte(w.Hash), []byte{1}); e != nil {
						return e
					}
					w.State = "uncertain"
					w.Reason = reasons["uncertain"]
					j.Pending--
					j.Uncertain++
					j.failure(w, w.Reason)
				case "pending":
					pending++
					w.Queued = false
				case "failed", "uncertain":
					return nil
				default:
					return errors.New("Invalid stored work state")
				}
				return saveWork(tx, ref{j.ID, string(k)}, w)
			})
			if e != nil {
				return e
			}
			if pending != j.Pending {
				return errors.New("Stored job pending count mismatch")
			}
			if j.Uncertain > 0 && j.Pending > 0 && !j.Stopped {
				j.pause(reasons["uncertain"])
			}
			j.settle()
			return saveJob(tx, j)
		})
	})
}
func (s *Service) submit(in Submit) (Job, error) {
	if !uuidRE.MatchString(in.ID) || (in.Kind != "live" && in.Kind != "manual" && in.Kind != "bulk") || len(in.Items) == 0 || len(in.Items) > 5000 {
		return Job{}, invalid
	}
	for _, it := range in.Items {
		if _, _, e := it.mapping(); e != nil {
			return Job{}, e
		}
	}
	var out Job
	e := s.db.Update(func(tx *bolt.Tx) error {
		if j, e := loadJob(tx, in.ID); e == nil {
			out = j.public()
			return nil
		} else if e != missing {
			return e
		}
		c, e := loadConfig(tx)
		if e != nil {
			return e
		}
		seq, e := tx.Bucket(cacheB).NextSequence()
		if e != nil {
			return e
		}
		j := record{Job: Job{ID: in.ID, Kind: in.Kind, Force: in.Force, State: "pending", Total: len(in.Items), Pending: len(in.Items), UsageKnown: true, CostKnown: true, Failures: []Failure{}}, Created: time.Now().UnixNano(), Revision: c.Revision, RevisionSeq: seq}
		_, e = tx.Bucket(itemsB).CreateBucket([]byte(in.ID))
		if e != nil {
			return e
		}
		seen := map[string]bool{}
		for i, it := range in.Items {
			var hit cached
			e := get(tx.Bucket(cacheB), []byte(it.Hash), &hit)
			if e != nil && e != missing {
				return e
			}
			if seen[it.Hash] || !in.Force && e == nil {
				j.Skipped++
				j.Pending--
				continue
			}
			seen[it.Hash] = true
			if e := saveWork(tx, ref{in.ID, strconv.Itoa(i)}, work{Item: it, State: "pending"}); e != nil {
				return e
			}
		}
		j.settle()
		out = j.public()
		if e := saveJob(tx, j); e != nil {
			return e
		}
		return prune(tx)
	})
	s.signal()
	return out, e
}
func prune(tx *bolt.Tx) error {
	var terminal []record
	e := tx.Bucket(jobsB).ForEach(func(k, v []byte) error {
		var j record
		if e := json.Unmarshal(v, &j); e != nil {
			return e
		}
		// Unresolved paid outcomes must retain their explicit retry inputs.
		if j.Pending == 0 && (j.Uncertain == 0 || j.Stopped) {
			terminal = append(terminal, j)
		}
		return nil
	})
	if e != nil {
		return e
	}
	sort.Slice(terminal, func(i, k int) bool { return terminal[i].Created > terminal[k].Created })
	for i, j := range terminal {
		if i < 100 {
			continue
		}
		if e := tx.Bucket(itemsB).DeleteBucket([]byte(j.ID)); e != nil && e != bolt.ErrBucketNotFound {
			return e
		}
		if e := tx.Bucket(readyB).DeleteBucket([]byte(j.ID)); e != nil && e != bolt.ErrBucketNotFound {
			return e
		}
		// Keep a compact terminal idempotency receipt; history and retry inputs are bounded.
		j.Failures = []Failure{}
		if e := put(tx.Bucket(archiveB), []byte(j.ID), j); e != nil {
			return e
		}
		if e := tx.Bucket(jobsB).Delete([]byte(j.ID)); e != nil {
			return e
		}
	}
	return nil
}
func (s *Service) action(id, verb string) (Job, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out Job
	e := s.db.Update(func(tx *bolt.Tx) error {
		j, e := loadJob(tx, id)
		if e != nil {
			return e
		}
		b := tx.Bucket(itemsB).Bucket([]byte(id))
		if b == nil {
			return conflict
		}
		c, e := loadConfig(tx)
		if e != nil {
			return e
		}
		switch verb {
		case "pause":
			if j.Pending == 0 || j.Stopped {
				return conflict
			}
			j.pause("Paused.")
		case "resume":
			if j.State != "paused" || j.Active > 0 {
				return conflict
			}
			j.State = "pending"
			j.Reason = ""
			j.Revision = c.Revision
		case "cancel":
			if j.Pending == 0 {
				return conflict
			}
			j.Stopped = true
			j.State = "cancelled"
			j.Reason = reasons["cancelled"]
			j.stopClock()
			if e := eachMutable(b, func(k, v []byte) error {
				var w work
				if e := json.Unmarshal(v, &w); e != nil {
					return e
				}
				if w.State == "pending" || w.State == "failed" || w.State == "uncertain" {
					if w.State == "pending" {
						j.Pending--
						j.Skipped++
					}
					return deleteWork(tx, ref{id, string(k)})
				}
				return nil
			}); e != nil {
				return e
			}
		case "retry":
			if j.Active > 0 || j.Failed+j.Uncertain == 0 || j.Stopped {
				return conflict
			}
			if e := eachMutable(b, func(k, v []byte) error {
				var w work
				if e := json.Unmarshal(v, &w); e != nil {
					return e
				}
				if w.State == "failed" || w.State == "uncertain" {
					if w.State == "failed" {
						j.Failed--
					} else {
						j.Uncertain--
						if e := tx.Bucket(uncertainB).Delete([]byte(w.Hash)); e != nil {
							return e
						}
					}
					j.Pending++
					w.State = "pending"
					w.Queued = false
					w.Attempts = 0
					w.NotBefore = 0
					return saveWork(tx, ref{id, string(k)}, w)
				}
				return nil
			}); e != nil {
				return e
			}
			j.State = "pending"
			j.Revision = c.Revision
			j.Reason = ""
			j.Failures = []Failure{}
		default:
			return missing
		}
		if verb == "resume" || verb == "retry" {
			j.InvalidStreak = 0
			c.Circuit = ""
			if e := put(tx.Bucket(settingsB), configK, c); e != nil {
				return e
			}
		}
		j.settle()
		out = j.public()
		return saveJob(tx, j)
	})
	s.signal()
	return out, e
}
func (s *Service) loop() {
	defer s.wg.Done()
	tick := time.NewTicker(150 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-tick.C:
		case <-s.wake:
		}
		s.schedule()
	}
}

func (s *Service) available(c Config) bool {
	return s.ctx.Err() == nil && s.count < c.Concurrency && !time.Now().Before(s.next) && !time.Now().Before(s.blocked)
}

func jobBusy(j record, c Config) bool {
	// Reserve room for every in-flight response to be invalid.
	return j.Active+j.InvalidStreak >= 5 || j.Active > 0 && (c.MaxTokens > 0 || c.MaxCost > 0 || c.MaxMinutes > 0)
}

func (s *Service) nextRef() (ref, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var r ref
	var lane int
	e := s.db.View(func(tx *bolt.Tx) error {
		c, e := loadConfig(tx)
		if e != nil || !s.available(c) {
			return e
		}
		for lane = 0; lane < 2; lane++ {
			b := tx.Bucket(readyB)
			jobs := b.Cursor()
			for k, _ := jobs.First(); k != nil; k, _ = jobs.Next() {
				items := b.Bucket(k).Cursor()
				ik, v := items.First()
				if ik == nil {
					continue
				}
				j, e := loadJob(tx, string(k))
				if e != nil {
					return e
				}
				if (j.Kind == "bulk") != (lane == 1) || j.State != "pending" && j.State != "running" || jobBusy(j, c) {
					continue
				}
				for ; ik != nil; ik, v = items.Next() {
					var w readyItem
					if e := json.Unmarshal(v, &w); e != nil {
						return e
					}
					if !s.active[w.Hash] && time.Now().UnixMilli() >= w.NotBefore {
						r = ref{j.ID, string(ik)}
						return nil
					}
				}
			}
		}
		return nil
	})
	return r, lane, e
}

func fetchOne(consumer jetstream.Consumer) (jetstream.Msg, error) {
	batch, e := consumer.FetchNoWait(1)
	if e != nil {
		return nil, e
	}
	var msg jetstream.Msg
	for m := range batch.Messages() {
		msg = m
	}
	return msg, batch.Error()
}

// Publish only on demand, outside the service mutex. Until dispatch commits,
// the source remains indexed; duplicate or stale broker refs are harmless.
func (s *Service) schedule() {
	for i := 0; i < 64; i++ {
		r, lane, e := s.nextRef()
		if e != nil {
			s.storageFailed()
			return
		}
		if r.ID == "" {
			return
		}
		msg, e := fetchOne(s.consumers[lane])
		if e != nil {
			return
		}
		if msg == nil {
			ctx, cancel := context.WithTimeout(s.ctx, time.Second)
			b, _ := json.Marshal(r)
			_, e = s.js.Publish(ctx, []string{"work.LIVE", "work.BULK"}[lane], b)
			cancel()
			if e != nil {
				return
			}
			msg, e = fetchOne(s.consumers[lane])
			if e != nil || msg == nil {
				return
			}
		}
		if !s.dispatch(msg) {
			return
		}
	}
	s.signal()
}
func (s *Service) dispatch(msg jetstream.Msg) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	var c Config
	var r ref
	if json.Unmarshal(msg.Data(), &r) != nil {
		_ = msg.Ack()
		return true
	}
	var w work
	var send bool
	e := s.db.Update(func(tx *bolt.Tx) error {
		var e error
		c, e = loadConfig(tx)
		if e != nil || !s.available(c) {
			return e
		}
		j, e := loadJob(tx, r.ID)
		if e == missing {
			return nil
		}
		if e != nil {
			return e
		}
		b := tx.Bucket(itemsB).Bucket([]byte(r.ID))
		e = get(b, []byte(r.Index), &w)
		if e == missing {
			return nil
		}
		if e != nil {
			return e
		}
		if w.State != "pending" {
			return nil
		}
		if j.State == "paused" || j.Stopped || s.active[w.Hash] || time.Now().UnixMilli() < w.NotBefore || jobBusy(j, c) {
			return nil
		}
		var hit cached
		e = get(tx.Bucket(cacheB), []byte(w.Hash), &hit)
		if e != nil && e != missing {
			return e
		}
		if e == nil && (!j.Force || hit.Seq > j.RevisionSeq) {
			j.Pending--
			j.Skipped++
			j.settle()
			if e := deleteWork(tx, r); e != nil {
				return e
			}
			return saveJob(tx, j)
		}
		if tx.Bucket(uncertainB).Get([]byte(w.Hash)) != nil {
			w.State = "uncertain"
			w.Queued = false
			w.Reason = reasons["uncertain"]
			j.Uncertain++
			j.Pending--
			j.failure(w, w.Reason)
			j.pause(w.Reason)
			j.settle()
			if e := saveWork(tx, r, w); e != nil {
				return e
			}
			return saveJob(tx, j)
		}
		reason := ""
		switch {
		case j.Revision != c.Revision:
			reason = reasons["changed"]
		case c.Circuit != "":
			reason = c.Circuit
		case !c.ready(s.providers):
			reason = reasons["config"]
		case c.missingPrices():
			reason = reasons["prices"]
		case budget(j, c):
			reason = reasons["budget"]
		}
		if reason != "" {
			j.pause(reason)
			w.Queued = false
			if e := saveWork(tx, r, w); e != nil {
				return e
			}
			return saveJob(tx, j)
		}
		if e := s.reserve(tx, c); e != nil {
			return e
		}
		w.State = "inflight"
		w.Attempts++
		j.Active++
		j.State = "running"
		if j.Started == 0 {
			j.Started = time.Now().UnixMilli()
		}
		if e := saveWork(tx, r, w); e != nil {
			return e
		}
		send = true
		return saveJob(tx, j)
	})
	if e != nil {
		s.storageFailed()
		return false
	}
	if !send {
		_ = msg.Ack()
		return true
	}
	s.active[w.Hash] = true
	s.count++
	s.wg.Add(1)
	go s.run(c, r, w, msg)
	return true
}
func budget(j record, c Config) bool {
	return c.MaxTokens > 0 && (!j.UsageKnown || j.InputTokens+j.OutputTokens >= c.MaxTokens) || c.MaxCost > 0 && (c.missingPrices() || !j.UsageKnown || j.Cost >= c.MaxCost) || c.MaxMinutes > 0 && float64(j.public().ElapsedMs) >= c.MaxMinutes*60000
}
func pauseProvider(tx *bolt.Tx, c Config, reason, except string) error {
	c.Circuit = reason
	if e := put(tx.Bucket(settingsB), configK, c); e != nil {
		return e
	}
	return eachMutable(tx.Bucket(jobsB), func(k, v []byte) error {
		if string(k) == except {
			return nil
		}
		var j record
		if e := json.Unmarshal(v, &j); e != nil {
			return e
		}
		if j.Pending > 0 && !j.Stopped {
			j.pause(reason)
			return saveJob(tx, j)
		}
		return nil
	})
}
func (s *Service) storageFailed() {
	// Fail closed; restart reconciles durable in-flight markers rather than charging again.
	s.cancel()
	fmt.Fprintln(os.Stderr, "Persistent worker unavailable.")
}
func (s *Service) run(c Config, r ref, w work, msg jetstream.Msg) {
	defer s.wg.Done()
	result := requestSummary(s.ctx, c, w.Item, w.Correct)
	s.mu.Lock()
	defer s.mu.Unlock()
	defer func() { delete(s.active, w.Hash); s.count--; s.signal() }()
	if result.Category == "rate" {
		if until := time.Now().Add(result.Delay); until.After(s.blocked) {
			s.blocked = until
		}
	}
	e := s.db.Update(func(tx *bolt.Tx) error {
		if result.Category == "rate" {
			if e := s.saveRate(tx); e != nil {
				return e
			}
		}
		j, e := loadJob(tx, r.ID)
		if e != nil {
			return e
		}
		j.Active--
		if result.malformed() {
			j.InvalidStreak++
		} else {
			j.InvalidStreak = 0
		}
		j.InputTokens += result.Input
		j.OutputTokens += result.Output
		j.UsageKnown = j.UsageKnown && result.Known
		j.CostKnown = j.CostKnown && c.InputPrice > 0 && c.OutputPrice > 0
		j.Cost += (float64(result.Input)*c.InputPrice + float64(result.Output)*c.OutputPrice) / 1e6
		w.Queued = false
		current, e := loadConfig(tx)
		if e != nil {
			return e
		}
		if result.Category == "" {
			if e := saveCache(tx, w.Hash, result.Summary); e != nil {
				return e
			}
			j.Completed++
			j.Pending--
			if e := deleteWork(tx, r); e != nil {
				return e
			}
		} else if result.ambiguous() || s.ctx.Err() != nil {
			if e := tx.Bucket(uncertainB).Put([]byte(w.Hash), []byte{1}); e != nil {
				return e
			}
			w.State = "uncertain"
			w.Reason = reasons["uncertain"]
			j.Uncertain++
			j.Pending--
			j.failure(w, w.Reason)
			j.pause(w.Reason)
			if e := saveWork(tx, r, w); e != nil {
				return e
			}
		} else if j.Stopped {
			j.Pending--
			j.Skipped++
			if e := deleteWork(tx, r); e != nil {
				return e
			}
		} else if c.RetryOnce && w.Attempts < 2 && j.InvalidStreak < 5 && result.retryable() && !budget(j, c) && current.Revision == c.Revision {
			w.State = "pending"
			w.Correct = result.Category == "placeholders"
			w.NotBefore = time.Now().Add(max(time.Second, result.Delay)).UnixMilli()
			if e := saveWork(tx, r, w); e != nil {
				return e
			}
		} else {
			w.State = "failed"
			w.Reason = result.reason()
			j.Failed++
			j.Pending--
			j.failure(w, w.Reason)
			j.Reason = w.Reason
			if result.circuit() {
				j.pause(w.Reason)
			}
			if e := saveWork(tx, r, w); e != nil {
				return e
			}
		}
		if current.Revision == c.Revision && (result.Category == "auth" || result.Category == "credit" || result.circuit() && (w.State == "failed" || w.State == "uncertain")) {
			if e := pauseProvider(tx, current, result.reason(), j.ID); e != nil {
				return e
			}
		}
		if j.Pending > 0 && !j.Stopped {
			if j.InvalidStreak >= 5 {
				j.pause(reasons["invalid-limit"])
			} else if j.State != "paused" && budget(j, c) {
				j.pause(reasons["budget"])
			}
		}
		j.settle()
		if e := saveJob(tx, j); e != nil {
			return e
		}
		return prune(tx)
	})
	if e == nil {
		_ = msg.Ack()
	} else {
		s.storageFailed()
	}
}

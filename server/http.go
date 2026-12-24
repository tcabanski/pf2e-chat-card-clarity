package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	bolt "go.etcd.io/bbolt"
)

type publicSettings struct {
	Settings
	Admin  bool `json:"admin"`
	HasKey bool `json:"hasKey"`
}

func publicConfig(c Config, admin bool) publicSettings {
	return publicSettings{c.Settings, admin, c.Key != ""}
}

type configInput struct {
	Settings
	Key      *string `json:"key,omitempty"`
	ClearKey bool    `json:"clearKey"`
}

func (in *configInput) UnmarshalJSON(b []byte) error {
	type input configInput
	var raw map[string]json.RawMessage
	if json.Unmarshal(b, &raw) != nil {
		return invalid
	}
	for _, k := range []string{"providerUrl", "model", "summaryPrompt", "reasoningEffort", "requestTimeout", "concurrency", "retryOnce", "rpm", "maxTokens", "maxCost", "inputPrice", "outputPrice", "maxMinutes"} {
		if len(raw[k]) == 0 || string(raw[k]) == "null" {
			return invalid
		}
	}
	for _, k := range []string{"key", "clearKey"} {
		if string(raw[k]) == "null" {
			return invalid
		}
	}
	return decode(b, (*input)(in))
}

type entry struct {
	Hash    string          `json:"hash"`
	Summary json.RawMessage `json:"summary"`
}
type export struct {
	Version int     `json:"version"`
	Entries []entry `json:"entries"`
}

func send(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, text string) {
	send(w, status, map[string]string{"error": text})
}
func respond(w http.ResponseWriter, v any, e error) {
	switch {
	case e == nil:
		send(w, 200, v)
	case errors.Is(e, missing):
		fail(w, 404, "Not found.")
	case errors.Is(e, invalid):
		fail(w, 400, "Invalid request.")
	case errors.Is(e, conflict):
		fail(w, 409, e.Error())
	default:
		fail(w, 500, "Storage unavailable.")
	}
}
func body(w http.ResponseWriter, r *http.Request, v any, limit int64) bool {
	if !strings.EqualFold(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]), "application/json") {
		fail(w, 415, "JSON required.")
		return false
	}
	b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if e != nil {
		fail(w, 413, "Request too large or unreadable.")
		return false
	}
	if len(bytes.TrimSpace(b)) == 0 || bytes.TrimSpace(b)[0] != '{' || decode(b, v) != nil {
		fail(w, 400, "Invalid request.")
		return false
	}
	return true
}
func equal(a, b string) bool {
	x, y := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return b != "" && subtle.ConstantTimeCompare(x[:], y[:]) == 1
}
func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Add("Vary", "Origin")
	o := r.Header.Get("Origin")
	if o != "" {
		if !s.allowed[o] {
			fail(w, 403, "Origin denied.")
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", o)
	}
	if r.Method == http.MethodOptions {
		w.Header().Add("Vary", "Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network")
		if o == "" || !s.allowed[o] {
			fail(w, 403, "Origin denied.")
			return
		}
		switch r.Header.Get("Access-Control-Request-Method") {
		case "GET", "POST", "PUT":
		default:
			fail(w, 405, "Method denied.")
			return
		}
		for _, h := range strings.Split(r.Header.Get("Access-Control-Request-Headers"), ",") {
			switch strings.ToLower(strings.TrimSpace(h)) {
			case "", "authorization", "content-type":
			default:
				fail(w, 403, "Header denied.")
				return
			}
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		if r.Header.Get("Access-Control-Request-Private-Network") == "true" {
			w.Header().Set("Access-Control-Allow-Private-Network", "true")
		}
		w.WriteHeader(204)
		return
	}
	if r.URL.Path == "/health" && r.Method == "GET" {
		if s.ctx.Err() != nil {
			fail(w, 503, "Service unavailable.")
			return
		}
		send(w, 200, map[string]bool{"ok": true})
		return
	}
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	admin := ok && equal(token, s.admin)
	if !admin && (!ok || !equal(token, s.token)) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		fail(w, 401, "Unauthorized.")
		return
	}
	if s.ctx.Err() != nil {
		fail(w, 503, "Service unavailable.")
		return
	}
	path := r.URL.Path
	method := r.Method
	needsAdmin := method == "PUT" && path == "/v1/settings" || method == "POST" && (path == "/v1/test" || path == "/v1/import")
	if needsAdmin && !admin {
		fail(w, 403, "Admin required.")
		return
	}
	switch {
	case path == "/v1/settings" && method == "GET":
		var c Config
		e := s.db.View(func(tx *bolt.Tx) error { var e error; c, e = loadConfig(tx); return e })
		respond(w, publicConfig(c, admin), e)
	case path == "/v1/settings" && method == "PUT":
		var in configInput
		if !body(w, r, &in, 128*1024) {
			return
		}
		c, e := s.updateConfig(in)
		respond(w, publicConfig(c, admin), e)
	case path == "/v1/test" && method == "POST":
		var in struct{}
		if r.ContentLength != 0 && !body(w, r, &in, 1024) {
			return
		}
		s.testProvider(w, r)
	case path == "/v1/status" && method == "GET":
		s.status(w, admin)
	case path == "/v1/changes" && method == "GET":
		s.changes(w, r)
	case strings.HasPrefix(path, "/v1/cache/") && method == "GET":
		h := strings.TrimPrefix(path, "/v1/cache/")
		if !hashRE.MatchString(h) {
			respond(w, nil, invalid)
			return
		}
		var c cached
		e := s.db.View(func(tx *bolt.Tx) error { return get(tx.Bucket(cacheB), []byte(h), &c) })
		respond(w, entry{h, c.Summary}, e)
	case path == "/v1/lookup" && method == "POST":
		var in struct {
			Hashes []string `json:"hashes"`
		}
		if !body(w, r, &in, 32<<20) {
			return
		}
		if in.Hashes == nil || len(in.Hashes) > 5000 {
			respond(w, nil, invalid)
			return
		}
		hits := []string{}
		e := s.db.View(func(tx *bolt.Tx) error {
			for _, h := range in.Hashes {
				if !hashRE.MatchString(h) {
					return invalid
				}
				if tx.Bucket(cacheB).Get([]byte(h)) != nil {
					hits = append(hits, h)
				}
			}
			return nil
		})
		respond(w, map[string]any{"hits": hits}, e)
	case path == "/v1/export" && method == "GET":
		out := export{4, []entry{}}
		e := s.db.View(func(tx *bolt.Tx) error {
			return tx.Bucket(cacheB).ForEach(func(k, v []byte) error {
				var c cached
				if e := json.Unmarshal(v, &c); e != nil {
					return e
				}
				out.Entries = append(out.Entries, entry{string(k), c.Summary})
				return nil
			})
		})
		respond(w, out, e)
	case path == "/v1/import" && method == "POST":
		var in export
		if !body(w, r, &in, 32<<20) {
			return
		}
		if in.Version != 4 || in.Entries == nil {
			respond(w, nil, invalid)
			return
		}
		n := 0
		e := s.db.Update(func(tx *bolt.Tx) error {
			b := tx.Bucket(cacheB)
			for _, v := range in.Entries {
				if !hashRE.MatchString(v.Hash) {
					return invalid
				}
				clean, e := validateSummary(v.Summary, nil)
				if e != nil {
					return invalid
				}
				if b.Get([]byte(v.Hash)) == nil {
					if e := saveCache(tx, v.Hash, clean); e != nil {
						return e
					}
					n++
				}
			}
			return nil
		})
		respond(w, map[string]int{"added": n}, e)
	case path == "/v1/jobs" && method == "POST":
		var in Submit
		if !body(w, r, &in, 32<<20) {
			return
		}
		j, e := s.submit(in)
		respond(w, j, e)
	case path == "/v1/jobs" && method == "GET":
		list := []record{}
		e := s.db.View(func(tx *bolt.Tx) error {
			return tx.Bucket(jobsB).ForEach(func(k, v []byte) error {
				var j record
				if e := json.Unmarshal(v, &j); e != nil {
					return e
				}
				list = append(list, j)
				return nil
			})
		})
		sort.Slice(list, func(i, j int) bool { return list[i].Created > list[j].Created })
		out := []Job{}
		for _, j := range list {
			out = append(out, j.public())
		}
		respond(w, map[string]any{"jobs": out}, e)
	case strings.HasPrefix(path, "/v1/jobs/"):
		parts := strings.Split(strings.TrimPrefix(path, "/v1/jobs/"), "/")
		if !uuidRE.MatchString(parts[0]) {
			respond(w, nil, missing)
			return
		}
		if len(parts) == 1 && method == "GET" {
			var j record
			e := s.db.View(func(tx *bolt.Tx) error { var e error; j, e = loadJob(tx, parts[0]); return e })
			respond(w, j.public(), e)
			return
		}
		if len(parts) == 2 && method == "POST" {
			var in struct{}
			if !body(w, r, &in, 1024) {
				return
			}
			j, e := s.action(parts[0], parts[1])
			respond(w, j, e)
			return
		}
		fail(w, 405, "Method denied.")
	default:
		fail(w, 404, "Not found.")
	}
}
func (s *Service) updateConfig(in configInput) (Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var c Config
	e := s.db.Update(func(tx *bolt.Tx) error {
		old, e := loadConfig(tx)
		if e != nil {
			return e
		}
		c = Config{Settings: in.Settings, Revision: old.Revision}
		if old.ProviderURL == c.ProviderURL {
			c.Key = old.Key
		}
		if in.Key != nil {
			c.Key = trim(*in.Key)
		}
		if in.ClearKey {
			c.Key = ""
		}
		if !c.valid(s.providers) {
			return invalid
		}
		if c == old {
			return nil
		}
		c.Revision++
		if e := put(tx.Bucket(settingsB), configK, c); e != nil {
			return e
		}
		return eachMutable(tx.Bucket(jobsB), func(k, v []byte) error {
			j, e := loadJob(tx, string(k))
			if e != nil {
				return e
			}
			if j.Pending > 0 && !j.Stopped {
				j.pause(reasons["changed"])
				return saveJob(tx, j)
			}
			return nil
		})
	})
	s.signal()
	return c, e
}
func (s *Service) testProvider(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	var c Config
	e := s.db.View(func(tx *bolt.Tx) error { var e error; c, e = loadConfig(tx); return e })
	if e != nil {
		s.mu.Unlock()
		respond(w, nil, e)
		return
	}
	if !c.ready(s.providers) {
		s.mu.Unlock()
		fail(w, 400, reasons["config"])
		return
	}
	if c.missingPrices() {
		s.mu.Unlock()
		fail(w, 400, reasons["prices"])
		return
	}
	if c.Circuit != "" {
		s.mu.Unlock()
		fail(w, 409, c.Circuit)
		return
	}
	if !s.available(c) {
		s.mu.Unlock()
		fail(w, 429, "Provider busy.")
		return
	}
	if e := s.db.Update(func(tx *bolt.Tx) error { return s.reserve(tx, c) }); e != nil {
		s.mu.Unlock()
		respond(w, nil, e)
		return
	}
	s.count++
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.count--; s.mu.Unlock(); s.signal() }()
	it := Item{Hash: "s4:" + strings.Repeat("0", 64), Name: "Connection test", Sections: []Section{{ID: 0, Kind: "common", Text: "The target takes 1 fire damage."}}, Context: []Control{}}
	result := requestSummary(r.Context(), c, it, false)
	if result.Category == "rate" || result.Category == "credit" {
		s.mu.Lock()
		e := s.db.Update(func(tx *bolt.Tx) error {
			if result.Category == "rate" {
				if until := time.Now().Add(result.Delay); until.After(s.blocked) {
					s.blocked = until
				}
				return s.saveRate(tx)
			}
			current, e := loadConfig(tx)
			if e != nil || current.Revision != c.Revision {
				return e
			}
			return pauseProvider(tx, current, result.reason(), "")
		})
		if e != nil {
			s.storageFailed()
		}
		s.mu.Unlock()
		if e != nil {
			respond(w, nil, e)
			return
		}
	}
	if result.Category != "" {
		fail(w, 502, result.reason())
		return
	}
	send(w, 200, map[string]bool{"ok": true})
}

package main

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	bolt "go.etcd.io/bbolt"
)

var changesB = []byte("cache-changes")

const (
	retainedChanges = 4096
	changePageRows  = 128
	changePageBytes = 4 << 20
)

func (s *Service) initChanges(tx *bolt.Tx) error {
	// Old binaries write only the cache. Rotate the epoch and rebuild the count
	// on every open so a rollback cannot leave apparently valid, stale cursors.
	if e := tx.DeleteBucket(changesB); e != nil && e != bolt.ErrBucketNotFound {
		return e
	}
	log, e := tx.CreateBucket(changesB)
	if e != nil {
		return e
	}
	var epoch [16]byte
	if _, e = rand.Read(epoch[:]); e != nil {
		return e
	}
	cache := tx.Bucket(cacheB)
	s.cacheEpoch, s.cacheStart = hex.EncodeToString(epoch[:]), cache.Sequence()
	// The change bucket's sequence is the count of current cache keys; its
	// entries are indexed separately by the unchanged cache revision sequence.
	return log.SetSequence(uint64(cache.Stats().KeyN))
}

func revisionKey(revision uint64) []byte {
	return binary.BigEndian.AppendUint64(nil, revision)
}

// Save the cache, its total, and the change in the caller's transaction with
// the job receipt (or import), without changing the legacy cache representation.
func saveCache(tx *bolt.Tx, hash string, summary json.RawMessage) error {
	cache, log := tx.Bucket(cacheB), tx.Bucket(changesB)
	key := []byte(hash)
	if cache.Get(key) == nil {
		if _, e := log.NextSequence(); e != nil {
			return e
		}
	}
	seq, e := cache.NextSequence()
	if e != nil {
		return e
	}
	if seq == 0 {
		return errors.New("Cache revision overflow.")
	}
	if e = put(cache, key, cached{summary, seq}); e != nil {
		return e
	}
	if e = log.Put(revisionKey(seq), key); e != nil {
		return e
	}
	if seq > retainedChanges {
		// Job submissions also advance the cache sequence, leaving gaps.
		// Remove every expired journal row rather than assuming one per sequence.
		cutoff := seq - retainedChanges
		for k, _ := log.Cursor().First(); k != nil && binary.BigEndian.Uint64(k) <= cutoff; k, _ = log.Cursor().First() {
			if e = log.Delete(k); e != nil {
				return e
			}
		}
	}
	return nil
}

type changePage struct {
	Cursor  string  `json:"cursor"`
	More    bool    `json:"more"`
	Reset   bool    `json:"reset"`
	Entries []entry `json:"entries"`
	Total   uint64  `json:"total"`
}

func (s *Service) changes(w http.ResponseWriter, r *http.Request) {
	if len(r.URL.RawQuery) > 1024 {
		respond(w, nil, invalid)
		return
	}
	q, e := url.ParseQuery(r.URL.RawQuery)
	if e != nil || len(q["cursor"]) > 1 {
		respond(w, nil, invalid)
		return
	}
	out := changePage{Entries: []entry{}}
	e = s.db.View(func(tx *bolt.Tx) error {
		cache, log := tx.Bucket(cacheB), tx.Bucket(changesB)
		head := cache.Sequence()
		out.Total = log.Sequence()
		floor := s.cacheStart
		if head > retainedChanges {
			floor = max(floor, head-retainedChanges)
		}
		// Epoch.revision[.lastHash]; only snapshot continuations have lastHash.
		epoch, pos, split := strings.Cut(q.Get("cursor"), ".")
		rev, lastHash, snapshot := strings.Cut(pos, ".")
		seq, e := strconv.ParseUint(rev, 10, 64)
		if !split || epoch != s.cacheEpoch || e != nil || seq < floor || seq > head || snapshot && !hashRE.MatchString(lastHash) {
			out.Reset, snapshot, lastHash, seq = true, true, "", head
		}
		used := 0
		readEntry := func(key, raw []byte, revision uint64) (bool, error) {
			size := len(key) + len(raw) + 32 // conservative JSON entry framing
			if used > 0 && used+size > changePageBytes {
				return false, nil
			}
			used += size
			var c cached
			if e := json.Unmarshal(raw, &c); e != nil {
				return false, e
			}
			// A later revision will emit the upsert instead of old content.
			if revision == 0 || c.Seq == revision {
				out.Entries = append(out.Entries, entry{string(key), c.Summary})
			}
			return true, nil
		}
		if snapshot {
			// A live keyset scan is bounded per page. Replay revisions since
			// its start to catch writes behind the scan before reporting done.
			cursor := cache.Cursor()
			k, v := cursor.Seek([]byte(lastHash))
			if k != nil && bytes.Equal(k, []byte(lastHash)) {
				k, v = cursor.Next()
			}
			for ; k != nil && len(out.Entries) < changePageRows; k, v = cursor.Next() {
				read, e := readEntry(k, v, 0)
				if e != nil {
					return e
				}
				if !read {
					break
				}
				lastHash = string(k)
			}
			out.Cursor = s.cacheEpoch + "." + strconv.FormatUint(seq, 10)
			if k != nil {
				out.Cursor += "." + lastHash
			}
			out.More = k != nil || seq < head
			return nil
		}
		if seq < head {
			cursor := log.Cursor()
			k, hash := cursor.Seek(revisionKey(seq + 1))
			for scanned := 0; k != nil && scanned < changePageRows; scanned++ {
				revision := binary.BigEndian.Uint64(k)
				read, e := readEntry(hash, cache.Get(hash), revision)
				if e != nil {
					return e
				}
				if !read {
					break
				}
				seq = revision
				k, hash = cursor.Next()
			}
			if k == nil {
				seq = head // Job submissions can leave trailing gaps after the last change.
			}
		}
		out.Cursor = s.cacheEpoch + "." + strconv.FormatUint(seq, 10)
		out.More = seq < head
		return nil
	})
	respond(w, out, e)
}

type statusResponse struct {
	Total          uint64 `json:"total"`
	Admin          bool   `json:"admin"`
	Ready          bool   `json:"ready"`
	ProviderReason string `json:"providerReason"`
}

func (s *Service) status(w http.ResponseWriter, admin bool) {
	out := statusResponse{Admin: admin}
	e := s.db.View(func(tx *bolt.Tx) error {
		out.Total = tx.Bucket(changesB).Sequence()
		c, e := loadConfig(tx)
		if e != nil {
			return e
		}
		var rate rateState
		if e := get(tx.Bucket(settingsB), rateK, &rate); e != nil && e != missing {
			return e
		}
		switch {
		case !c.ready(s.providers):
			out.ProviderReason = "config"
		case c.missingPrices():
			out.ProviderReason = "prices"
		case time.Now().Before(rate.Blocked):
			out.ProviderReason = "rate"
		case c.Circuit != "":
			out.ProviderReason = "circuit"
		default:
			out.Ready = true
		}
		return nil
	})
	respond(w, out, e)
}

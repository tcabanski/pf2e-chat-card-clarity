package main

import (
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
)

type probeTransport func(*http.Request) (*http.Response, error)

func (f probeTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestProbeHealth(t *testing.T) {
	for _, status := range []int{http.StatusOK, http.StatusFound, http.StatusServiceUnavailable, 0} {
		calls := 0
		err := probeHealth(probeTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			if r.Method != http.MethodGet || r.URL.String() != "http://127.0.0.1:8080/health" || r.Header.Get("Authorization") != "" {
				t.Fatalf("unexpected probe: %s %s", r.Method, r.URL)
			}
			if deadline, ok := r.Context().Deadline(); !ok || time.Until(deadline) > 2*time.Second {
				t.Fatal("probe lacks a two-second deadline")
			}
			if status == 0 {
				return nil, errors.New("connection refused")
			}
			return &http.Response{StatusCode: status, Header: http.Header{"Location": {"http://example.invalid/"}}}, nil
		}))
		if calls != 1 || (err != nil) != (status != http.StatusOK) || (status == 0 && !strings.Contains(err.Error(), "connection refused")) {
			t.Fatalf("status %d: calls=%d err=%v", status, calls, err)
		}
	}
}

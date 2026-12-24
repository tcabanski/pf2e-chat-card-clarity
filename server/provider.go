package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
)

//go:embed prompt.txt
var defaultPrompt string

//go:embed guardrails.txt
var guardrails string

type Settings struct {
	ProviderURL     string  `json:"providerUrl"`
	Model           string  `json:"model"`
	SummaryPrompt   string  `json:"summaryPrompt"`
	ReasoningEffort string  `json:"reasoningEffort"`
	RequestTimeout  float64 `json:"requestTimeout"`
	Concurrency     int     `json:"concurrency"`
	RetryOnce       bool    `json:"retryOnce"`
	RPM             int     `json:"rpm"`
	MaxTokens       int64   `json:"maxTokens"`
	MaxCost         float64 `json:"maxCost"`
	InputPrice      float64 `json:"inputPrice"`
	OutputPrice     float64 `json:"outputPrice"`
	MaxMinutes      float64 `json:"maxMinutes"`
}
type Config struct {
	Settings
	Key      string
	Revision uint64
	Circuit  string
}

func defaults() Config {
	return Config{Settings: Settings{RequestTimeout: 60, Concurrency: 2, RetryOnce: true}, Revision: 1}
}
func origin(raw string, provider bool) (string, error) {
	u, e := url.Parse(raw)
	if e != nil || u.Host == "" || u.User != nil || u.Opaque != "" || u.Fragment != "" || strings.Contains(raw, "#") || strings.ContainsAny(u.Host, "\\%") || u.Hostname() == "" {
		return "", invalid
	}
	if u.Scheme != "https" {
		ip := net.ParseIP(u.Hostname())
		if u.Scheme != "http" || (!provider && u.Hostname() != "localhost" && (ip == nil || !ip.IsLoopback())) {
			return "", invalid
		}
	}
	return u.Scheme + "://" + u.Host, nil
}
func origins(raw string, provider bool) (map[string]bool, error) {
	m := map[string]bool{}
	for _, s := range strings.Split(raw, ",") {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		o, e := origin(s, provider)
		if e != nil || o != s {
			return nil, invalid
		}
		m[o] = true
	}
	return m, nil
}
func (c Config) valid(allowed map[string]bool) bool {
	if c.ProviderURL != "" {
		o, e := origin(c.ProviderURL, true)
		if e != nil || !allowed[o] {
			return false
		}
	}
	if strings.IndexFunc(c.Key, func(r rune) bool { return r < 32 || r > 126 }) >= 0 || len(c.Key) > 8192 || len(c.Model) > 512 || strings.IndexFunc(c.Model, unicode.IsControl) >= 0 || len(c.SummaryPrompt) > 65536 {
		return false
	}
	switch c.ReasoningEffort {
	case "", "low", "medium", "high", "xhigh", "max":
	default:
		return false
	}
	if c.RequestTimeout < 5 || c.RequestTimeout > 180 || c.Concurrency < 1 || c.Concurrency > 32 || c.RPM < 0 || c.MaxTokens < 0 {
		return false
	}
	for _, n := range []float64{c.MaxCost, c.InputPrice, c.OutputPrice, c.MaxMinutes} {
		if n < 0 || math.IsNaN(n) || math.IsInf(n, 0) || n > 1e12 {
			return false
		}
	}
	return true
}
func (c Config) missingPrices() bool {
	return c.MaxCost > 0 && (c.InputPrice <= 0 || c.OutputPrice <= 0)
}
func (c Config) ready(allowed map[string]bool) bool {
	return c.valid(allowed) && c.ProviderURL != "" && trim(c.Model) != ""
}

var providerClient = &http.Client{Transport: &http.Transport{Proxy: nil, DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext, TLSHandshakeTimeout: 10 * time.Second, MaxIdleConns: 32, IdleConnTimeout: 30 * time.Second, MaxResponseHeaderBytes: 64 << 10}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

type Result struct {
	Summary       json.RawMessage
	Category      string
	Status        int
	Delay         time.Duration
	Input, Output int64
	Known         bool
}

var reasons = map[string]string{"timeout": "Provider timed out.", "auth": "Provider denied access. Check API key and model permissions.", "http": "Provider rejected request. Check provider settings.", "effort": "Provider rejected reasoning effort. Try Provider default.", "rate": "Provider rate limit reached.", "server": "Provider service failed.", "network": "Provider network request failed.", "json": "Provider returned malformed JSON.", "incomplete": "Provider reply incomplete or truncated.", "oversized": "Provider reply exceeds size limit.", "structure": "Invalid model output structure.", "placeholders": "Invalid model placeholders.", "config": "Check provider settings.", "changed": "Provider settings changed.", "budget": "Job budget reached or usage unavailable.", "prices": "Cost budget requires both input and output prices.", "credit": "Provider has insufficient credit. Check billing.", "invalid-limit": "Five consecutive invalid provider responses. Explicit resume or retry required.", "uncertain": "Previous request outcome unknown. Explicit retry required.", "cancelled": "Job cancelled."}

func (r Result) reason() string {
	if r.Category == "" {
		return ""
	}
	s := reasons[r.Category]
	if r.Status != 0 {
		return fmt.Sprintf("HTTP %d: %s", r.Status, s)
	}
	return s
}
func (r Result) malformed() bool {
	switch r.Category {
	case "http", "effort", "json", "incomplete", "structure", "placeholders", "oversized":
		return true
	}
	return false
}
func (r Result) retryable() bool {
	return r.Category == "rate" || r.malformed() && r.Category != "http" && r.Category != "effort"
}
func (r Result) ambiguous() bool {
	return r.Category == "timeout" || r.Category == "server" || r.Category == "network"
}
func (r Result) circuit() bool {
	return r.Category == "auth" || r.Category == "credit" || r.Category == "rate" || r.ambiguous()
}

func insufficientCredit(resp *http.Response) bool {
	if resp.StatusCode == 402 {
		return true
	}
	if resp.StatusCode < 400 || resp.StatusCode >= 500 {
		return false
	}
	var body struct {
		Error struct {
			Code, Type any
			Message    string
		}
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 16<<10)).Decode(&body) != nil {
		return false
	}
	for _, value := range []any{body.Error.Code, body.Error.Type} {
		code, _ := value.(string)
		switch strings.ToLower(code) {
		case "insufficient_credit", "insufficient_credits", "insufficient_quota", "insufficient_balance", "billing_hard_limit_reached":
			return true
		}
	}
	message := strings.ToLower(body.Error.Message)
	return strings.Contains(message, "insufficient credit") || strings.Contains(message, "insufficient balance")
}
func retryDelay(h string) time.Duration {
	var d time.Duration
	if n, e := strconv.ParseInt(h, 10, 64); e == nil && n >= 0 {
		if n > 60 {
			n = 60
		}
		d = time.Duration(n) * time.Second
	} else if t, e := http.ParseTime(h); e == nil {
		d = time.Until(t)
	}
	return min(60*time.Second, max(time.Second, d))
}
func requestSummary(ctx context.Context, c Config, it Item, correct bool) (r Result) {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(c.RequestTimeout*float64(time.Second)))
	defer cancel()
	prompt := trim(c.SummaryPrompt)
	if prompt == "" {
		prompt = defaultPrompt
	}
	prompt += "\n\n" + guardrails
	if correct {
		type expected struct {
			ID     int      `json:"id"`
			Tokens []string `json:"tokens"`
		}
		a := []expected{}
		for _, s := range it.Sections {
			tokens := brackets.FindAllString(s.Text, -1)
			if tokens == nil {
				tokens = []string{}
			}
			a = append(a, expected{s.ID, tokens})
		}
		b, _ := json.Marshal(a)
		prompt += "\n\nCorrect placeholder mistakes. Return every expected token exactly once in its source section (none where empty): " + string(b)
	}
	data, _ := json.Marshal(struct {
		Sections []Section `json:"sections"`
		Context  []Control `json:"context"`
	}{it.Sections, it.Context})
	body := map[string]any{"model": trim(c.Model), "messages": []map[string]string{{"role": "system", "content": prompt}, {"role": "user", "content": string(data)}}, "max_tokens": 8192, "stream": false}
	if c.ReasoningEffort != "" {
		body["reasoning_effort"] = c.ReasoningEffort
	}
	b, _ := json.Marshal(body)
	req, e := http.NewRequestWithContext(ctx, "POST", c.ProviderURL, bytes.NewReader(b))
	if e != nil {
		r.Category = "config"
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if c.Key != "" {
		req.Header.Set("Authorization", "Bearer "+c.Key)
	}
	resp, e := providerClient.Do(req)
	if e != nil {
		r.Category = "network"
		if ctx.Err() != nil {
			r.Category = "timeout"
		}
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		r.Status = resp.StatusCode
		r.Delay = retryDelay(resp.Header.Get("Retry-After"))
		switch {
		case insufficientCredit(resp):
			r.Category = "credit"
		case r.Status == 401 || r.Status == 403:
			r.Category = "auth"
		case r.Status == 408:
			r.Category = "timeout"
		case r.Status == 429:
			r.Category = "rate"
		case r.Status >= 500:
			r.Category = "server"
		case (r.Status == 400 || r.Status == 422) && c.ReasoningEffort != "":
			r.Category = "effort"
		default:
			r.Category = "http"
		}
		return
	}
	b, e = io.ReadAll(io.LimitReader(resp.Body, 128*1024+1))
	if e != nil {
		r.Category = "network"
		if ctx.Err() != nil {
			r.Category = "timeout"
		}
		return
	}
	if len(b) > 128*1024 {
		r.Category = "oversized"
		return
	}
	var payload struct {
		Choices []struct {
			Finish  *string `json:"finish_reason"`
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage *struct {
			Input  *int64 `json:"prompt_tokens"`
			Output *int64 `json:"completion_tokens"`
		} `json:"usage"`
	}
	if !validJSONText(b) || json.Unmarshal(b, &payload) != nil {
		r.Category = "json"
		return
	}
	if u := payload.Usage; u != nil && u.Input != nil && u.Output != nil && *u.Input >= 0 && *u.Output >= 0 && *u.Input <= 1e9 && *u.Output <= 1e9 {
		r.Input = *u.Input
		r.Output = *u.Output
		r.Known = true
	}
	if len(payload.Choices) == 0 {
		r.Category = "structure"
		return
	}
	ch := payload.Choices[0]
	if ch.Finish != nil && *ch.Finish != "stop" || trim(ch.Message.Content) == "" {
		r.Category = "incomplete"
		return
	}
	if !json.Valid([]byte(ch.Message.Content)) {
		r.Category = "json"
		return
	}
	r.Summary, e = validateSummary([]byte(ch.Message.Content), &it)
	if e != nil {
		r.Category = "structure"
		if e == badSlots {
			r.Category = "placeholders"
		}
	}
	return
}

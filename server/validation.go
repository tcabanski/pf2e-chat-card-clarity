package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

var invalid = errors.New("Invalid request or summary.")
var badSlots = errors.New("Invalid model placeholders.")
var hashRE = regexp.MustCompile(`^s4:[0-9a-f]{64}$`)
var uuidRE = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var braces = regexp.MustCompile(`\{\{\d+\}\}`)
var brackets = regexp.MustCompile(`\[[^\[\]]*\]`)
var semantic = regexp.MustCompile(`(?i)\b[A-Z][A-Z_]*_\d+_[A-Z0-9_]+\b`)
var tag = regexp.MustCompile(`@[\w-]+\[|\[\[`)
var markup = regexp.MustCompile("^[#]{1,6} |^[-*+] |^\\d+[.)] |`|\\*\\*|__|\\]\\(")
var opaque = regexp.MustCompile(`\b[a-zA-Z0-9]{16}\b`)
var privateControl = regexp.MustCompile(`(?i)^(Actor|Item|JournalEntry|Scene|RollTable|Compendium|Macro|Playlist|User|Token|ChatMessage)$`)
var slugRE = regexp.MustCompile(`[^A-Z0-9]+`)
var abstract = regexp.MustCompile(`(?i)^You (?:distort|dilate|bend|warp|manipulate|alter|channel|weave) (?:the (?:flow|fabric|forces?) of )?(?:time|space|reality|magic|energy)(?: itself)?(?: around the target)?([,.!].*)$`)
var slowing = regexp.MustCompile(`(?i)^, slowing (?:its|the target's) actions[.!]$`)
var target = regexp.MustCompile(`(?i)^(?:The target is|Target is)\s+`)
var condition = regexp.MustCompile(`(?i)^(?:\{\{\d+\}\}|blinded|clumsy|confused|dazzled|deafened|drained|enfeebled|fascinated|fatigued|frightened|immobilized|paralyzed|petrified|sickened|slowed|stunned|stupefied|unconscious)(?: \d+)? for \d+ (?:rounds?|minutes?|hours?|days?)$`)

// Reject invalid UTF-8 and unpaired JSON surrogate escapes before Go's decoder replaces them.
func validJSONText(b []byte) bool {
	if !utf8.Valid(b) {
		return false
	}
	for i := 0; i < len(b); i++ {
		if b[i] != '\\' {
			continue
		}
		i++
		if i >= len(b) {
			return false
		}
		if b[i] != 'u' {
			continue
		}
		if i+4 >= len(b) {
			return false
		}
		n, e := strconv.ParseUint(string(b[i+1:i+5]), 16, 16)
		if e != nil {
			return false
		}
		i += 4
		if n >= 0xd800 && n <= 0xdbff {
			if i+6 >= len(b) || b[i+1] != '\\' || b[i+2] != 'u' {
				return false
			}
			m, e := strconv.ParseUint(string(b[i+3:i+7]), 16, 16)
			if e != nil || m < 0xdc00 || m > 0xdfff {
				return false
			}
			i += 6
		} else if n >= 0xdc00 && n <= 0xdfff {
			return false
		}
	}
	return true
}
func decode(b []byte, v any) error {
	if !validJSONText(b) {
		return invalid
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		return invalid
	}
	return nil
}
func trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool { return r == '\ufeff' || r != '\u0085' && unicode.IsSpace(r) })
}
func length(s string) int { return len(utf16.Encode([]rune(s))) }
func plain(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsAny(s, "<>\x00") && !tag.MatchString(s)
}
func slug(s string) string {
	s = strings.Trim(slugRE.ReplaceAllString(strings.ToUpper(opaque.ReplaceAllString(s, "")), "_"), "_")
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}

type Section struct {
	ID    int    `json:"id"`
	Kind  string `json:"kind"`
	Title string `json:"title"`
	Text  string `json:"text"`
	Group *int   `json:"group,omitempty"`
}

func (s *Section) UnmarshalJSON(b []byte) error {
	type section Section
	var raw map[string]json.RawMessage
	if json.Unmarshal(b, &raw) != nil {
		return invalid
	}
	for _, k := range []string{"id", "kind", "title", "text"} {
		if len(raw[k]) == 0 || string(raw[k]) == "null" {
			return invalid
		}
	}
	if string(raw["group"]) == "null" {
		return invalid
	}
	return decode(b, (*section)(s))
}

type Control struct {
	ID    string `json:"id"`
	Type  string `json:"type"`
	Value string `json:"value,omitempty"`
	Label string `json:"label,omitempty"`
}
type Item struct {
	Hash     string    `json:"hash"`
	Name     string    `json:"name"`
	Sections []Section `json:"sections"`
	Context  []Control `json:"context"`
}

func (it Item) mapping() (map[string]string, []Section, error) {
	if !hashRE.MatchString(it.Hash) || !plain(it.Name) || length(it.Name) > 512 || len(it.Sections) == 0 || len(it.Sections) > 256 || it.Context == nil {
		return nil, nil, invalid
	}
	m := map[string]string{}
	for i, c := range it.Context {
		if c.Type == "" || !plain(c.Type) || !plain(c.Value) || !plain(c.Label) || privateControl.MatchString(c.Type) && c.Value != "" || c.Type == "UUID" && (opaque.FindString(c.Value) == c.Value && c.Value != "") {
			return nil, nil, invalid
		}
		typ := slug(c.Type)
		if typ == "" {
			typ = "CONTROL"
		}
		if strings.EqualFold(c.Type, "UUID") || strings.EqualFold(c.Type, "a") {
			typ = "LINK"
		}
		label := slug(c.Label)
		if label == "" {
			switch c.Type {
			case "UUID", "Check", "Damage", "Template", "Roll", "Action glyph":
				label = slug(c.Value)
			}
		}
		expected := func(t string) string {
			l := label
			if l == "" {
				l = t
			}
			return "[" + t + "_" + strconv.Itoa(i) + "_" + l + "]"
		}
		if c.ID != expected(typ) && c.ID != expected("CONDITION") {
			return nil, nil, invalid
		}
		m[c.ID] = "{{" + strconv.Itoa(i) + "}}"
	}
	sections := append([]Section(nil), it.Sections...)
	next := 0
	for i, s := range sections {
		if s.ID != i || s.Text == "" || !plain(s.Text) || !plain(s.Title) || strings.ContainsAny(s.Title, "{}") {
			return nil, nil, invalid
		}
		switch s.Kind {
		case "common", "choice", "phase", "outcome", "step":
		default:
			return nil, nil, invalid
		}
		if s.Group != nil && (*s.Group < 0 || *s.Group > i || s.Kind == "choice") {
			return nil, nil, invalid
		}
		text := brackets.ReplaceAllStringFunc(s.Text, func(t string) string {
			if m[t] == "{{"+strconv.Itoa(next)+"}}" {
				next++
				return m[t]
			}
			return t
		})
		remainder := braces.ReplaceAllString(text, "")
		if strings.ContainsAny(s.Text, "{}") || strings.ContainsAny(remainder, "[]{}") || semantic.MatchString(remainder) {
			return nil, nil, invalid
		}
		sections[i].Text = text
	}
	if next != len(m) {
		return nil, nil, invalid
	}
	return m, sections, nil
}
func descriptive(s Section, all []Section) bool {
	if s.ID != 0 || s.Kind != "common" || s.Group != nil || s.Title != "" {
		return false
	}
	a := abstract.FindStringSubmatch(s.Text)
	if a == nil {
		return false
	}
	if a[1] == "." || a[1] == "!" {
		return true
	}
	if !slowing.MatchString(a[1]) || len(all) < 5 {
		return false
	}
	for _, o := range all[1:5] {
		if o.Kind != "outcome" {
			return false
		}
		b := o.Text
		if strings.HasPrefix(b, o.Title) {
			b = trim(strings.TrimPrefix(b, o.Title))
			b = trim(strings.TrimPrefix(b, ":"))
		}
		p := target.MatchString(b)
		b = strings.TrimSuffix(target.ReplaceAllString(b, ""), ".")
		if !strings.EqualFold(b, "unaffected") && !strings.EqualFold(b, "no effect") && !(p && condition.MatchString(b)) {
			return false
		}
	}
	return true
}

type SummarySection struct {
	ID      int      `json:"id"`
	Bullets []string `json:"bullets"`
}

func validateSummary(raw []byte, it *Item) (json.RawMessage, error) {
	// Raw maps enforce exact keys (including the distinction between missing and zero).
	var obj map[string]json.RawMessage
	if decode(raw, &obj) != nil || len(obj) != 1 {
		return nil, invalid
	}
	if v, ok := obj["original"]; ok {
		if string(v) == "true" {
			return json.RawMessage(`{"original":true}`), nil
		}
		return nil, invalid
	}
	var entries []map[string]json.RawMessage
	if decode(obj["sections"], &entries) != nil || len(entries) == 0 || len(entries) > 256 {
		return nil, invalid
	}
	var m map[string]string
	var source []Section
	if it != nil {
		var err error
		m, source, err = it.mapping()
		if err != nil || len(source) != len(entries) {
			return nil, invalid
		}
	}
	out := make([]SummarySection, len(entries))
	seen := map[string]bool{}
	total := 0
	for i, e := range entries {
		var id *int
		var bullets []string
		if len(e) != 2 || decode(e["id"], &id) != nil || id == nil || *id != i || decode(e["bullets"], &bullets) != nil || bullets == nil {
			return nil, invalid
		}
		total += len(bullets)
		if total > 256 {
			return nil, invalid
		}
		if it != nil && len(bullets) == 0 && !descriptive(source[i], source) {
			return nil, invalid
		}
		parent := false
		local := map[string]bool{}
		for j, b := range bullets {
			if it != nil {
				if strings.ContainsAny(b, "{}") || tag.MatchString(b) || strings.Contains(b, "](") {
					return nil, badSlots
				}
				b = brackets.ReplaceAllStringFunc(b, func(t string) string {
					if v, ok := m[t]; ok {
						return v
					}
					return t
				})
			}
			nested := strings.HasPrefix(b, "> ")
			body := b
			if nested {
				body = b[2:]
			}
			if b == "" || b != trim(b) || length(b) > 2048 || nested && !parent || body == "" || body != trim(body) || !plain(body) || strings.IndexFunc(body, func(r rune) bool { return r < 32 }) >= 0 || markup.MatchString(body) {
				return nil, invalid
			}
			parent = parent || !nested
			other := braces.ReplaceAllString(body, "")
			if strings.ContainsAny(other, "{}[]") || semantic.MatchString(other) {
				return nil, badSlots
			}
			for _, slot := range braces.FindAllString(body, -1) {
				if seen[slot] {
					return nil, badSlots
				}
				seen[slot] = true
				local[slot] = true
			}
			bullets[j] = b
		}
		if it != nil {
			expected := braces.FindAllString(source[i].Text, -1)
			if len(expected) != len(local) {
				return nil, badSlots
			}
			for _, s := range expected {
				if !local[s] {
					return nil, badSlots
				}
			}
		}
		out[i] = SummarySection{i, bullets}
	}
	if total == 0 {
		return nil, invalid
	}
	for i := 0; i < len(seen); i++ {
		if !seen["{{"+strconv.Itoa(i)+"}}"] {
			return nil, badSlots
		}
	}
	return json.Marshal(struct {
		Sections []SummarySection `json:"sections"`
	}{out})
}

package main

import (
	"encoding/json"
	"encoding/json/jsontext"
	"math/big"
	"regexp"
	"strconv"
	"strings"
)

type filterInput struct {
	Pattern json.RawMessage `json:"pattern"`
	Where   json.RawMessage `json:"where"`
}

type entryFilter struct {
	pattern json.RawMessage
	where   *entryClause
}

type entryClause struct {
	Op       string          `json:"op"`
	Path     []string        `json:"path,omitempty"`
	Value    json.RawMessage `json:"value,omitempty"`
	Children []*entryClause  `json:"children,omitempty"`
	operand  string
}

func (input filterInput) parse() (entryFilter, error) {
	pattern, err := canonicalPattern(input.Pattern)
	if err != nil {
		return entryFilter{}, err
	}
	if input.Where == nil {
		return entryFilter{pattern: pattern}, nil
	}
	if len(input.Where) > 16384 || !jsontext.Value(input.Where).IsValid(jsontext.AllowInvalidUTF8(true)) {
		return entryFilter{}, invalidRequest("where must be valid JSON without duplicate keys and at most 16 KiB")
	}
	budget := 32
	where, err := parseEntryClause(input.Where, 1, &budget)
	return entryFilter{pattern, where}, err
}

var numericOperators = map[string]string{"lt": "<", "lte": "<=", "gt": ">", "gte": ">="}

// Keep both PostgreSQL numeric casts and SQLite rational comparisons bounded.
const orderedNumber = `^(0|-?[1-9][0-9]{0,255}e-?[0-9]{1,4})$`

var orderedNumberRE = regexp.MustCompile(orderedNumber)

func parseEntryClause(raw json.RawMessage, depth int, budget *int) (*entryClause, error) {
	(*budget)--
	if depth > 8 || *budget < 0 {
		return nil, invalidRequest("where supports up to 32 clauses in 8 levels")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || len(fields) == 0 {
		return nil, invalidRequest("each where clause must be an object")
	}
	if len(fields) == 1 {
		for _, op := range []string{"all", "any", "not"} {
			value, ok := fields[op]
			if !ok {
				continue
			}
			children := []json.RawMessage{value}
			if op != "not" && (json.Unmarshal(value, &children) != nil || len(children) == 0) {
				return nil, invalidRequest(op + " must contain a nonempty array of clauses")
			}
			clause := &entryClause{Op: op}
			for _, child := range children {
				parsed, err := parseEntryClause(child, depth+1, budget)
				if err != nil {
					return nil, err
				}
				clause.Children = append(clause.Children, parsed)
			}
			return clause, nil
		}
	}
	var keys []*string
	var op string
	if !jsontext.Value(fields["path"]).IsValid() || json.Unmarshal(fields["path"], &keys) != nil ||
		len(keys) == 0 || len(keys) > 16 || json.Unmarshal(fields["op"], &op) != nil {
		return nil, invalidRequest("where comparisons need an op and a path of 1 to 16 object keys")
	}
	// A null array element unmarshals as an empty string into []string.
	path := make([]string, len(keys))
	for i, key := range keys {
		if key == nil {
			return nil, invalidRequest("where path keys must be strings")
		}
		path[i] = strconv.Quote(*key)
	}
	clause := &entryClause{Op: op, Path: path}
	value := fields["value"]
	if op == "exists" && len(fields) == 2 {
		return clause, nil
	}
	if len(fields) != 3 || value == nil {
		return nil, invalidRequest("where comparisons require path, op and value; exists takes only path and op")
	}
	// Use the same representation as Post for equality and exact retry inputs.
	canonical, err := canonicalObject(append(append([]byte(`{"value":`), value...), '}'), "where value")
	if err != nil {
		return nil, err
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(canonical, &object); err != nil {
		return nil, err
	}
	sorted, err := sortedJSON(object[`"value"`])
	if err != nil {
		return nil, err
	}
	clause.Value = json.RawMessage(sorted)
	clause.operand = sorted
	var scalar string
	switch op {
	case "eq":
	case "lt", "lte", "gt", "gte":
		if json.Unmarshal(clause.Value, &scalar) != nil || !orderedNumberRE.MatchString(scalar) {
			return nil, invalidRequest("ordered comparisons require a number with at most 256 significant digits and a normalized exponent from -9999 to 9999")
		}
		clause.operand = scalar
	case "contains", "startsWith", "endsWith":
		var needle string
		if value[0] != '"' || !jsontext.Value(value).IsValid() || json.Unmarshal(value, &needle) != nil {
			return nil, invalidRequest(op + " requires a Unicode string")
		}
		// shortcut: bound compiled PostgreSQL regex size, revisit if longer literal searches are needed.
		if len(needle) > 1024 {
			return nil, invalidRequest(op + " accepts up to 1024 bytes of text")
		}
		clause.operand = textComparison(op, needle, value)
	default:
		return nil, invalidRequest("unknown where operator: " + op)
	}
	return clause, nil
}

// Match whole encoded characters so a substring cannot start inside a Go escape.
// Strings with an isolated surrogate are stored as escaped UTF-16 units.
func textComparison(op, needle string, raw json.RawMessage) string {
	quoted := strconv.Quote(needle)
	utf16, _ := quoteUTF16(raw)
	pattern := func(token, literal string) string {
		if op != "startsWith" {
			literal = token + literal
		}
		if op != "endsWith" {
			literal += token
		}
		return literal
	}
	return `^"(?:` +
		pattern(`(?:[^"\\]|\\(?:[abfnrtv"\\]|x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8}))*`, regexp.QuoteMeta(quoted[1:len(quoted)-1])) + "|" +
		pattern(`(?:\\u[0-9a-f]{4})*`, regexp.QuoteMeta(utf16[1:len(utf16)-1])) + `)"$`
}

func (f entryFilter) condition(args []any, local bool) (string, []any) {
	if f.where == nil {
		return "", args
	}
	bind := func(value any) string {
		args = append(args, value)
		if local {
			return "?"
		}
		return "$" + strconv.Itoa(len(args))
	}
	condition := f.where.sql(bind, local)
	return " AND " + condition, args
}

func (c *entryClause) sql(bind func(any) string, local bool) string {
	switch c.Op {
	case "all", "any":
		join := " AND "
		if c.Op == "any" {
			join = " OR "
		}
		parts := make([]string, len(c.Children))
		for i, child := range c.Children {
			parts[i] = child.sql(bind, local)
		}
		return "(" + strings.Join(parts, join) + ")"
	case "not":
		return "NOT (" + c.Children[0].sql(bind, local) + ")"
	}
	if local {
		path, _ := json.Marshal(c.Path)
		return "board_compare(e.match_data," + bind(string(path)) + "," + bind(c.Op) + "," + bind(c.operand) + ")"
	}
	field := "(entries.match_data #> " + bind(c.Path) + "::text[])"
	switch c.Op {
	case "exists":
		return field + " IS NOT NULL"
	case "eq":
		return "COALESCE(" + field + " = " + bind(c.operand) + "::text::jsonb, false)"
	}
	scalar := "(" + field + " #>> '{}') COLLATE \"C\""
	if op := numericOperators[c.Op]; op != "" {
		return "(CASE WHEN " + scalar + " ~ '" + orderedNumber + "' THEN (" + scalar + ")::numeric " + op + " " + bind(c.operand) + "::text::numeric ELSE false END)"
	}
	return "COALESCE(" + scalar + " ~ " + bind(c.operand) + "::text, false)"
}

func compareLocal(data, path, op, operand string) (bool, error) {
	var keys []string
	if err := json.Unmarshal([]byte(path), &keys); err != nil {
		return false, err
	}
	raw := json.RawMessage(data)
	for _, key := range keys {
		if len(raw) == 0 || raw[0] != '{' {
			return false, nil
		}
		var object map[string]json.RawMessage
		if err := json.Unmarshal(raw, &object); err != nil {
			return false, err
		}
		raw = object[key]
	}
	switch op {
	case "exists":
		return raw != nil, nil
	case "eq":
		return string(raw) == operand, nil
	}
	var scalar string
	if json.Unmarshal(raw, &scalar) != nil {
		return false, nil
	}
	if numericOperators[op] != "" {
		if !orderedNumberRE.MatchString(scalar) {
			return false, nil
		}
		left, _ := new(big.Rat).SetString(scalar)
		right, _ := new(big.Rat).SetString(operand)
		cmp := left.Cmp(right)
		switch op {
		case "lt":
			return cmp < 0, nil
		case "lte":
			return cmp <= 0, nil
		case "gt":
			return cmp > 0, nil
		default:
			return cmp >= 0, nil
		}
	}
	return regexp.MatchString(operand, scalar)
}

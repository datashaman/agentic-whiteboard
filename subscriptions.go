package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/json"
	"net/http"
)

//go:embed subscriptions.sql
var subscriptionsSQL string

const maxSubscriptions = 32

var subscriptionNotFound = &apiError{http.StatusNotFound, "not_found", "outbound subscription not found on this board"}

type outboundSubscription struct {
	ID      string          `json:"id"`
	URL     string          `json:"url"`
	Pattern json.RawMessage `json:"pattern"`
	Secret  string          `json:"secret,omitempty"`
}

func (a *api) subscriptionRoutes(mux *http.ServeMux) {
	const path = "/api/boards/{slug}/subscriptions"
	mux.HandleFunc("GET "+path, a.withPermission("manage", a.listSubscriptions))
	mux.HandleFunc("POST "+path, a.withPermission("manage", a.createSubscription))
	mux.HandleFunc("DELETE "+path+"/{id}", a.withPermission("manage", a.deleteSubscription))
	mux.HandleFunc("POST "+path+"/{id}/rotate", a.withPermission("manage", a.rotateSubscription))
}

func (a *api) listSubscriptions(w http.ResponseWriter, r *http.Request, access boardAccess) {
	subscriptions, err := a.boardSubscriptions(r.Context(), access.ID)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, subscriptions)
}

func (a *api) boardSubscriptions(ctx context.Context, board string) ([]outboundSubscription, error) {
	const query = "SELECT id,url,COALESCE(pattern_json,pattern) FROM outbound_subscriptions WHERE board=$1 ORDER BY id"
	var rows interface {
		Next() bool
		Scan(...any) error
		Err() error
	}
	if a.local != nil {
		localRows, err := a.local.db.QueryContext(ctx, query, board)
		if err != nil {
			return nil, err
		}
		defer localRows.Close()
		rows = localRows
	} else {
		pgRows, err := a.db.Query(ctx, query, board)
		if err != nil {
			return nil, err
		}
		defer pgRows.Close()
		rows = pgRows
	}
	subscriptions := []outboundSubscription{}
	for rows.Next() {
		var sub outboundSubscription
		var pattern string
		if err := rows.Scan(&sub.ID, &sub.URL, &pattern); err != nil {
			return nil, err
		}
		sub.Pattern = json.RawMessage(pattern)
		subscriptions = append(subscriptions, sub)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return subscriptions, nil
}

func (a *api) createSubscription(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[struct {
		URL     string          `json:"url"`
		Pattern json.RawMessage `json:"pattern"`
	}](w, r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	sub, err := a.addSubscription(r.Context(), access.ID, &access, input.URL, input.Pattern)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, sub)
}

func (a *api) addSubscription(ctx context.Context, board string, access *boardAccess, url string, pattern json.RawMessage) (outboundSubscription, error) {
	if err := validateWebhookURL(url); err != nil {
		return outboundSubscription{}, err
	}
	canonical, err := canonicalPattern(pattern)
	if err != nil {
		return outboundSubscription{}, err
	}
	if pattern == nil {
		pattern = json.RawMessage("{}")
	}
	sub := outboundSubscription{ID: rand.Text(), URL: url, Pattern: pattern, Secret: rand.Text()}
	err = a.changeBoard(ctx, board, access, false, func(q databaseQueries) error {
		var count int
		if err := q.row("SELECT count(*) FROM outbound_subscriptions WHERE board=$1", board).Scan(&count); err != nil {
			return err
		}
		if count >= maxSubscriptions {
			return &apiError{http.StatusConflict, "subscription_limit", "a board can have at most 32 outbound subscriptions"}
		}
		return q.exec("INSERT INTO outbound_subscriptions(id,board,url,pattern,pattern_json,secret) VALUES($1,$2,$3,$4,$5,$6)",
			sub.ID, board, sub.URL, string(canonical), string(sub.Pattern), sub.Secret)
	})
	return sub, err
}

func (a *api) deleteSubscription(w http.ResponseWriter, r *http.Request, access boardAccess) {
	if err := a.removeSubscription(r.Context(), access.ID, &access, r.PathValue("id")); err != nil {
		writeFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) removeSubscription(ctx context.Context, board string, access *boardAccess, id string) error {
	return a.changeBoard(ctx, board, access, false, func(q databaseQueries) error {
		return subscriptionResult(q.row("DELETE FROM outbound_subscriptions WHERE board=$1 AND id=$2 RETURNING id",
			board, id).Scan(new(string)))
	})
}

func (a *api) rotateSubscription(w http.ResponseWriter, r *http.Request, access boardAccess) {
	secret, err := a.rotateSubscriptionSecret(r.Context(), access.ID, &access, r.PathValue("id"))
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"secret": secret})
}

func (a *api) rotateSubscriptionSecret(ctx context.Context, board string, access *boardAccess, id string) (string, error) {
	secret := rand.Text()
	err := a.changeBoard(ctx, board, access, false, func(q databaseQueries) error {
		return subscriptionResult(q.row("UPDATE outbound_subscriptions SET secret=$1 WHERE board=$2 AND id=$3 RETURNING id",
			secret, board, id).Scan(new(string)))
	})
	return secret, err
}

func subscriptionResult(err error) error {
	if noQueryRows(err) {
		return subscriptionNotFound
	}
	return err
}

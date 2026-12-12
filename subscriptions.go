package main

import (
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
	const query = "SELECT id,url,pattern FROM outbound_subscriptions WHERE board=$1 ORDER BY id"
	var rows interface {
		Next() bool
		Scan(...any) error
		Err() error
	}
	ctx := r.Context()
	if a.local != nil {
		localRows, err := a.local.db.QueryContext(ctx, query, access.ID)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		defer localRows.Close()
		rows = localRows
	} else {
		pgRows, err := a.db.Query(ctx, query, access.ID)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		defer pgRows.Close()
		rows = pgRows
	}
	subscriptions := []outboundSubscription{}
	for rows.Next() {
		var sub outboundSubscription
		var pattern string
		if err := rows.Scan(&sub.ID, &sub.URL, &pattern); err != nil {
			writeFailure(w, r, err)
			return
		}
		sub.Pattern = json.RawMessage(pattern)
		subscriptions = append(subscriptions, sub)
	}
	if err := rows.Err(); err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, subscriptions)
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
	if err := validateWebhookURL(input.URL); err != nil {
		writeFailure(w, r, err)
		return
	}
	pattern, err := canonicalPattern(input.Pattern)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	sub := outboundSubscription{ID: rand.Text(), URL: input.URL, Pattern: pattern, Secret: rand.Text()}
	err = a.changeBoard(r.Context(), access, false, func(q databaseQueries) error {
		var count int
		if err := q.row("SELECT count(*) FROM outbound_subscriptions WHERE board=$1", access.ID).Scan(&count); err != nil {
			return err
		}
		if count >= maxSubscriptions {
			return &apiError{http.StatusConflict, "subscription_limit", "a board can have at most 32 outbound subscriptions"}
		}
		return q.exec("INSERT INTO outbound_subscriptions(id,board,url,pattern,secret) VALUES($1,$2,$3,$4,$5)",
			sub.ID, access.ID, sub.URL, string(sub.Pattern), sub.Secret)
	})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, sub)
}

func (a *api) deleteSubscription(w http.ResponseWriter, r *http.Request, access boardAccess) {
	err := a.changeBoard(r.Context(), access, false, func(q databaseQueries) error {
		return subscriptionResult(q.row("DELETE FROM outbound_subscriptions WHERE board=$1 AND id=$2 RETURNING id",
			access.ID, r.PathValue("id")).Scan(new(string)))
	})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) rotateSubscription(w http.ResponseWriter, r *http.Request, access boardAccess) {
	secret := rand.Text()
	err := a.changeBoard(r.Context(), access, false, func(q databaseQueries) error {
		return subscriptionResult(q.row("UPDATE outbound_subscriptions SET secret=$1 WHERE board=$2 AND id=$3 RETURNING id",
			secret, access.ID, r.PathValue("id")).Scan(new(string)))
	})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"secret": secret})
}

func subscriptionResult(err error) error {
	if noQueryRows(err) {
		return subscriptionNotFound
	}
	return err
}

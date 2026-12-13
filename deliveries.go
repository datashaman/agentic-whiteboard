package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"sync"
	"time"
)

const (
	deliveryHorizon = 24 * time.Hour
	deliveryLease   = 30 * time.Second
)

func enqueueDeliveries(exec func(string, ...any) error, board string, e entry, sqlite bool) error {
	now := e.PostedAt
	deadline := now.Add(deliveryHorizon)
	if e.ExpiresAt != nil && e.ExpiresAt.Before(deadline) {
		deadline = *e.ExpiresAt
	}
	if !deadline.After(now) {
		return nil
	}
	matches := "e.match_data @> s.pattern::jsonb"
	if sqlite {
		matches = "board_matches(e.match_data,s.pattern)"
	}
	return exec(`INSERT INTO outbound_deliveries(subscription_id,entry_id,ready_at,deadline)
		SELECT s.id,e.id,$1,$2 FROM entries e
		JOIN outbound_subscriptions s ON s.board=e.board
		WHERE e.board=$3 AND e.id=$4 AND `+matches, now.UnixMicro(), deadline.UnixMicro(), board, e.ID)
}

type outboundDelivery struct {
	subscription string
	board        string
	entryID      int64
	attempts     int
	deadline     int64
}

func (a *api) deliverNext(ctx context.Context, client *http.Client) (bool, error) {
	q := a.queries(ctx)
	started := time.Now()
	now, err := a.databaseTime(q)
	if err != nil {
		return false, err
	}
	claimUntil := now.Add(deliveryLease)
	claim := rand.Text()
	// The lease outlasts the HTTP timeout and lets another worker recover a crashed attempt.
	// Lock the selected row on PostgreSQL; SQLite serializes the UPDATE as a writer.
	query := `UPDATE outbound_deliveries SET claim=$1,ready_at=$2,attempts=attempts+1
		WHERE (subscription_id,entry_id) = (
			SELECT subscription_id,entry_id FROM outbound_deliveries
			WHERE ready_at <= $3 ORDER BY ready_at,subscription_id,entry_id LIMIT 1`
	if a.local == nil {
		query += " FOR UPDATE SKIP LOCKED"
	}
	query += `) RETURNING subscription_id,entry_id,attempts,deadline,
		(SELECT board FROM outbound_subscriptions WHERE id=outbound_deliveries.subscription_id)`
	var delivery outboundDelivery
	err = q.row(query, claim, claimUntil.UnixMicro(), now.UnixMicro()).Scan(
		&delivery.subscription, &delivery.entryID, &delivery.attempts, &delivery.deadline, &delivery.board)
	if noQueryRows(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}

	finish := func() error {
		return q.exec(`DELETE FROM outbound_deliveries WHERE subscription_id=$1 AND entry_id=$2 AND claim=$3`,
			delivery.subscription, delivery.entryID, claim)
	}
	deadline := time.UnixMicro(delivery.deadline)
	if !deadline.After(now) {
		if err := finish(); err != nil {
			return false, err
		}
		log.Printf("outbound delivery expired: subscription=%s entry=%d", delivery.subscription, delivery.entryID)
		return true, nil
	}
	remaining := min(deadline.Sub(now), deliveryLease) - time.Since(started)
	attempt, cancel := context.WithTimeout(ctx, remaining)
	status, err := a.sendDelivery(attempt, client, delivery, claim)
	cancel()
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if status >= 200 && status < 300 {
		return true, finish()
	}
	if noQueryRows(err) {
		// The subscription was removed or the claim expired before dispatch.
		return true, nil
	}
	now, err = a.databaseTime(q)
	if err != nil {
		return false, err
	}
	retryAt := min(now.Add(time.Second<<min(delivery.attempts-1, 9)).UnixMicro(), delivery.deadline)
	return true, q.exec(`UPDATE outbound_deliveries SET ready_at=$1,claim=NULL
		WHERE subscription_id=$2 AND entry_id=$3 AND claim=$4`, retryAt, delivery.subscription, delivery.entryID, claim)
}

func (a *api) sendDelivery(ctx context.Context, client *http.Client, delivery outboundDelivery, claim string) (int, error) {
	fields := entryFields
	if a.local != nil {
		fields = localFields
	}
	query := `SELECT ` + fields + ` FROM entries e WHERE e.id=$1`
	q := a.queries(ctx)
	var result entry
	var err error
	if a.local != nil {
		result, err = localEntry(q.row(query, delivery.entryID))
	} else {
		result, err = scanEntry(q.row(query, delivery.entryID))
	}
	if err != nil {
		return 0, err
	}
	// Availability can change after posting. Keep the signed entry and ID stable across retries.
	result.Expired = false
	envelope := struct {
		Board      string `json:"board"`
		DeliveryID string `json:"deliveryId"`
		Entry      entry  `json:"entry"`
	}{delivery.board, delivery.subscription + ":" + result.ID, result}
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(envelope); err != nil {
		return 0, err
	}
	// Authorize dispatch with the current URL and secret after the payload is ready.
	// A concurrent removal or rotation cannot recall an attempt authorized here.
	var destination, secret string
	err = q.row(`SELECT s.url,s.secret FROM outbound_subscriptions s
		JOIN outbound_deliveries d ON d.subscription_id=s.id
		WHERE s.id=$1 AND d.entry_id=$2 AND d.claim=$3`, delivery.subscription, delivery.entryID, claim).
		Scan(&destination, &secret)
	if err != nil {
		return 0, err
	}
	if err := validateWebhookURL(destination); err != nil {
		return 0, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, destination, bytes.NewReader(body.Bytes()))
	if err != nil {
		return 0, err
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body.Bytes())
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Whiteboard-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	response, err := client.Do(request)
	if err != nil {
		return 0, err
	}
	response.Body.Close()
	return response.StatusCode, nil
}

func (a *api) dispatchDeliveries(ctx context.Context, client *http.Client) {
	var workers sync.WaitGroup
	for range 4 {
		workers.Go(func() { a.deliveryWorker(ctx, client) })
	}
	workers.Wait()
}

func (a *api) deliveryWorker(ctx context.Context, client *http.Client) {
	for ctx.Err() == nil {
		worked, err := a.deliverNext(ctx, client)
		if err != nil && ctx.Err() == nil {
			log.Print("could not process outbound delivery queue")
		}
		if err != nil || !worked {
			timer := time.NewTimer(time.Second)
			select {
			case <-ctx.Done():
			case <-timer.C:
			}
			timer.Stop()
		}
	}
}

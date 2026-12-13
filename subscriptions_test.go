package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestOutboundSubscriptionManagement(t *testing.T) {
	f := newAPIFixture(t)
	f.operator(t, "board", "create", "other", "Other board")
	_, manager := f.token(t, "demo", "Manager", "manage")
	_, reader := f.token(t, "demo", "Reader", "read")
	_, other := f.token(t, "other", "Other manager", "manage")
	const path = "demo/subscriptions"
	const body = `{"pattern":{"to":"alice"},"url":"https://example.com/inbox"}`
	f.call(t, "POST", path, reader, "", body, http.StatusForbidden, nil)
	f.call(t, "POST", path, manager, "", `{"url":"http://example.com/"}`, http.StatusBadRequest, nil)
	f.call(t, "POST", path, manager, "", `{"url":"https://127.0.0.1/"}`, http.StatusBadRequest, nil)
	f.call(t, "POST", path, manager, "", `{"pattern":{"to":[]},"url":"https://example.com/"}`, http.StatusBadRequest, nil)

	var created struct{ ID, Secret string }
	f.call(t, "POST", path, manager, "", body, http.StatusCreated, &created)
	if created.ID == "" || created.Secret == "" {
		t.Fatal("creation did not return subscription ID and secret")
	}
	var list json.RawMessage
	f.call(t, "GET", path, manager, "", "", http.StatusOK, &list)
	if !strings.Contains(string(list), created.ID) || strings.Contains(string(list), "secret") {
		t.Fatalf("unexpected subscription list: %s", list)
	}
	f.call(t, "DELETE", "other/subscriptions/"+created.ID, other, "", "", http.StatusNotFound, nil)
	var rotated struct{ Secret string }
	f.call(t, "POST", path+"/"+created.ID+"/rotate", manager, "", "", http.StatusOK, &rotated)
	if rotated.Secret == "" || rotated.Secret == created.Secret {
		t.Fatal("rotation did not return a new secret")
	}
	f.call(t, "DELETE", path+"/"+created.ID, manager, "", "", http.StatusNoContent, nil)
	f.call(t, "POST", path+"/"+created.ID+"/rotate", manager, "", "", http.StatusNotFound, nil)

	const pattern = `{"priority":9007199254740993,"to":"alice"}`
	raw := f.operator(t, "subscriptions", "create", "demo", "https://example.com/inbox", pattern)
	var cliCreated outboundSubscription
	if err := json.Unmarshal([]byte(raw), &cliCreated); err != nil ||
		cliCreated.ID == "" || cliCreated.Secret == "" || string(cliCreated.Pattern) != pattern {
		t.Fatalf("unexpected CLI subscription: %v", err)
	}
	var records []outboundSubscription
	f.call(t, "GET", path, manager, "", "", http.StatusOK, &records)
	if len(records) != 1 || records[0].ID != cliCreated.ID || records[0].Secret != "" || string(records[0].Pattern) != pattern {
		t.Fatal("API did not list the subscription created through the CLI")
	}
	raw = f.operator(t, "subscriptions", "rotate", "demo", cliCreated.ID)
	if err := json.Unmarshal([]byte(raw), &rotated); err != nil || rotated.Secret == "" || rotated.Secret == cliCreated.Secret {
		t.Fatalf("CLI did not rotate the signing secret: %v", err)
	}
	f.operator(t, "subscriptions", "delete", "demo", cliCreated.ID)
	if got := strings.TrimSpace(f.operator(t, "subscriptions", "list", "demo")); got != "[]" {
		t.Fatal("CLI listed a deleted subscription")
	}
}

type webhookReceiver func(*http.Request) (*http.Response, error)

func (receive webhookReceiver) RoundTrip(r *http.Request) (*http.Response, error) {
	return receive(r)
}

func TestOutboundDeliveryAcrossRestart(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Manager", "manage,post,read,take")
	const path = "demo/subscriptions"
	f.post(t, token, "old", `{"to":"alice","priority":1}`)
	secrets := map[string]string{}
	for _, host := range []string{"one.example.com", "two.example.com"} {
		var created struct{ Secret string }
		f.call(t, "POST", path, token, "", `{"pattern":{"to":"alice","priority":1.0},"url":"https://`+host+`/inbox"}`, 201, &created)
		secrets[host] = created.Secret
	}
	f.post(t, token, "nonmatching", `{"to":"bob","priority":1}`)
	const payload = `{"to":"alice","priority":1e0,"value":9007199254740993}`
	original := f.post(t, token, "original", payload)
	f.post(t, token, "original", payload)
	f.call(t, "POST", "demo/entries", token, "original", `{"payload":{"to":"alice","priority":1}}`, 409, nil)
	f.call(t, "POST", "demo/take", token, "take", `{"entryId":"`+original.ID+`"}`, 200, nil)
	var replacement observedEntry
	f.call(t, "POST", "demo/entries/"+original.ID+"/repost", token, "repost", "{}", 201, &replacement)
	f.call(t, "POST", "demo/entries", token, "expired", `{"payload":`+payload+`,"expiresAt":"2000-01-01T00:00:00Z"}`, 201, nil)
	f.restart(t)

	type receipt struct {
		host, signature string
		body            []byte
	}
	receipts := make(chan receipt, 10)
	sender := &api{local: f.local, db: f.db}
	client := &http.Client{Transport: webhookReceiver(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		receipts <- receipt{r.URL.Host, r.Header.Get("X-Whiteboard-Signature"), body}
		return &http.Response{StatusCode: 204, Body: http.NoBody}, nil
	})}
	var workers sync.WaitGroup
	for range 2 {
		workers.Go(func() {
			for {
				worked, err := sender.deliverNext(t.Context(), client)
				if err != nil {
					t.Error(err)
					return
				}
				if !worked {
					return
				}
			}
		})
	}
	workers.Wait()
	close(receipts)
	ids := map[string]bool{}
	entries := map[string]int{}
	for got := range receipts {
		var envelope struct {
			Board      string
			DeliveryID string
			Entry      observedEntry
		}
		if err := json.Unmarshal(got.body, &envelope); err != nil {
			t.Fatal(err)
		}
		mac := hmac.New(sha256.New, []byte(secrets[got.host]))
		mac.Write(got.body)
		if got.signature != "sha256="+hex.EncodeToString(mac.Sum(nil)) {
			t.Errorf("invalid signature on delivery to %s", got.host)
		}
		if envelope.Board != "demo" || envelope.DeliveryID == "" || ids[envelope.DeliveryID] ||
			!strings.Contains(string(got.body), "9007199254740993") {
			t.Errorf("unexpected delivery: %s", got.body)
		}
		ids[envelope.DeliveryID] = true
		entries[envelope.Entry.ID]++
	}
	if len(ids) != 4 || entries[original.ID] != 2 || entries[replacement.ID] != 2 {
		t.Fatalf("expected two deliveries for each new entry, got %v", entries)
	}
}

func TestOutboundRetryUsesRotatedSecret(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Manager", "manage,post")
	const path = "demo/subscriptions"
	var created, rotated struct{ ID, Secret string }
	f.call(t, "POST", path, token, "", `{"url":"https://example.com/inbox"}`, 201, &created)
	f.post(t, token, "original", `{"to":"alice"}`)
	var firstBody []byte
	var firstSignature string
	calls := 0
	client := &http.Client{Transport: webhookReceiver(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		calls++
		signature := r.Header.Get("X-Whiteboard-Signature")
		if calls == 1 {
			firstBody = body
			firstSignature = signature
			return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
		}
		mac := hmac.New(sha256.New, []byte(rotated.Secret))
		mac.Write(body)
		if string(body) != string(firstBody) || signature == firstSignature ||
			signature != "sha256="+hex.EncodeToString(mac.Sum(nil)) {
			t.Error("retry changed delivery or did not use rotated secret")
		}
		return &http.Response{StatusCode: 204, Body: http.NoBody}, nil
	})}
	sender := &api{local: f.local, db: f.db}
	if worked, err := sender.deliverNext(t.Context(), client); err != nil || !worked {
		t.Fatalf("first attempt: worked=%v, err=%v", worked, err)
	}
	f.call(t, "POST", path+"/"+created.ID+"/rotate", token, "", "", 200, &rotated)
	deadline := time.Now().Add(4 * time.Second)
	for calls < 2 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
		if _, err := sender.deliverNext(t.Context(), client); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 2 {
		t.Fatalf("wanted 2 attempts, got %d", calls)
	}
	if worked, err := sender.deliverNext(t.Context(), client); err != nil || worked {
		t.Fatalf("completed delivery was not drained: worked=%v, err=%v", worked, err)
	}
	f.post(t, token, "removed", `{"to":"alice"}`)
	f.call(t, "DELETE", path+"/"+created.ID, token, "", "", 204, nil)
	if worked, err := sender.deliverNext(t.Context(), client); err != nil || worked {
		t.Fatalf("removed subscription was not drained: worked=%v, err=%v", worked, err)
	}
}

func TestWebhookTransportRejectsLocalConnectionsAndRedirects(t *testing.T) {
	var requests atomic.Int32
	receiver := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		http.Redirect(w, r, "/next", http.StatusTemporaryRedirect)
	}))
	defer receiver.Close()

	client := newWebhookClient()
	client.Transport.(*http.Transport).TLSClientConfig = receiver.Client().Transport.(*http.Transport).TLSClientConfig
	if res, err := client.Get(receiver.URL); err == nil {
		res.Body.Close()
		t.Fatal("transport connected to a local destination")
	} else if !strings.Contains(err.Error(), "non-public address") {
		t.Fatalf("unexpected connection error: %v", err)
	}
	if requests.Load() != 0 {
		t.Fatal("unexpected request to local destination")
	}
	// Substitute a trusted test receiver at the transport seam to check redirect handling.
	client.Transport = receiver.Client().Transport
	res, err := client.Get(receiver.URL)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusTemporaryRedirect || requests.Load() != 1 {
		t.Fatalf("redirect followed: %d requests, last status %d", requests.Load(), res.StatusCode)
	}
}

func TestOutboundEnqueueFailureRollsBackPost(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Manager", "manage,post,read")
	f.call(t, "POST", "demo/subscriptions", token, "", `{"url":"https://example.com/inbox"}`, 201, nil)
	a := &api{local: f.local, db: f.db}
	q := a.queries(t.Context())
	setup := `CREATE TRIGGER reject_delivery BEFORE INSERT ON outbound_deliveries
		BEGIN SELECT RAISE(ABORT, 'test enqueue failure'); END`
	drop := "DROP TRIGGER reject_delivery"
	if f.local == nil {
		setup = `CREATE FUNCTION reject_delivery() RETURNS trigger LANGUAGE plpgsql
			AS $$ BEGIN RAISE EXCEPTION 'test enqueue failure'; END $$;
			CREATE TRIGGER reject_delivery BEFORE INSERT ON outbound_deliveries
			FOR EACH ROW EXECUTE FUNCTION reject_delivery()`
		drop += " ON outbound_deliveries"
	}
	if err := q.exec(setup); err != nil {
		t.Fatal(err)
	}
	const body = `{"payload":{"to":"alice"}}`
	f.call(t, "POST", "demo/entries", token, "retry-after-rollback", body, 500, nil)
	if entries := f.browse(t, token, "{}"); len(entries) != 0 {
		t.Fatalf("failed transaction published %d entries", len(entries))
	}
	if err := q.exec(drop); err != nil {
		t.Fatal(err)
	}
	f.call(t, "POST", "demo/entries", token, "retry-after-rollback", body, 201, nil)
}

func TestOutboundStopsAtEntryExpiry(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Manager", "manage,post")
	f.call(t, "POST", "demo/subscriptions", token, "", `{"url":"https://example.com/inbox"}`, 201, nil)
	expires := time.Now().Add(2 * time.Second)
	f.call(t, "POST", "demo/entries", token, "expires", `{"payload":{},"expiresAt":"`+expires.UTC().Format(time.RFC3339Nano)+`"}`, 201, nil)
	attempts := 0
	client := &http.Client{Transport: webhookReceiver(func(r *http.Request) (*http.Response, error) {
		r.Body.Close()
		attempts++
		return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
	})}
	a := &api{local: f.local, db: f.db}
	if worked, err := a.deliverNext(t.Context(), client); err != nil || !worked || attempts != 1 {
		t.Fatalf("delivery before expiry: worked=%v, attempts=%d, err=%v", worked, attempts, err)
	}
	time.Sleep(time.Until(expires) + 20*time.Millisecond)
	if worked, err := a.deliverNext(t.Context(), client); err != nil || !worked || attempts != 1 {
		t.Fatalf("delivery after expiry: worked=%v, attempts=%d, err=%v", worked, attempts, err)
	}
	if worked, err := a.deliverNext(t.Context(), client); err != nil || worked {
		t.Fatalf("expired delivery stayed in queue: worked=%v, err=%v", worked, err)
	}
}

func TestWebhookDialUsesOnlyCheckedPublicAddresses(t *testing.T) {
	for _, tc := range []struct {
		name string
		ips  []string
		want string
	}{
		{"PublicIPv4", []string{"93.184.216.34"}, "93.184.216.34:443"},
		{"PublicIPv6", []string{"2606:4700:4700::1111"}, "[2606:4700:4700::1111]:443"},
		{"PrivateIPv4", []string{"10.0.0.1"}, ""},
		{"PrivateIPv6", []string{"fd00::1"}, ""},
		{"MappedLoopback", []string{"::ffff:127.0.0.1"}, ""},
		{"Mixed", []string{"93.184.216.34", "127.0.0.1"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var resolved string
			var dialed string
			dialer := webhookDialer{
				resolve: func(_ context.Context, _ string, host string) ([]netip.Addr, error) {
					resolved = host
					ips := make([]netip.Addr, 0, len(tc.ips))
					for _, ip := range tc.ips {
						ips = append(ips, netip.MustParseAddr(ip))
					}
					return ips, nil
				},
				connect: func(_ context.Context, _, address string) (net.Conn, error) {
					dialed = address
					conn, peer := net.Pipe()
					peer.Close()
					return conn, nil
				},
			}
			conn, err := dialer.dialContext(t.Context(), "tcp", "example.com:443")
			if conn != nil {
				conn.Close()
			}
			if resolved != "example.com" || dialed != tc.want || (err == nil) != (tc.want != "") {
				t.Fatalf("resolved %q, dialed %q, got error %v", resolved, dialed, err)
			}
		})
	}
}

func TestAbandonedOutboundClaimIsRecovered(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Manager", "manage,post")
	f.call(t, "POST", "demo/subscriptions", token, "", `{"url":"https://example.com/inbox"}`, 201, nil)
	f.post(t, token, "claim", "{}")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var original []byte
	attempts := 0
	client := &http.Client{Transport: webhookReceiver(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		attempts++
		if attempts == 1 {
			original = body
			cancel()
			return nil, context.Canceled
		}
		if string(original) != string(body) {
			t.Error("recovered claim changed the delivery")
		}
		return &http.Response{StatusCode: 204, Body: http.NoBody}, nil
	})}
	a := &api{local: f.local, db: f.db}
	if _, err := a.deliverNext(ctx, client); err != context.Canceled || attempts != 1 {
		t.Fatalf("first attempt did not leave an abandoned claim: attempts=%d, err=%v", attempts, err)
	}
	f.restart(t)
	a = &api{local: f.local, db: f.db}
	if worked, err := a.deliverNext(t.Context(), client); err != nil || worked {
		t.Fatalf("unexpired claim was available: worked=%v, err=%v", worked, err)
	}
	// Let the persisted lease elapse without waiting 30 seconds in each backend.
	if err := a.queries(t.Context()).exec("UPDATE outbound_deliveries SET ready_at=0 WHERE claim IS NOT NULL"); err != nil {
		t.Fatal(err)
	}
	if worked, err := a.deliverNext(t.Context(), client); err != nil || !worked || attempts != 2 {
		t.Fatalf("abandoned claim not recovered: worked=%v, attempts=%d, err=%v", worked, attempts, err)
	}
}

func TestOutboundDispatchOverlapsDestinations(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Manager", "manage,post")
	for _, host := range []string{"one.example.com", "two.example.com"} {
		f.call(t, "POST", "demo/subscriptions", token, "", `{"url":"https://`+host+`/"}`, 201, nil)
	}
	f.post(t, token, "post", `{"kind":"work"}`)
	started := make(chan string, 2)
	client := &http.Client{Transport: webhookReceiver(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		started <- r.URL.Host
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}
	a := &api{local: f.local, db: f.db}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	var workers sync.WaitGroup
	workers.Go(func() { a.dispatchDeliveries(ctx, client) })
	defer workers.Wait()
	defer cancel()
	var first string
	for range 2 {
		select {
		case host := <-started:
			if first == host {
				t.Fatalf("duplicate delivery to %s", host)
			}
			first = host
		case <-ctx.Done():
			t.Fatal("one destination blocked the other")
		}
	}
}

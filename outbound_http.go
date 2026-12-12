package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const webhookTimeout = 10 * time.Second

func validateWebhookURL(raw string) error {
	target, err := url.Parse(raw)
	if err != nil || len(raw) > 2048 || target.Scheme != "https" || target.Hostname() == "" ||
		target.User != nil || strings.Contains(raw, "#") {
		return invalidRequest("webhook URL must be a public HTTPS URL without credentials or a fragment")
	}
	if port := target.Port(); port != "" {
		if value, err := strconv.ParseUint(port, 10, 16); err != nil || value == 0 {
			return invalidRequest("webhook URL has an invalid port")
		}
	}
	host := strings.TrimSuffix(strings.ToLower(target.Hostname()), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		if !publicWebhookIP(ip) {
			return invalidRequest("webhook URL must use a public address")
		}
	} else if !strings.Contains(host, ".") || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		return invalidRequest("webhook URL must use a public DNS name or address")
	}
	return nil
}

// Special-purpose ranges that can otherwise pass IsGlobalUnicast.
var nonPublicWebhookRanges = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}

var globalIPv6 = netip.MustParsePrefix("2000::/3")

func publicWebhookIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if ip.Zone() != "" || !ip.IsGlobalUnicast() || ip.IsPrivate() || (ip.Is6() && !globalIPv6.Contains(ip)) {
		return false
	}
	for _, prefix := range nonPublicWebhookRanges {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

type webhookDialer struct {
	resolve func(context.Context, string, string) ([]netip.Addr, error)
	connect func(context.Context, string, string) (net.Conn, error)
}

func (d webhookDialer) dialContext(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	ips, err := d.resolve(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	for _, ip := range ips {
		if !publicWebhookIP(ip) {
			return nil, errors.New("webhook destination resolves to a non-public address")
		}
	}
	err = errors.New("webhook destination has no public address")
	for _, ip := range ips {
		// Dial the checked address directly while net/http verifies TLS for the original host.
		var conn net.Conn
		conn, err = d.connect(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		if err == nil {
			return conn, nil
		}
	}
	return nil, err
}

func newWebhookClient() *http.Client {
	dialer := webhookDialer{
		resolve: net.DefaultResolver.LookupNetIP,
		connect: (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
	}
	return &http.Client{
		Timeout: webhookTimeout,
		Transport: &http.Transport{
			DialContext:         dialer.dialContext,
			DisableKeepAlives:   true,
			TLSHandshakeTimeout: 5 * time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

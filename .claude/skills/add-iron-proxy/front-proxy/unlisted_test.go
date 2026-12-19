package main

// Fork (FORK-README "Per-agent network permissions"): hosts off the allowlist
// are put to NanoClaw marked unlisted instead of being refused outright.

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/ironsh/iron-proxy/gen/transform/v1"
	"google.golang.org/grpc/metadata"
)

type listingLog struct {
	mu   sync.Mutex
	seen map[string][]string
}

func (l *listingLog) bridge(action pb.TransformAction) *fixtureBridge {
	return &fixtureBridge{request: func(ctx context.Context, r *pb.TransformRequestRequest) (*pb.TransformRequestResponse, error) {
		m, _ := metadata.FromOutgoingContext(ctx)
		l.mu.Lock()
		l.seen[r.Request.Method+" "+r.Request.Host] = m.Get("x-iron-host-listing")
		l.mu.Unlock()
		if r.Request.Method == "CONNECT" {
			return &pb.TransformRequestResponse{Action: pb.TransformAction_TRANSFORM_ACTION_CONTINUE}, nil
		}
		return &pb.TransformRequestResponse{Action: action}, nil
	}}
}

// resolveTo makes the front's lookups answer from a fixed table; other names fail.
func resolveTo(g *gateway, table map[string][]string) *atomic.Int32 {
	calls := &atomic.Int32{}
	g.resolve = func(_ context.Context, host string) ([]netip.Addr, error) {
		calls.Add(1)
		raw, ok := table[host]
		if !ok {
			return nil, errors.New("no such host")
		}
		addrs := make([]netip.Addr, 0, len(raw))
		for _, a := range raw {
			addrs = append(addrs, netip.MustParseAddr(a))
		}
		return addrs, nil
	}
	return calls
}

var publicDocs = map[string][]string{"docs.unlisted.test": {"93.184.216.34", "2606:2800:220:1::1"}}

func (l *listingLog) get(key string) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.seen[key]
}

// connectTo opens a CONNECT tunnel to authority and returns the CONNECT status,
// plus the TLS connection when the front accepted it.
func connectTo(t *testing.T, g *gateway, authority string) (int, net.Conn, *bufio.Reader) {
	t.Helper()
	front := httptest.NewServer(g)
	t.Cleanup(front.Close)
	u, _ := url.Parse(front.URL)
	raw, e := net.Dial("tcp", u.Host)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { raw.Close() })
	raw.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(raw, "CONNECT "+authority+" HTTP/1.1\r\nHost: "+authority+"\r\nProxy-Authorization: "+auth(g, "session-A")+"\r\n\r\n")
	reader := bufio.NewReader(raw)
	response, e := http.ReadResponse(reader, &http.Request{Method: "CONNECT"})
	if e != nil {
		t.Fatal(e)
	}
	if response.StatusCode != 200 {
		return response.StatusCode, nil, nil
	}
	host, _, _ := net.SplitHostPort(authority)
	conn := tls.Client(raw, &tls.Config{InsecureSkipVerify: true, ServerName: host})
	if e = conn.Handshake(); e != nil {
		t.Fatal(e)
	}
	return 200, conn, bufio.NewReader(conn)
}

func TestUnlistedHostReachesUpstreamOnlyWhenApproved(t *testing.T) {
	for _, c := range []struct {
		name   string
		action pb.TransformAction
		status int
		hits   int32
	}{
		{"approved", pb.TransformAction_TRANSFORM_ACTION_CONTINUE, 200, 1},
		{"denied", pb.TransformAction_TRANSFORM_ACTION_REJECT, 403, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			l := &listingLog{seen: map[string][]string{}}
			var g *gateway
			var hits atomic.Int32
			g, _ = fixture(t, l.bridge(c.action), tlsBackend(t, &g, &hits))
			resolveTo(g, publicDocs)
			status, conn, reader := connectTo(t, g, "docs.unlisted.test:443")
			if status != 200 {
				t.Fatalf("CONNECT to an unlisted host refused: %d", status)
			}
			// A client header can never set the trusted marker.
			io.WriteString(conn, "GET /page HTTP/1.1\r\nHost: docs.unlisted.test\r\nX-Iron-Host-Listing: listed\r\n\r\n")
			response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
			if e != nil {
				t.Fatal(e)
			}
			io.Copy(io.Discard, response.Body)
			if response.StatusCode != c.status || hits.Load() != c.hits {
				t.Fatalf("status=%d upstream=%d", response.StatusCode, hits.Load())
			}
			if got := l.get("GET docs.unlisted.test"); len(got) != 1 || got[0] != "unlisted" {
				t.Fatalf("inner request listing %v", got)
			}
			if got := l.get("CONNECT docs.unlisted.test:443"); len(got) != 1 || got[0] != "unlisted" {
				t.Fatalf("CONNECT listing %v", got)
			}
		})
	}
}

func TestListedHostIsMarkedListed(t *testing.T) {
	l := &listingLog{seen: map[string][]string{}}
	var g *gateway
	var hits atomic.Int32
	g, _ = fixture(t, l.bridge(pb.TransformAction_TRANSFORM_ACTION_CONTINUE), tlsBackend(t, &g, &hits))
	// Listed hosts are never resolved by the front: relay names are 172.x on purpose.
	lookups := resolveTo(g, map[string][]string{"api.example.test": {"172.20.0.5"}})
	_, conn, reader := connectTo(t, g, "api.example.test:443")
	io.WriteString(conn, "GET /resource HTTP/1.1\r\nHost: api.example.test\r\n\r\n")
	if response, e := http.ReadResponse(reader, &http.Request{Method: "GET"}); e != nil || response.StatusCode != 200 {
		t.Fatalf("listed request failed: %v %v", response, e)
	}
	if got := l.get("GET api.example.test"); len(got) != 1 || got[0] != "listed" {
		t.Fatalf("listing %v", got)
	}
	if lookups.Load() != 0 {
		t.Fatalf("listed host was resolved %d times", lookups.Load())
	}
}

func TestUnlistedHostsThatAreNeverAsked(t *testing.T) {
	l := &listingLog{seen: map[string][]string{}}
	g, _ := fixture(t, l.bridge(pb.TransformAction_TRANSFORM_ACTION_CONTINUE), http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("refused request reached backend")
	}))
	resolveTo(g, publicDocs)
	for _, authority := range []string{"docs.unlisted.test:8443", "203.0.113.7:443", "intranet:443", "host.docker.internal:443"} {
		if status, _, _ := connectTo(t, g, authority); status != 403 {
			t.Fatalf("%s: CONNECT status %d", authority, status)
		}
	}
	// Plain HTTP to an unlisted host is refused too: unlisted means HTTPS on 443 only.
	r := httptest.NewRequest("GET", "http://docs.unlisted.test/page", nil)
	r.Header.Set("Proxy-Authorization", auth(g, "session-A"))
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("plain HTTP status %d", w.Code)
	}
	if len(l.seen) != 0 {
		t.Fatalf("bridge was asked: %v", l.seen)
	}
}

// M2 (fork): an unlisted name is looked up only after NanoClaw approved the
// request, and an approved name that resolves off the internet is still refused.
func TestUnlistedHostResolvingOffTheInternetIsRefusedAfterApproval(t *testing.T) {
	for name, addrs := range map[string][]string{
		"loopback":     {"127.0.0.1"},
		"loopback6":    {"::1"},
		"link-local":   {"169.254.169.254"},
		"link-local6":  {"fe80::1"},
		"ten":          {"10.1.2.3"},
		"docker":       {"172.20.0.5"},
		"home":         {"192.168.0.1"},
		"cgnat":        {"100.100.1.1"},
		"ula":          {"fd12:3456::1"},
		"unspecified":  {"0.0.0.0"},
		"unspecified6": {"::"},
		"multicast":    {"224.0.0.251"},
		"multicast6":   {"ff02::fb"},
		"mapped":       {"::ffff:192.168.0.1"},
		"one-of-many":  {"93.184.216.34", "192.168.0.1"},
		"no-answer":    {},
		"lookup-fails": nil,
	} {
		t.Run(name, func(t *testing.T) {
			l := &listingLog{seen: map[string][]string{}}
			g, _ := fixture(t, l.bridge(pb.TransformAction_TRANSFORM_ACTION_CONTINUE), http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				t.Error("refused request reached backend")
			}))
			table := map[string][]string{"rebind.unlisted.test": addrs}
			if addrs == nil {
				table = map[string][]string{}
			}
			lookups := resolveTo(g, table)
			status, conn, reader := connectTo(t, g, "rebind.unlisted.test:443")
			if status != 200 {
				t.Fatalf("CONNECT status %d", status)
			}
			if lookups.Load() != 0 {
				t.Fatalf("the CONNECT preflight looked the name up %d times", lookups.Load())
			}
			io.WriteString(conn, "GET /page HTTP/1.1\r\nHost: rebind.unlisted.test\r\n\r\n")
			response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
			if e != nil || response.StatusCode != 403 {
				t.Fatalf("inner request: %v %v", response, e)
			}
			if got := l.get("GET rebind.unlisted.test"); len(got) != 1 {
				t.Fatalf("the request was not put to the bridge first: %v", l.seen)
			}
			if lookups.Load() != 1 {
				t.Fatalf("lookups after approval = %d", lookups.Load())
			}
		})
	}
}

func TestUnlistedHostIsNeverLookedUpWhenNotApproved(t *testing.T) {
	l := &listingLog{seen: map[string][]string{}}
	g, _ := fixture(t, l.bridge(pb.TransformAction_TRANSFORM_ACTION_REJECT), http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("refused request reached backend")
	}))
	lookups := resolveTo(g, publicDocs)
	status, conn, reader := connectTo(t, g, "docs.unlisted.test:443")
	if status != 200 {
		t.Fatalf("CONNECT status %d", status)
	}
	io.WriteString(conn, "GET /page HTTP/1.1\r\nHost: docs.unlisted.test\r\n\r\n")
	if response, e := http.ReadResponse(reader, &http.Request{Method: "GET"}); e != nil || response.StatusCode != 403 {
		t.Fatalf("inner request: %v %v", response, e)
	}
	// Absolute form on the plain listener too.
	r := httptest.NewRequest("GET", "https://docs.unlisted.test/page", nil)
	r.Header.Set("Proxy-Authorization", auth(g, "session-A"))
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("absolute form status %d", w.Code)
	}
	if lookups.Load() != 0 {
		t.Fatalf("a name nobody approved was looked up %d times", lookups.Load())
	}
}

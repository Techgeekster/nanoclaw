package main

// Fork security fixes (FORK-README "Per-agent network permissions"): the method
// a client writes can never pass as the tunnel preflight, a trailing-dot host is
// refused, and more non-public address ranges are refused for unlisted hosts.

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/ironsh/iron-proxy/gen/transform/v1"
	"google.golang.org/grpc/metadata"
)

type bridgeCall struct {
	method    string
	preflight []string
}

type callLog struct {
	mu    sync.Mutex
	calls []bridgeCall
}

func (l *callLog) bridge() *fixtureBridge {
	return &fixtureBridge{request: func(ctx context.Context, r *pb.TransformRequestRequest) (*pb.TransformRequestResponse, error) {
		m, _ := metadata.FromOutgoingContext(ctx)
		l.mu.Lock()
		l.calls = append(l.calls, bridgeCall{r.Request.Method, m.Get("x-nanoclaw-tunnel-preflight")})
		l.mu.Unlock()
		return &pb.TransformRequestResponse{Action: pb.TransformAction_TRANSFORM_ACTION_CONTINUE}, nil
	}}
}

func (l *callLog) snapshot() []bridgeCall {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]bridgeCall(nil), l.calls...)
}

func TestTunnelRefusesConnectAndOddMethodsInside(t *testing.T) {
	for _, line := range []string{
		"connect / HTTP/1.1",
		"Connect / HTTP/1.1",
		"cOnNeCt / HTTP/1.1",
		"CONNECT / HTTP/1.1",
		"connect api.example.test:443 HTTP/1.1",
		"CONNECT api.example.test:443 HTTP/1.1",
		"get / HTTP/1.1",
		"M-SEARCH / HTTP/1.1",
		"ABCDEFGHIJKLMNOPQ / HTTP/1.1",
	} {
		t.Run(line, func(t *testing.T) {
			l := &callLog{}
			var g *gateway
			var hits atomic.Int32
			g, _ = fixture(t, l.bridge(), tlsBackend(t, &g, &hits))
			status, conn, reader := connectTo(t, g, "api.example.test:443")
			if status != 200 {
				t.Fatalf("CONNECT status %d", status)
			}
			io.WriteString(conn, line+"\r\nHost: api.example.test\r\n\r\n")
			response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
			if e == nil {
				io.Copy(io.Discard, response.Body)
				if response.StatusCode != 403 {
					t.Fatalf("status %d", response.StatusCode)
				}
			}
			if hits.Load() != 0 {
				t.Fatalf("refused method reached upstream %d times", hits.Load())
			}
			calls := l.snapshot()
			if len(calls) != 1 || calls[0].method != "CONNECT" || len(calls[0].preflight) != 1 || calls[0].preflight[0] != "1" {
				t.Fatalf("bridge saw more than the one preflight: %+v", calls)
			}
		})
	}
}

func TestPreflightMarkIsOnlyOnTheTunnelPreflight(t *testing.T) {
	l := &callLog{}
	var g *gateway
	var hits atomic.Int32
	g, _ = fixture(t, l.bridge(), tlsBackend(t, &g, &hits))
	_, conn, reader := connectTo(t, g, "api.example.test:443")
	// A client header can never set the trusted mark.
	io.WriteString(conn, "GET /ok HTTP/1.1\r\nHost: api.example.test\r\nX-Nanoclaw-Tunnel-Preflight: 1\r\n\r\n")
	response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
	if e != nil {
		t.Fatal(e)
	}
	io.Copy(io.Discard, response.Body)
	if response.StatusCode != 200 || hits.Load() != 1 {
		t.Fatalf("status=%d upstream=%d", response.StatusCode, hits.Load())
	}
	calls := l.snapshot()
	if len(calls) != 2 || calls[0].method != "CONNECT" || len(calls[0].preflight) != 1 || calls[1].method != "GET" || len(calls[1].preflight) != 0 {
		t.Fatalf("calls %+v", calls)
	}
}

func TestPlainListenerRefusesConnectLookalikes(t *testing.T) {
	for _, line := range []string{
		"connect api.example.test:443 HTTP/1.1",
		"Connect api.example.test:443 HTTP/1.1",
		"connect http://api.example.test/ HTTP/1.1",
		"Connect http://api.example.test/ HTTP/1.1",
		"get http://api.example.test/ HTTP/1.1",
	} {
		t.Run(line, func(t *testing.T) {
			l := &callLog{}
			g, _ := fixture(t, l.bridge(), http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				t.Error("refused request reached backend")
			}))
			front := httptest.NewServer(g)
			t.Cleanup(front.Close)
			u, _ := url.Parse(front.URL)
			raw, e := net.Dial("tcp", u.Host)
			if e != nil {
				t.Fatal(e)
			}
			defer raw.Close()
			raw.SetDeadline(time.Now().Add(3 * time.Second))
			io.WriteString(raw, line+"\r\nHost: api.example.test\r\nProxy-Authorization: "+auth(g, "session-A")+"\r\n\r\n")
			response, e := http.ReadResponse(bufio.NewReader(raw), &http.Request{Method: "GET"})
			if e != nil {
				t.Fatal(e)
			}
			if response.StatusCode < 400 {
				t.Fatalf("accepted with %d", response.StatusCode)
			}
			if calls := l.snapshot(); len(calls) != 0 {
				t.Fatalf("bridge was asked: %+v", calls)
			}
		})
	}
	// The handler itself, without the HTTP server's own parsing in front.
	for _, method := range []string{"connect", "Connect", "get", "PO ST"} {
		l := &callLog{}
		g, _ := fixture(t, l.bridge(), http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			t.Error("refused request reached backend")
		}))
		r := request(g, nil)
		r.Method = method
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != 403 || len(l.snapshot()) != 0 {
			t.Fatalf("%q: status=%d calls=%+v", method, w.Code, l.snapshot())
		}
	}
}

func TestTrailingDotHostIsRefused(t *testing.T) {
	for _, raw := range []string{"evil.com.", "evil.com.:443", "api.example.test.", "api.example.test..", "API.example.test.:8443"} {
		if got, e := authority(raw, "https"); e == nil {
			t.Fatalf("authority(%q) = %q", raw, got)
		}
	}
	if got, e := authority("API.example.test", "https"); e != nil || got != "api.example.test:443" {
		t.Fatalf("plain authority: %q %v", got, e)
	}
	l := &callLog{}
	g, _ := fixture(t, l.bridge(), http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("refused request reached backend")
	}))
	resolveTo(g, map[string][]string{"docs.unlisted.test.": {"93.184.216.34"}, "docs.unlisted.test": {"93.184.216.34"}})
	for _, target := range []string{"api.example.test.:443", "docs.unlisted.test.:443"} {
		if status, _, _ := connectTo(t, g, target); status != 403 {
			t.Fatalf("CONNECT %s status %d", target, status)
		}
	}
	r := httptest.NewRequest("GET", "http://api.example.test./resource", nil)
	r.Header.Set("Proxy-Authorization", auth(g, "session-A"))
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("plain request status %d", w.Code)
	}
	if calls := l.snapshot(); len(calls) != 0 {
		t.Fatalf("bridge was asked: %+v", calls)
	}
}

func TestTrailingDotHostInsideTunnelIsRefused(t *testing.T) {
	l := &callLog{}
	var g *gateway
	var hits atomic.Int32
	g, _ = fixture(t, l.bridge(), tlsBackend(t, &g, &hits))
	_, conn, reader := connectTo(t, g, "api.example.test:443")
	io.WriteString(conn, "GET / HTTP/1.1\r\nHost: api.example.test.\r\n\r\n")
	response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
	if e != nil {
		t.Fatal(e)
	}
	if response.StatusCode != 403 || hits.Load() != 0 || len(l.snapshot()) != 1 {
		t.Fatalf("status=%d upstream=%d calls=%+v", response.StatusCode, hits.Load(), l.snapshot())
	}
}

func TestNonPublicRanges(t *testing.T) {
	for _, raw := range []string{
		"64:ff9b::c0a8:1", "2002:c0a8:1::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "198.18.0.1", "198.19.255.255",
		"240.0.0.1", "255.255.255.255", "::192.168.0.1", "::ffff:198.18.0.1", "100.64.0.1", "0.1.2.3", "172.31.255.255",
	} {
		if !nonPublic(netip.MustParseAddr(raw)) {
			t.Errorf("%s treated as public", raw)
		}
	}
	for _, raw := range []string{"93.184.216.34", "2606:2800:220:1::1", "2001:4860:4860::8888", "198.20.0.1", "172.32.0.1", "239.255.255.255"} {
		if nonPublic(netip.MustParseAddr(raw)) != strings.HasPrefix(raw, "239.") {
			t.Errorf("%s misjudged", raw)
		}
	}
}

package main

// Fork: the browser identity (FORK-README "Browser identity"). A request that
// carries Fetch Metadata goes upstream as the agent's credential-free browser
// identity, never as the agent itself.

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	pb "github.com/ironsh/iron-proxy/gen/transform/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"
)

// dualBridge approves and names both upstream identities in reply metadata, as
// NanoClaw's bridge does. browser may return nil (no browser identity).
type dualBridge struct {
	main, browser func(identity string) []string
}

func (b *dualBridge) TransformRequest(c context.Context, _ *pb.TransformRequestRequest, opts ...grpc.CallOption) (*pb.TransformRequestResponse, error) {
	sent, _ := metadata.FromOutgoingContext(c)
	identity := strings.Join(sent.Get("x-iron-workload-identity"), ",")
	for _, opt := range opts {
		if header, ok := opt.(grpc.HeaderCallOption); ok {
			md := metadata.MD{upstreamAuthHeader: b.main(identity)}
			if values := b.browser(identity); values != nil {
				md[upstreamBrowserAuthHeader] = values
			}
			*header.HeaderAddr = md
		}
	}
	return &pb.TransformRequestResponse{Action: pb.TransformAction_TRANSFORM_ACTION_CONTINUE}, nil
}
func (b *dualBridge) TransformResponse(context.Context, *pb.TransformResponseRequest, ...grpc.CallOption) (*pb.TransformResponseResponse, error) {
	return &pb.TransformResponseResponse{Action: pb.TransformAction_TRANSFORM_ACTION_CONTINUE}, nil
}

func mainOf(identity string) string    { return "Basic main-of-" + identity }
func browserOf(identity string) string { return "Basic browser-of-" + identity }

func dualGateway(t *testing.T, withBrowser bool) (*gateway, *fakeUpstream) {
	t.Helper()
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	bridge := &dualBridge{
		main: func(identity string) []string { return encoded(mainOf(identity)) },
		browser: func(identity string) []string {
			if !withBrowser {
				return nil
			}
			return encoded(browserOf(identity))
		},
	}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
	if e != nil {
		t.Fatal(e)
	}
	return g, upstream
}

func TestBrowserRequestDetection(t *testing.T) {
	cases := []struct {
		headers []string
		browser bool
	}{
		{nil, false},
		{[]string{"User-Agent", "Mozilla/5.0 Chrome/140"}, false},
		{[]string{"Origin", "https://app.example.test"}, false},
		{[]string{"Sec-Fetch-Site", "cross-site"}, true},
		{[]string{"Sec-Fetch-Dest", "empty"}, true},
		{[]string{"sec-fetch-dest", "document"}, true},
		{[]string{"Sec-Fetch-Site", ""}, true},
		// Node's built-in fetch and WebSocket (undici) send Sec-Fetch-Mode alone.
		{[]string{"Sec-Fetch-Mode", "cors"}, false},
		{[]string{"sec-fetch-mode", "websocket", "Upgrade", "websocket"}, false},
		// A browser's WebSocket handshake: Origin, maybe no Fetch Metadata.
		{[]string{"Upgrade", "websocket", "Origin", "https://app.example.test"}, true},
		{[]string{"Upgrade", "WebSocket", "origin", "null"}, true},
		{[]string{"Upgrade", "websocket"}, false},
		{[]string{"Upgrade", "h2c", "Origin", "https://app.example.test"}, false},
		{[]string{"Sec-Fetch-User", "?1"}, false},
		{[]string{"Sec-Fetch-Storage-Access", "none"}, false},
	}
	for _, c := range cases {
		h := http.Header{}
		for i := 0; i+1 < len(c.headers); i += 2 {
			h.Add(c.headers[i], c.headers[i+1])
		}
		if got := browserRequest(h); got != c.browser {
			t.Errorf("%v: browser=%v, want %v", c.headers, got, c.browser)
		}
	}
	creds := upstreamCredentials{main: "M", browser: "B"}
	if got, b := upstreamCredential(http.Header{"Sec-Fetch-Dest": {"document"}}, creds); got != "B" || !b {
		t.Errorf("browser request got %q", got)
	}
	if got, b := upstreamCredential(http.Header{}, creds); got != "M" || b {
		t.Errorf("plain request got %q", got)
	}
	// No browser identity: nothing, never the agent's own.
	if got, b := upstreamCredential(http.Header{"Sec-Fetch-Site": {"none"}}, upstreamCredentials{main: "M"}); got != "" || !b {
		t.Errorf("browser request without a browser identity got %q", got)
	}
}

func TestBrowserRequestsGoUpstreamAsTheBrowserIdentity(t *testing.T) {
	g, upstream := dualGateway(t, true)
	// api.example.test is a listed (model) host in the fixture: browser requests
	// to model hosts use the browser identity too.
	if w := roundTrip(g, "session-A", "Sec-Fetch-Mode", "cors", "Sec-Fetch-Site", "cross-site", "apikey", "public-anon-key"); w.Code != 200 {
		t.Fatalf("browser status=%d", w.Code)
	}
	if w := roundTrip(g, "session-A", "apikey", "placeholder"); w.Code != 200 {
		t.Fatalf("plain status=%d", w.Code)
	}
	connects, inner, _ := upstream.snapshot()
	if len(connects) != 2 || connects[0].Get("Proxy-Authorization") != browserOf("session-A") || connects[1].Get("Proxy-Authorization") != mainOf("session-A") {
		t.Fatalf("connects=%v", connects)
	}
	// The page's own headers pass unchanged, Fetch Metadata included.
	if len(inner) != 2 || inner[0].Get("Apikey") != "public-anon-key" || inner[0].Get("Sec-Fetch-Mode") != "cors" {
		t.Fatalf("inner=%v", inner)
	}
}

func TestBrowserRequestWithoutBrowserIdentityIsRefused(t *testing.T) {
	g, upstream := dualGateway(t, false)
	for _, header := range []string{"Sec-Fetch-Site", "Sec-Fetch-Dest"} {
		if w := roundTrip(g, "session-A", header, "x"); w.Code != 403 {
			t.Fatalf("%s: status=%d", header, w.Code)
		}
	}
	nothingReachedUpstream(t, upstream)
	// The agent's own requests are unaffected.
	if w := roundTrip(g, "session-A"); w.Code != 200 {
		t.Fatalf("plain status=%d", w.Code)
	}
	if connects, _, _ := upstream.snapshot(); len(connects) != 1 || connects[0].Get("Proxy-Authorization") != mainOf("session-A") {
		t.Fatalf("connects=%v", connects)
	}
}

func TestBrowserIdentityIsReadFromItsOwnKeyAlone(t *testing.T) {
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	valid := "Basic " + base64.StdEncoding.EncodeToString([]byte("x:browser"))
	for name, values := range map[string][]string{
		"two-values":    encoded(valid, valid),
		"not-base64":    {"Basic x:browser"},
		"control-chars": encoded("Basic abc\r\nX: 1"),
		"empty":         encoded(""),
	} {
		t.Run(name, func(t *testing.T) {
			upstream := newFakeUpstream(t, upstreamCA)
			bridge := &dualBridge{main: func(string) []string { return encoded("Basic main") }, browser: func(string) []string { return values }}
			g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
			if e != nil {
				t.Fatal(e)
			}
			if w := roundTrip(g, "session-A", "Sec-Fetch-Site", "same-origin"); w.Code != 403 {
				t.Fatalf("status=%d", w.Code)
			}
			nothingReachedUpstream(t, upstream)
		})
	}
}

func TestBrowserAndAgentNeverShareAnUpstreamConnection(t *testing.T) {
	g, upstream := dualGateway(t, true)
	steps := []struct {
		identity string
		browser  bool
	}{{"session-A", false}, {"session-A", true}, {"session-B", true}, {"session-A", false}, {"session-A", true}, {"session-B", true}, {"session-B", false}}
	for _, step := range steps {
		extra := []string{}
		if step.browser {
			extra = []string{"Sec-Fetch-Dest", "empty"}
		}
		if w := roundTrip(g, step.identity, extra...); w.Code != 200 {
			t.Fatalf("%v status=%d", step, w.Code)
		}
	}
	connects, inner, _ := upstream.snapshot()
	got := []string{}
	for _, c := range connects {
		got = append(got, c.Get("Proxy-Authorization"))
	}
	// One tunnel per credential, opened by the first request with it and reused
	// only by requests that present the same one.
	want := []string{mainOf("session-A"), browserOf("session-A"), browserOf("session-B"), mainOf("session-B")}
	if strings.Join(got, "|") != strings.Join(want, "|") || len(inner) != len(steps) {
		t.Fatalf("connects=%v inner=%d", got, len(inner))
	}
}

// Chromium sends its requests inside a CONNECT tunnel; the choice is made per
// request inside it, so one tunnel can carry both kinds.
func TestBrowserIdentityIsChosenPerRequestInsideATunnel(t *testing.T) {
	g, upstream := dualGateway(t, true)
	conn, reader, e := tunnel(t, g, "api.example.test")
	if e != nil {
		t.Fatal(e)
	}
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	for _, request := range []string{
		"GET /a HTTP/1.1\r\nHost: api.example.test\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Site: cross-site\r\napikey: anon\r\n\r\n",
		"GET /b HTTP/1.1\r\nHost: api.example.test\r\n\r\n",
	} {
		io.WriteString(conn, request)
		response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
		if e != nil || response.StatusCode != 200 {
			t.Fatalf("%v %v", response, e)
		}
		io.Copy(io.Discard, response.Body)
		response.Body.Close()
	}
	connects, _, _ := upstream.snapshot()
	if len(connects) != 2 || connects[0].Get("Proxy-Authorization") != browserOf("session-A") || connects[1].Get("Proxy-Authorization") != mainOf("session-A") {
		t.Fatalf("connects=%v", connects)
	}
}

// Inside a tunnel, header names arrive in any case and may repeat; either way a
// Sec-Fetch-Site or Sec-Fetch-Dest makes it a browser request. Sec-Fetch-Mode
// alone (Node's fetch) stays the agent's own.
func TestBrowserHeadersInAnyCaseOrRepeatedInsideATunnel(t *testing.T) {
	g, upstream := dualGateway(t, true)
	conn, reader, e := tunnel(t, g, "api.example.test")
	if e != nil {
		t.Fatal(e)
	}
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	requests := []struct {
		raw     string
		browser bool
	}{
		{"GET /a HTTP/1.1\r\nHost: api.example.test\r\nsec-fetch-site: same-origin\r\n\r\n", true},
		{"GET /b HTTP/1.1\r\nHost: api.example.test\r\nSEC-FETCH-DEST: empty\r\nsec-fetch-dest: empty\r\n\r\n", true},
		{"GET /c HTTP/1.1\r\nHost: api.example.test\r\nsec-fetch-mode: cors\r\nSec-Fetch-Mode: cors\r\n\r\n", false},
	}
	for _, request := range requests {
		io.WriteString(conn, request.raw)
		response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
		if e != nil || response.StatusCode != 200 {
			t.Fatalf("%v %v", response, e)
		}
		io.Copy(io.Discard, response.Body)
		response.Body.Close()
	}
	connects, _, _ := upstream.snapshot()
	if len(connects) != 2 || connects[0].Get("Proxy-Authorization") != browserOf("session-A") || connects[1].Get("Proxy-Authorization") != mainOf("session-A") {
		t.Fatalf("connects=%v", connects)
	}
}

// H1: a browser's WebSocket handshake goes as the browser identity; a CLI's
// (no Origin, like Codex's model socket) as the agent.
func TestWebsocketHandshakeWithOriginUsesTheBrowserIdentity(t *testing.T) {
	for _, c := range []struct {
		name, extra, want string
	}{
		{"browser", "Origin: https://app.example.test\r\n", browserOf("session-A")},
		{"cli", "", mainOf("session-A")},
		{"node", "Sec-Fetch-Mode: websocket\r\n", mainOf("session-A")},
	} {
		t.Run(c.name, func(t *testing.T) {
			g, upstream := dualGateway(t, true)
			conn, reader, e := tunnel(t, g, "api.example.test")
			if e != nil {
				t.Fatal(e)
			}
			conn.SetDeadline(time.Now().Add(3 * time.Second))
			io.WriteString(conn, "GET /socket HTTP/1.1\r\nHost: api.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"+c.extra+"\r\n")
			response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
			if e != nil || response.StatusCode != 101 {
				t.Fatalf("%v %v", response, e)
			}
			if connects, _, _ := upstream.snapshot(); len(connects) != 1 || connects[0].Get("Proxy-Authorization") != c.want {
				t.Fatalf("connects=%v", connects)
			}
		})
	}
	// No browser identity: a browser's handshake is refused, never sent as the agent.
	g, upstream := dualGateway(t, false)
	conn, reader, e := tunnel(t, g, "api.example.test")
	if e != nil {
		t.Fatal(e)
	}
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(conn, "GET /socket HTTP/1.1\r\nHost: api.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nOrigin: https://app.example.test\r\n\r\n")
	response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
	if e != nil || response.StatusCode != 403 {
		t.Fatalf("%v %v", response, e)
	}
	nothingReachedUpstream(t, upstream)
}

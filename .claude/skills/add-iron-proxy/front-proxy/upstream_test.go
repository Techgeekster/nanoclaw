package main

// Fork: upstream mode (FORK-README "Egress filter in front of OneCLI"). The
// front forwards to a credential proxy on the network and presents, per agent,
// the Proxy-Authorization NanoClaw returns with each approval.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/ironsh/iron-proxy/gen/transform/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"
)

// upstreamBridge approves and, like NanoClaw's bridge, names the upstream
// credential in reply metadata. credential returns the raw metadata values.
type upstreamBridge struct {
	credential func(identity string, preflight bool) []string
}

func (b *upstreamBridge) TransformRequest(c context.Context, _ *pb.TransformRequestRequest, opts ...grpc.CallOption) (*pb.TransformRequestResponse, error) {
	sent, _ := metadata.FromOutgoingContext(c)
	identity := strings.Join(sent.Get("x-iron-workload-identity"), ",")
	preflight := len(sent.Get("x-nanoclaw-tunnel-preflight")) > 0
	for _, opt := range opts {
		if header, ok := opt.(grpc.HeaderCallOption); ok {
			*header.HeaderAddr = metadata.MD{upstreamAuthHeader: b.credential(identity, preflight)}
		}
	}
	return &pb.TransformRequestResponse{Action: pb.TransformAction_TRANSFORM_ACTION_CONTINUE}, nil
}
func (b *upstreamBridge) TransformResponse(context.Context, *pb.TransformResponseRequest, ...grpc.CallOption) (*pb.TransformResponseResponse, error) {
	return &pb.TransformResponseResponse{Action: pb.TransformAction_TRANSFORM_ACTION_CONTINUE}, nil
}

func encoded(values ...string) []string {
	out := []string{}
	for _, value := range values {
		out = append(out, base64.StdEncoding.EncodeToString([]byte(value)))
	}
	return out
}

func testCA(t *testing.T, name string) (tls.Certificate, []byte) {
	t.Helper()
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: name}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, e := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if e != nil {
		t.Fatal(e)
	}
	leaf, _ := x509.ParseCertificate(der)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func leafFor(t *testing.T, ca tls.Certificate, host string) tls.Certificate {
	t.Helper()
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: host}, DNSNames: []string{host}, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, e := x509.CreateCertificate(rand.Reader, tmpl, ca.Leaf, &key.PublicKey, ca.PrivateKey)
	if e != nil {
		t.Fatal(e)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// fakeUpstream is a OneCLI-like MITM proxy: it records what each CONNECT and
// each request inside the tunnel carried, and answers with a certificate from
// signer (its own CA unless a test swaps it).
type fakeUpstream struct {
	mu        sync.Mutex
	connects  []http.Header
	inner     []http.Header
	plainHTTP int
	server    *httptest.Server
	signer    tls.Certificate
}

func (u *fakeUpstream) snapshot() (connects, inner []http.Header, plain int) {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]http.Header{}, u.connects...), append([]http.Header{}, u.inner...), u.plainHTTP
}

func newFakeUpstream(t *testing.T, signer tls.Certificate) *fakeUpstream {
	t.Helper()
	u := &fakeUpstream{signer: signer}
	u.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" {
			u.mu.Lock()
			u.plainHTTP++
			u.mu.Unlock()
			w.WriteHeader(200)
			return
		}
		u.mu.Lock()
		u.connects = append(u.connects, r.Header.Clone())
		u.mu.Unlock()
		raw, buf, e := w.(http.Hijacker).Hijack()
		if e != nil {
			return
		}
		defer raw.Close()
		buf.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
		buf.Flush()
		host, _, _ := net.SplitHostPort(r.Host)
		conn := tls.Server(raw, &tls.Config{Certificates: []tls.Certificate{leafFor(t, u.signer, host)}})
		if conn.Handshake() != nil {
			return
		}
		reader := bufio.NewReader(conn)
		for {
			inner, e := http.ReadRequest(reader)
			if e != nil {
				return
			}
			io.Copy(io.Discard, inner.Body)
			u.mu.Lock()
			u.inner = append(u.inner, inner.Header.Clone())
			u.mu.Unlock()
			if strings.EqualFold(inner.Header.Get("Upgrade"), "websocket") {
				io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
				io.Copy(conn, reader)
				return
			}
			io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
		}
	}))
	t.Cleanup(u.server.Close)
	return u
}

func upstreamGateway(t *testing.T, bridge pb.TransformServiceClient, proxy string, upstreamCA []byte, local ...string) (*gateway, error) {
	t.Helper()
	dir := t.TempDir()
	frontCA, _ := testCA(t, "front")
	cert := filepath.Join(dir, "ca.pem")
	priv := filepath.Join(dir, "ca.key")
	identity := filepath.Join(dir, "identity.key")
	upstreamCert := filepath.Join(dir, "upstream-ca.pem")
	os.WriteFile(cert, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: frontCA.Certificate[0]}), 0600)
	os.WriteFile(priv, pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(frontCA.PrivateKey.(*rsa.PrivateKey))}), 0600)
	os.WriteFile(identity, bytes.Repeat([]byte("k"), 32), 0600)
	if upstreamCA != nil {
		os.WriteFile(upstreamCert, upstreamCA, 0600)
	}
	g, e := newGateway(config{CACert: cert, CAKey: priv, IdentityKey: identity, AllowedHosts: []string{"api.example.test"}, LocalHosts: local, TimeoutMS: 2000, Upstream: &upstreamConfig{Proxy: proxy, CACert: upstreamCert}}, bridge)
	if e == nil {
		t.Cleanup(g.closeIdle)
	}
	return g, e
}

// roundTrip sends one HTTPS request in absolute form through the front's plain
// listener, as identity, with any extra request headers.
func roundTrip(g *gateway, identity string, extra ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "https://api.example.test/resource", nil)
	r.Header.Set("Proxy-Authorization", auth(g, identity))
	for i := 0; i+1 < len(extra); i += 2 {
		r.Header.Add(extra[i], extra[i+1])
	}
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	return w
}

func TestUpstreamCredentialComesFromTheBridgeAlone(t *testing.T) {
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	bridge := &upstreamBridge{credential: func(identity string, preflight bool) []string {
		return encoded("Basic " + base64.StdEncoding.EncodeToString([]byte("x:token-of-"+identity)))
	}}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
	if e != nil {
		t.Fatal(e)
	}
	// The agent adds every header it might hope reaches the upstream proxy.
	w := roundTrip(g, "session-A", "Proxy-Connection", "keep-alive", "X-Iron-Workload-Identity", "session-B", "Authorization", "Bearer agent-own")
	if w.Code != 200 || w.Body.String() != "ok" {
		t.Fatalf("status=%d body=%q", w.Code, w.Body.String())
	}
	connects, inner, plain := upstream.snapshot()
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte("x:token-of-session-A"))
	if len(connects) != 1 || len(connects[0].Values("Proxy-Authorization")) != 1 || connects[0].Get("Proxy-Authorization") != want {
		t.Fatalf("CONNECT credential: %v", connects)
	}
	if len(inner) != 1 || plain != 0 {
		t.Fatalf("inner=%d plain=%d", len(inner), plain)
	}
	// Neither the upstream credential nor the agent's own proxy identity is on the request.
	for name, values := range inner[0] {
		joined := strings.Join(values, " ")
		if strings.EqualFold(name, "Proxy-Authorization") || strings.Contains(joined, "token-of-") || strings.Contains(joined, "iw1.") || strings.HasPrefix(strings.ToLower(name), "x-iron-") {
			t.Errorf("leaked on the request: %s: %s", name, joined)
		}
	}
	if inner[0].Get("Authorization") != "Bearer agent-own" {
		t.Error("end-to-end Authorization must pass unchanged for the upstream proxy to replace")
	}
}

func TestAgentSuppliedUpstreamAuthIsNeverForwarded(t *testing.T) {
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	mapped := "Basic " + base64.StdEncoding.EncodeToString([]byte("x:mapped"))
	bridge := &upstreamBridge{credential: func(string, bool) []string { return encoded(mapped) }}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
	if e != nil {
		t.Fatal(e)
	}
	stolen := "Basic " + base64.StdEncoding.EncodeToString([]byte("x:another-agents-token"))

	// 1. As the proxy credential itself: it is not a front identity, so 407.
	r := httptest.NewRequest("GET", "https://api.example.test/resource", nil)
	r.Header.Set("Proxy-Authorization", stolen)
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	if w.Code != 407 {
		t.Fatalf("stolen token as identity: status=%d", w.Code)
	}
	// 2. Beside a valid identity: two proxy credentials are refused.
	r = httptest.NewRequest("GET", "https://api.example.test/resource", nil)
	r.Header.Add("Proxy-Authorization", auth(g, "session-A"))
	r.Header.Add("Proxy-Authorization", stolen)
	w = httptest.NewRecorder()
	g.ServeHTTP(w, r)
	if w.Code != 407 {
		t.Fatalf("second proxy credential: status=%d", w.Code)
	}
	if connects, _, _ := upstream.snapshot(); len(connects) != 0 {
		t.Fatalf("refused requests reached upstream: %v", connects)
	}
	// 3. Inside a tunnel: refused before the bridge or the upstream proxy sees it.
	conn, reader, e := tunnel(t, g, "api.example.test")
	if e != nil {
		t.Fatal(e)
	}
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(conn, "GET /resource HTTP/1.1\r\nHost: api.example.test\r\nProxy-Authorization: "+stolen+"\r\n\r\n")
	response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
	if e != nil || response.StatusCode != 403 {
		t.Fatalf("inner proxy credential: %v %v", response, e)
	}
	if connects, _, _ := upstream.snapshot(); len(connects) != 0 {
		t.Fatalf("refused tunnel request reached upstream: %v", connects)
	}
	// 4. Named in Connection as a hop header, or under the bridge's own metadata
	// name: the request goes on, with the mapped credential and none of the agent's.
	w = roundTrip(g, "session-A", "Connection", "X-Upstream-Token", "X-Upstream-Token", stolen, upstreamAuthHeader, base64.StdEncoding.EncodeToString([]byte(stolen)))
	if w.Code != 200 {
		t.Fatalf("status=%d", w.Code)
	}
	connects, inner, _ := upstream.snapshot()
	if len(connects) != 1 || connects[0].Get("Proxy-Authorization") != mapped {
		t.Fatalf("CONNECT credential: %v", connects)
	}
	if len(inner) != 1 || inner[0].Get("Proxy-Authorization") != "" || inner[0].Get("X-Upstream-Token") != "" {
		t.Fatalf("inner headers: %v", inner)
	}
}

func TestUpstreamMappingMissIsRefused(t *testing.T) {
	valid := "Basic " + base64.StdEncoding.EncodeToString([]byte("x:token"))
	cases := map[string][]string{
		"absent":        nil,
		"empty":         {""},
		"empty-decoded": encoded(""),
		"not-base64":    {"Basic x:token"},
		"two-values":    encoded(valid, valid),
		"control-chars": encoded("Basic abc\r\nX-Injected: 1"),
		"non-ascii":     encoded("Basic t\u00f6ken"),
		"oversized":     encoded("Basic " + strings.Repeat("a", 4100)),
	}
	for name, values := range cases {
		t.Run(name, func(t *testing.T) {
			upstreamCA, upstreamPEM := testCA(t, "upstream")
			upstream := newFakeUpstream(t, upstreamCA)
			g, e := upstreamGateway(t, &upstreamBridge{credential: func(string, bool) []string { return values }}, upstream.server.URL, upstreamPEM)
			if e != nil {
				t.Fatal(e)
			}
			if w := roundTrip(g, "session-A"); w.Code != 403 {
				t.Fatalf("status=%d", w.Code)
			}
			// No tokenless tunnel: nothing at all was sent to the upstream proxy.
			if connects, inner, plain := upstream.snapshot(); len(connects)+len(inner)+plain != 0 {
				t.Fatalf("upstream saw connects=%d inner=%d plain=%d", len(connects), len(inner), plain)
			}
		})
	}
}

func TestUpstreamConnectionsAreNeverSharedBetweenCredentials(t *testing.T) {
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	bridge := &upstreamBridge{credential: func(identity string, _ bool) []string { return encoded("Basic " + identity) }}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
	if e != nil {
		t.Fatal(e)
	}
	for _, identity := range []string{"session-A", "session-B", "session-A", "session-B"} {
		if w := roundTrip(g, identity); w.Code != 200 {
			t.Fatalf("%s status=%d", identity, w.Code)
		}
	}
	connects, inner, _ := upstream.snapshot()
	// Same host for both agents: each has its own tunnel, reused only by itself.
	if len(inner) != 4 || len(connects) != 2 || connects[0].Get("Proxy-Authorization") != "Basic session-A" || connects[1].Get("Proxy-Authorization") != "Basic session-B" {
		t.Fatalf("connects=%v inner=%d", connects, len(inner))
	}
}

func TestUpstreamTrustsTheUpstreamCAAndNotTheFrontCA(t *testing.T) {
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	bridge := &upstreamBridge{credential: func(string, bool) []string { return encoded("Basic ok") }}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
	if e != nil {
		t.Fatal(e)
	}
	if w := roundTrip(g, "session-A"); w.Code != 200 {
		t.Fatalf("upstream CA not trusted: status=%d", w.Code)
	}
	// An upstream that answers with a certificate from the front's own CA (which
	// Iron mode trusts) or from an unknown CA is not trusted here. Nor is a public
	// certificate: the pool holds the upstream CA alone, so a raw tunnel to the
	// real origin (what OneCLI serves without a token) can never be completed.
	only := x509.NewCertPool()
	only.AppendCertsFromPEM(upstreamPEM)
	if !g.pools.build("Basic x").transport.TLSClientConfig.RootCAs.Equal(only) {
		t.Fatal("upstream trust is not the upstream CA alone")
	}
	for name, signer := range map[string]tls.Certificate{"front CA": g.ca, "unknown CA": func() tls.Certificate { ca, _ := testCA(t, "other"); return ca }()} {
		g.closeIdle()
		upstream.mu.Lock()
		upstream.signer = signer
		upstream.inner = nil
		upstream.mu.Unlock()
		if w := roundTrip(g, "session-A"); w.Code != 502 {
			t.Fatalf("%s: status=%d", name, w.Code)
		}
		if _, inner, _ := upstream.snapshot(); len(inner) != 0 {
			t.Fatalf("%s: a request was sent over an untrusted connection", name)
		}
	}
}

func TestUpstreamConfigurationIsValidated(t *testing.T) {
	_, upstreamPEM := testCA(t, "upstream")
	bridge := &upstreamBridge{credential: func(string, bool) []string { return nil }}
	// A named, non-loopback proxy on the network is what this mode is for.
	for _, proxy := range []string{"http://onecli:10255", "http://onecli:10255/", "http://10.0.0.5:10255", "http://gateway.internal.example:3128"} {
		if _, e := upstreamGateway(t, bridge, proxy, upstreamPEM); e != nil {
			t.Errorf("%s refused: %v", proxy, e)
		}
	}
	// Credentials never come from configuration, and the address is exact.
	for _, proxy := range []string{"", "onecli:10255", "http://onecli", "https://onecli:10255", "http://x:token@onecli:10255", "http://onecli:10255/path", "http://onecli:10255?x=1", "socks5://onecli:1080"} {
		if _, e := upstreamGateway(t, bridge, proxy, upstreamPEM); e == nil {
			t.Errorf("%q accepted", proxy)
		}
	}
	if _, e := upstreamGateway(t, bridge, "http://onecli:10255", nil); e == nil {
		t.Error("missing upstream CA accepted")
	}
	if _, e := upstreamGateway(t, bridge, "http://onecli:10255", []byte("not a certificate")); e == nil {
		t.Error("invalid upstream CA accepted")
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "x")
	os.WriteFile(file, upstreamPEM, 0600)
	if _, e := newGateway(config{Backend: "http://127.0.0.1:18080", CACert: file, CAKey: file, IdentityKey: file, TimeoutMS: 2000, Upstream: &upstreamConfig{Proxy: "http://onecli:10255", CACert: file}}, bridge); e == nil {
		t.Error("backend together with upstream accepted")
	}
}

func TestUpstreamModeForwardsHTTPSOnly(t *testing.T) {
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	asked := 0
	bridge := &upstreamBridge{credential: func(string, bool) []string { asked++; return encoded("Basic ok") }}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
	if e != nil {
		t.Fatal(e)
	}
	// Plain HTTP would put the credential on a request line; the local model
	// route of Iron mode is closed too.
	for _, target := range []string{"http://api.example.test/resource", "http://host.docker.internal:11434/v1/models"} {
		r := httptest.NewRequest("GET", target, nil)
		r.Header.Set("Proxy-Authorization", auth(g, "session-A"))
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("%s status=%d", target, w.Code)
		}
	}
	if connects, inner, plain := upstream.snapshot(); asked != 0 || len(connects)+len(inner)+plain != 0 {
		t.Fatalf("asked=%d connects=%d inner=%d plain=%d", asked, len(connects), len(inner), plain)
	}
}

func TestUpstreamPreflightNeedsNoCredentialAndAsksForNoSummary(t *testing.T) {
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	var mu sync.Mutex
	var preflights, requests int
	bridge := &upstreamBridge{credential: func(_ string, preflight bool) []string {
		mu.Lock()
		defer mu.Unlock()
		if preflight {
			preflights++
			return nil // the real bridge names the credential only on a decided request
		}
		requests++
		return encoded("Basic ok")
	}}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
	if e != nil {
		t.Fatal(e)
	}
	conn, reader, e := tunnel(t, g, "api.example.test")
	if e != nil {
		t.Fatal(e)
	}
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	// No summary helper is configured, and a body is present: still forwarded.
	io.WriteString(conn, "POST /resource HTTP/1.1\r\nHost: api.example.test\r\nContent-Length: 4\r\n\r\nbody")
	response, e := http.ReadResponse(reader, &http.Request{Method: "POST"})
	if e != nil || response.StatusCode != 200 {
		t.Fatalf("%v %v", response, e)
	}
	if preflights != 1 || requests != 1 {
		t.Fatalf("preflights=%d requests=%d", preflights, requests)
	}
}

func TestUpstreamWebsocketUsesTheCredentialAndIsDuplex(t *testing.T) {
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	bridge := &upstreamBridge{credential: func(string, bool) []string { return encoded("Basic ws") }}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM)
	if e != nil {
		t.Fatal(e)
	}
	conn, reader, e := tunnel(t, g, "api.example.test")
	if e != nil {
		t.Fatal(e)
	}
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(conn, "GET /socket HTTP/1.1\r\nHost: api.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
	if e != nil || response.StatusCode != 101 {
		t.Fatalf("%v %v", response, e)
	}
	payload := []byte{0x81, 0x04, 'p', 'i', 'n', 'g'}
	conn.Write(payload)
	got := make([]byte, len(payload))
	if _, e = io.ReadFull(reader, got); e != nil || !bytes.Equal(got, payload) {
		t.Fatalf("duplex: %q %v", got, e)
	}
	if connects, _, _ := upstream.snapshot(); len(connects) != 1 || connects[0].Get("Proxy-Authorization") != "Basic ws" {
		t.Fatalf("connects=%v", connects)
	}
}

// upstreamFixture is an upstream-mode front with a bridge that approves and
// counts, and a OneCLI-like upstream that records what reached it.
func upstreamFixture(t *testing.T, local ...string) (*gateway, *fakeUpstream, *atomic.Int32) {
	t.Helper()
	upstreamCA, upstreamPEM := testCA(t, "upstream")
	upstream := newFakeUpstream(t, upstreamCA)
	asked := &atomic.Int32{}
	bridge := &upstreamBridge{credential: func(string, bool) []string { asked.Add(1); return encoded("Basic ok") }}
	g, e := upstreamGateway(t, bridge, upstream.server.URL, upstreamPEM, local...)
	if e != nil {
		t.Fatal(e)
	}
	return g, upstream, asked
}

// rawFront writes one raw request to the front's plain listener and returns the status.
func rawFront(t *testing.T, g *gateway, request string) int {
	t.Helper()
	front := httptest.NewServer(g)
	t.Cleanup(front.Close)
	raw, e := net.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
	if e != nil {
		t.Fatal(e)
	}
	defer raw.Close()
	raw.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(raw, request)
	response, e := http.ReadResponse(bufio.NewReader(raw), &http.Request{Method: "GET"})
	if e != nil {
		t.Fatal(e)
	}
	return response.StatusCode
}

func nothingReachedUpstream(t *testing.T, upstream *fakeUpstream) {
	t.Helper()
	if connects, inner, plain := upstream.snapshot(); len(connects)+len(inner)+plain != 0 {
		t.Fatalf("upstream saw connects=%d inner=%d plain=%d", len(connects), len(inner), plain)
	}
}

func TestUpstreamRefusesLowercaseConnect(t *testing.T) {
	g, upstream, asked := upstreamFixture(t)
	identity := auth(g, "session-A")
	for _, line := range []string{
		"connect api.example.test:443 HTTP/1.1\r\nHost: api.example.test:443\r\n",
		"Connect api.example.test:443 HTTP/1.1\r\nHost: api.example.test:443\r\n",
		"connect https://api.example.test/resource HTTP/1.1\r\nHost: api.example.test\r\n",
	} {
		if status := rawFront(t, g, line+"Proxy-Authorization: "+identity+"\r\n\r\n"); status != 403 && status != 400 {
			t.Errorf("%q: status %d", strings.SplitN(line, "\r\n", 2)[0], status)
		}
	}
	// Inside a tunnel, a lowercase connect is not a second preflight.
	conn, reader, e := tunnel(t, g, "api.example.test")
	if e != nil {
		t.Fatal(e)
	}
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(conn, "connect api.example.test:443 HTTP/1.1\r\nHost: api.example.test:443\r\n\r\n")
	if response, e := http.ReadResponse(reader, &http.Request{Method: "GET"}); e == nil && response.StatusCode == 200 {
		t.Fatal("lowercase connect inside a tunnel was served")
	}
	if asked.Load() != 1 { // the outer CONNECT's own preflight only
		t.Fatalf("bridge asked %d times", asked.Load())
	}
	nothingReachedUpstream(t, upstream)
}

func TestUpstreamRefusesMethodsThatAreNotUppercase(t *testing.T) {
	g, upstream, asked := upstreamFixture(t)
	identity := auth(g, "session-A")
	for _, method := range []string{"get", "Get", "gEt", "post", "G3T", "GET_"} {
		if status := rawFront(t, g, method+" https://api.example.test/resource HTTP/1.1\r\nHost: api.example.test\r\nProxy-Authorization: "+identity+"\r\n\r\n"); status != 403 && status != 400 {
			t.Errorf("absolute %s: status %d", method, status)
		}
		conn, reader, e := tunnel(t, g, "api.example.test")
		if e != nil {
			t.Fatal(e)
		}
		conn.SetDeadline(time.Now().Add(3 * time.Second))
		io.WriteString(conn, method+" /resource HTTP/1.1\r\nHost: api.example.test\r\n\r\n")
		if response, e := http.ReadResponse(reader, &http.Request{Method: "GET"}); e == nil && response.StatusCode != 403 && response.StatusCode != 400 {
			t.Errorf("tunneled %s: status %d", method, response.StatusCode)
		}
	}
	// Only the tunnels' own preflights reached the bridge.
	if asked.Load() != 6 {
		t.Fatalf("bridge asked %d times", asked.Load())
	}
	nothingReachedUpstream(t, upstream)
}

func TestUpstreamRefusesTrailingDotNames(t *testing.T) {
	g, upstream, asked := upstreamFixture(t, "relay.home.lan")
	identity := auth(g, "session-A")
	for _, authority := range []string{"api.example.test.:443", "relay.home.lan.:443", "docs.unlisted.test.:443", "docs.unlisted.test..:443"} {
		if status := rawFront(t, g, "CONNECT "+authority+" HTTP/1.1\r\nHost: "+authority+"\r\nProxy-Authorization: "+identity+"\r\n\r\n"); status != 403 {
			t.Errorf("CONNECT %s: status %d", authority, status)
		}
	}
	if status := rawFront(t, g, "GET https://api.example.test./resource HTTP/1.1\r\nHost: api.example.test.\r\nProxy-Authorization: "+identity+"\r\n\r\n"); status != 403 {
		t.Errorf("absolute form: status %d", status)
	}
	conn, reader, e := tunnel(t, g, "api.example.test")
	if e != nil {
		t.Fatal(e)
	}
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(conn, "GET /resource HTTP/1.1\r\nHost: api.example.test.\r\n\r\n")
	if response, e := http.ReadResponse(reader, &http.Request{Method: "GET"}); e != nil || response.StatusCode != 403 {
		t.Fatalf("tunneled trailing dot: %v %v", response, e)
	}
	if asked.Load() != 1 {
		t.Fatalf("bridge asked %d times", asked.Load())
	}
	nothingReachedUpstream(t, upstream)
}

// L2 (fork): local names are exact, and cover 443 unless an entry names a port.
func TestLocalHostsAreExactAndPortBound(t *testing.T) {
	for _, bad := range []string{"*.home.lan", "*", "relay.*.lan", "relay.home.lan:0", "relay.home.lan:70000", "https://relay.home.lan", "relay.home.lan/x", "192.168.1.5", "intranet", "relay.home.lan.", ""} {
		if _, e := localHosts([]string{bad}); e == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	got, e := localHosts([]string{"Relay.Home.Lan", "ha.home.lan:8123"})
	if e != nil || len(got) != 2 || !got["relay.home.lan:443"] || !got["ha.home.lan:8123"] {
		t.Fatalf("%v %v", got, e)
	}
	g, upstream, _ := upstreamFixture(t, "relay.home.lan", "ha.home.lan:8123")
	// Listed local names are never looked up: they resolve to private addresses on purpose.
	lookups := resolveTo(g, map[string][]string{"relay.home.lan": {"172.20.0.5"}, "ha.home.lan": {"172.20.0.6"}})
	if status, _, _ := connectTo(t, g, "relay.home.lan:443"); status != 200 {
		t.Fatalf("relay.home.lan:443 status %d", status)
	}
	if status, _, _ := connectTo(t, g, "ha.home.lan:8123"); status != 200 {
		t.Fatalf("ha.home.lan:8123 status %d", status)
	}
	for _, authority := range []string{"relay.home.lan:8443", "relay.home.lan:80", "ha.home.lan:8124"} {
		if status, _, _ := connectTo(t, g, authority); status != 403 {
			t.Errorf("%s: status %d", authority, status)
		}
	}
	if lookups.Load() != 0 {
		t.Fatalf("local names were looked up %d times", lookups.Load())
	}
	nothingReachedUpstream(t, upstream)
	// An entry with a port does not cover 443: there the name is unlisted, so
	// once approved it is looked up, and its private address is refused.
	status, conn, reader := connectTo(t, g, "ha.home.lan:443")
	if status != 200 {
		t.Fatalf("ha.home.lan:443 CONNECT status %d", status)
	}
	io.WriteString(conn, "GET / HTTP/1.1\r\nHost: ha.home.lan\r\n\r\n")
	if response, e := http.ReadResponse(reader, &http.Request{Method: "GET"}); e != nil || response.StatusCode != 403 {
		t.Fatalf("ha.home.lan:443 request: %v %v", response, e)
	}
	if lookups.Load() != 1 {
		t.Fatalf("lookups = %d", lookups.Load())
	}
	nothingReachedUpstream(t, upstream)
	// The configuration refuses a wildcard outright, and the front does not start.
	_, upstreamPEM := testCA(t, "upstream")
	for _, bad := range []string{"*.home.lan", "relay.home.lan:99999"} {
		if _, e := upstreamGateway(t, &upstreamBridge{}, "http://onecli:10255", upstreamPEM, "relay.home.lan", bad); e == nil {
			t.Errorf("%q accepted by the configuration", bad)
		}
	}
}

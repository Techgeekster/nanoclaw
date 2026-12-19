// NanoClaw's approval boundary. The credential injector behind it is unmodified:
// stock Iron on loopback, or (fork, "upstream" in the configuration) a OneCLI
// gateway reached over a network the agents are not on.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	pb "github.com/ironsh/iron-proxy/gen/transform/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
)

type config struct {
	Listen       string   `json:"listen"`
	Backend      string   `json:"backend"`
	CACert       string   `json:"ca_cert"`
	CAKey        string   `json:"ca_key"`
	IdentityKey  string   `json:"identity_key"`
	AllowedHosts []string `json:"allowed_hosts"`
	// Fork: exact names (host, or host:port) exempt from the private-address
	// check, for the LAN relay's names. No wildcards. An entry without a port
	// covers 443 alone; any other port must be written out.
	LocalHosts     []string `json:"local_hosts"`
	ApprovalTarget string   `json:"approval_target"`
	ApprovalCert   string   `json:"approval_cert"`
	ApprovalKey    string   `json:"approval_key"`
	SummaryCommand string   `json:"summary_command"`
	TimeoutMS      int      `json:"timeout_ms"`
	// Fork: forward to another credential proxy over the network instead of
	// stock Iron on loopback. Exclusive with Backend; Iron is then never started.
	Upstream *upstreamConfig `json:"upstream"`
}

// upstreamConfig names the upstream credential proxy (OneCLI's gateway). It
// holds no credential: NanoClaw returns each agent's upstream Proxy-Authorization
// with the approval of one request (upstreamAuthHeader), so nothing the agent
// sends, and nothing on disk here, selects the upstream identity.
type upstreamConfig struct {
	// http://host:port, no credentials. Must be unreachable from agent networks:
	// OneCLI 1.45 serves a request with no token as a raw, uninspected tunnel.
	Proxy string `json:"proxy"`
	// PEM bundle of the upstream proxy's own MITM CA: the only trust for upstream
	// TLS. Neither the system roots nor the front's CA are trusted upstream.
	CACert string `json:"ca_cert"`
}

// upstreamAuthHeader is gRPC response metadata set by NanoClaw's bridge on an
// approved request: base64 of the exact Proxy-Authorization value to present
// upstream for this agent. Opaque here, so any token format or scheme works.
const upstreamAuthHeader = "x-nanoclaw-upstream-proxy-authorization"

// upstreamBrowserAuthHeader (fork, FORK-README "Browser identity") is the same
// for the agent's browser identity: a second upstream identity that holds no
// credentials, so the upstream proxy injects nothing into a browser's requests.
// A browser's page sends its own public keys (a Supabase anon apikey); the
// upstream proxy would overwrite them with the agent's stored secret.
const upstreamBrowserAuthHeader = "x-nanoclaw-upstream-browser-proxy-authorization"

// upstreamCredentials are the two upstream identities the bridge returns with
// an approval: the agent's own, and its browser identity ("" when absent).
type upstreamCredentials struct {
	main, browser string
}

// browserRequest reports whether a request came from a web browser's page.
// Chromium and Firefox put Fetch Metadata on every HTTPS request: Sec-Fetch-Site
// and Sec-Fetch-Dest are the two that only browsers send (Node's built-in fetch
// and WebSocket, undici, send Sec-Fetch-Mode alone, so that one does not count).
// A browser's WebSocket handshake may carry no Fetch Metadata, but always an
// Origin, which CLI WebSocket clients (Codex, Node, Bun, curl) do not send.
// Header names are case-insensitive; any value counts. A client can only use
// this to choose the identity with fewer credentials, never more.
func browserRequest(h http.Header) bool {
	for _, name := range []string{"Sec-Fetch-Site", "Sec-Fetch-Dest"} {
		if _, ok := h[name]; ok {
			return true
		}
	}
	if _, ok := h["Origin"]; ok {
		for _, value := range h.Values("Upgrade") {
			if strings.EqualFold(strings.TrimSpace(value), "websocket") {
				return true
			}
		}
	}
	return false
}

// upstreamCredential picks the upstream identity for one request. A browser
// request goes with the browser identity alone, model hosts included, and
// never falls back to the agent's own: "" (refused) when there is none.
func upstreamCredential(h http.Header, creds upstreamCredentials) (credential string, browser bool) {
	if browserRequest(h) {
		return creds.browser, true
	}
	return creds.main, false
}

type gateway struct {
	cfg       config
	ca        tls.Certificate
	signer    *rsa.PrivateKey
	key       []byte
	bridge    pb.TransformServiceClient
	transport *http.Transport
	// Stock Iron turns a backend tunnel into a raw relay for every upgrade
	// request, whatever the origin answers. A pooled connection that carried a
	// rejected upgrade would bypass Iron's transforms for every later request
	// (the Codex CLI got unaudited 401s until the origin dropped it), so upgrades
	// use connections that are never reused.
	upgrades *http.Transport
	// resolve looks up an unlisted host before it is put to NanoClaw (fork).
	resolve func(ctx context.Context, host string) ([]netip.Addr, error)
	// pools is set instead of transport and upgrades in upstream mode (fork).
	pools *upstreamPools
	// local holds the normalized host:port entries of LocalHosts (fork).
	local map[string]bool
}

// localHostEntry matches one local_hosts entry: a lower-case DNS name of at
// least two labels, optionally with a port. No wildcard, IP literal or path.
var localHostEntry = regexp.MustCompile(`^((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?::([0-9]{1,5}))?$`)

// localHosts normalizes local_hosts to host:port keys, refusing any entry that
// is not an exact name: a wildcard would exempt a whole zone from the
// private-address check.
func localHosts(entries []string) (map[string]bool, error) {
	out := map[string]bool{}
	for _, raw := range entries {
		entry := strings.ToLower(strings.TrimSpace(raw))
		match := localHostEntry.FindStringSubmatch(entry)
		if match == nil || net.ParseIP(match[1]) != nil {
			return nil, fmt.Errorf("invalid local host %q: use an exact name, optionally with a port", raw)
		}
		port := match[2]
		if port == "" {
			port = "443"
		}
		if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
			return nil, fmt.Errorf("invalid local host %q: port out of range", raw)
		}
		out[net.JoinHostPort(match[1], port)] = true
	}
	return out, nil
}

// upstreamPools keeps one pair of transports per upstream credential. The
// upstream proxy knows an agent only by the Proxy-Authorization on CONNECT, so a
// pooled tunnel opened for one agent must never carry another agent's request:
// connections are shared only between requests that present the same credential.
type upstreamPools struct {
	mu      sync.Mutex
	entries map[[sha256.Size]byte]*upstreamPool
	build   func(proxyAuthorization string) *upstreamPool
}

type upstreamPool struct {
	transport, upgrades *http.Transport
	used                time.Time
}

const (
	upstreamPoolIdle = 10 * time.Minute
	upstreamPoolMax  = 256
)

// validUpstreamAuth accepts one printable-ASCII header value of bounded size.
func validUpstreamAuth(value string) bool {
	if value == "" || len(value) > 4096 {
		return false
	}
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] > 0x7e {
			return false
		}
	}
	return true
}

func (p *upstreamPools) get(proxyAuthorization string) (*upstreamPool, error) {
	if !validUpstreamAuth(proxyAuthorization) {
		return nil, errors.New("no upstream credential for this agent")
	}
	key := sha256.Sum256([]byte(proxyAuthorization))
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	entry := p.entries[key]
	if entry == nil {
		entry = p.build(proxyAuthorization)
		p.entries[key] = entry
	}
	entry.used = now
	for other, candidate := range p.entries {
		if other != key && (now.Sub(candidate.used) > upstreamPoolIdle || len(p.entries) > upstreamPoolMax) {
			candidate.close()
			delete(p.entries, other)
		}
	}
	return entry, nil
}

func (p *upstreamPool) close() {
	p.transport.CloseIdleConnections()
	p.upgrades.CloseIdleConnections()
}

func (p *upstreamPools) closeIdle() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, entry := range p.entries {
		entry.close()
	}
}

// closeIdle closes pooled upstream connections in either mode.
func (g *gateway) closeIdle() {
	if g.pools != nil {
		g.pools.closeIdle()
		return
	}
	g.transport.CloseIdleConnections()
	g.upgrades.CloseIdleConnections()
}

// upstreamProxy validates the upstream proxy address: plain HTTP to a named
// host and port, with no credentials, path or query of its own.
func upstreamProxy(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.Hostname() == "" || u.Port() == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("upstream proxy must be http://host:port without credentials")
	}
	return u, nil
}

func newGateway(cfg config, bridge pb.TransformServiceClient) (*gateway, error) {
	ca, err := tls.LoadX509KeyPair(cfg.CACert, cfg.CAKey)
	if err != nil {
		return nil, err
	}
	ca.Leaf, err = x509.ParseCertificate(ca.Certificate[0])
	if err != nil {
		return nil, err
	}
	key, err := os.ReadFile(cfg.IdentityKey)
	if err != nil {
		return nil, err
	}
	if len(key) < 32 {
		return nil, errors.New("identity key too short")
	}
	signer, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, err
	}
	if cfg.TimeoutMS <= 0 || cfg.TimeoutMS > 300000 {
		return nil, errors.New("invalid approval timeout")
	}
	local, err := localHosts(cfg.LocalHosts)
	if err != nil {
		return nil, err
	}
	roots, err := x509.SystemCertPool()
	if err != nil {
		roots = x509.NewCertPool()
	}
	resolve := func(ctx context.Context, host string) ([]netip.Addr, error) {
		return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	}
	if cfg.Upstream != nil {
		if cfg.Backend != "" {
			return nil, errors.New("backend and upstream are exclusive")
		}
		proxy, err := upstreamProxy(cfg.Upstream.Proxy)
		if err != nil {
			return nil, err
		}
		upstreamCA, err := os.ReadFile(cfg.Upstream.CACert)
		if err != nil {
			return nil, err
		}
		// Only the upstream proxy's CA, not the system roots: OneCLI intercepts
		// every request that carries an agent token, so each upstream certificate
		// is signed by its CA. A raw, tokenless tunnel would show the origin's
		// public certificate instead, and fails here.
		roots = x509.NewCertPool()
		if !roots.AppendCertsFromPEM(upstreamCA) {
			return nil, errors.New("invalid upstream CA")
		}
		pools := &upstreamPools{entries: map[[sha256.Size]byte]*upstreamPool{}, build: func(proxyAuthorization string) *upstreamPool {
			// The credential rides only on CONNECT to the upstream proxy, never
			// on a request: forward refuses plain HTTP in this mode.
			transport := &http.Transport{Proxy: http.ProxyURL(proxy), ProxyConnectHeader: http.Header{"Proxy-Authorization": []string{proxyAuthorization}}, TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}, ForceAttemptHTTP2: false, DisableCompression: true, ResponseHeaderTimeout: 5 * time.Minute, MaxIdleConns: 32, IdleConnTimeout: 90 * time.Second}
			upgrades := transport.Clone()
			upgrades.DisableKeepAlives = true
			return &upstreamPool{transport: transport, upgrades: upgrades}
		}}
		return &gateway{cfg: cfg, ca: ca, signer: signer, key: key, bridge: bridge, pools: pools, resolve: resolve, local: local}, nil
	}
	backend, err := url.Parse(cfg.Backend)
	if err != nil {
		return nil, err
	}
	// Backend must be inaccessible from agent networks, even after managed reloads.
	if backend.Scheme != "http" || backend.Hostname() != "127.0.0.1" || backend.Port() == "" {
		return nil, errors.New("backend must be a loopback HTTP proxy")
	}
	certPEM, err := os.ReadFile(cfg.CACert)
	if err != nil {
		return nil, err
	}
	if !roots.AppendCertsFromPEM(certPEM) {
		return nil, errors.New("invalid CA")
	}
	// DisableCompression: the front never negotiates gzip on the client's behalf.
	// Go's transparent decompression would strip Content-Length, and the tunnel
	// then writes a body no client can delimit (the Codex CLI's reqwest hung there).
	transport := &http.Transport{Proxy: http.ProxyURL(backend), TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}, ForceAttemptHTTP2: false, DisableCompression: true, ResponseHeaderTimeout: 5 * time.Minute, MaxIdleConns: 100, IdleConnTimeout: 90 * time.Second}
	upgrades := transport.Clone()
	upgrades.DisableKeepAlives = true
	return &gateway{cfg: cfg, ca: ca, signer: signer, key: key, bridge: bridge, transport: transport, upgrades: upgrades, resolve: resolve, local: local}, nil
}

func (g *gateway) identity(r *http.Request) (string, error) {
	values := r.Header.Values("Proxy-Authorization")
	if len(values) != 1 {
		return "", errors.New("one proxy identity required")
	}
	scheme, encoded, ok := strings.Cut(values[0], " ")
	if !ok || !strings.EqualFold(scheme, "Basic") {
		return "", errors.New("invalid authentication")
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", err
	}
	user, token, ok := strings.Cut(string(raw), ":")
	if !ok || user != "workload" || len(token) > 8192 {
		return "", errors.New("invalid identity")
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != "iw1" {
		return "", errors.New("invalid token")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, g.key)
	mac.Write([]byte(parts[0] + "." + parts[1]))
	if !hmac.Equal(signature, mac.Sum(nil)) {
		return "", errors.New("invalid signature")
	}
	identity, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || len(identity) == 0 || len(identity) > 512 || strings.IndexFunc(string(identity), func(c rune) bool { return c < 32 || c == 127 }) >= 0 {
		return "", errors.New("invalid identity")
	}
	return string(identity), nil
}

func authority(raw, scheme string) (string, error) {
	if strings.ContainsAny(raw, "/@?#\\ \t\r\n") {
		return "", errors.New("invalid authority")
	}
	u, err := url.Parse(scheme + "://" + raw)
	// A trailing dot names the same host to DNS but not to the allowlist or the
	// per-agent rules ("evil.com." is not "evil.com"), so it is refused.
	if err != nil || u.Hostname() == "" || strings.HasSuffix(u.Hostname(), ".") {
		return "", errors.New("invalid authority")
	}
	port := u.Port()
	if port == "" {
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return net.JoinHostPort(strings.ToLower(u.Hostname()), port), nil
}

// Fork (FORK-README "Multi-account Google through Iron"): Iron replaces the
// placeholder `nc-google-<slug>` in Authorization with that Google account's
// access token. NanoClaw must know which account a request uses, so the front
// reports it; any other shape that mentions the placeholder is refused.
var googleAccountPlaceholder = regexp.MustCompile(`^Bearer nc-google-([a-z0-9-]{1,32})$`)

func mentionsPlaceholder(value string) bool {
	if strings.Contains(strings.ToLower(value), "nc-google-") {
		return true
	}
	// Iron decodes Basic credentials before replacing, so look inside them too.
	if len(value) > 6 && strings.EqualFold(value[:6], "basic ") {
		if decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(value[6:])); err == nil {
			return strings.Contains(strings.ToLower(string(decoded)), "nc-google-")
		}
	}
	return false
}

// credentialAccount returns "google:<slug>" for one exact placeholder header,
// "" when no Authorization value mentions a placeholder, and an error otherwise.
func credentialAccount(h http.Header) (string, error) {
	values := h.Values("Authorization")
	mentioned := false
	for _, value := range values {
		if mentionsPlaceholder(value) {
			mentioned = true
		}
	}
	if !mentioned {
		return "", nil
	}
	if len(values) != 1 {
		return "", errors.New("account placeholder with more than one Authorization header")
	}
	match := googleAccountPlaceholder.FindStringSubmatch(values[0])
	if match == nil {
		return "", errors.New("malformed account placeholder")
	}
	return "google:" + match[1], nil
}

// unlistedCandidate says whether a host that is not on the allowlist may still
// be put to NanoClaw for a decision (fork: per-agent network permissions). The
// local model host, IP literals and single-label names never are, and callers
// also require HTTPS on port 443: those stay refused outright.
func unlistedCandidate(host string) bool {
	host = strings.ToLower(host)
	return host != localModelHost && net.ParseIP(host) == nil && strings.Contains(host, ".")
}

// listing is front-produced gRPC metadata, never copied from the client's
// request: "unlisted" lets NanoClaw hold such a host to the agent's own list,
// research mode or a human card, and never to its automatic shortcuts.
func listing(unlisted bool) string {
	if unlisted {
		return "unlisted"
	}
	return "listed"
}

// Ranges netip has no predicate for: CGNAT, "this network", benchmarking,
// reserved class E (with broadcast), and the IPv6 forms that carry an IPv4
// address a gateway may translate back (IPv4-compatible, NAT64, 6to4, Teredo).
var nonPublicPrefixes = func() []netip.Prefix {
	var out []netip.Prefix
	for _, cidr := range []string{"100.64.0.0/10", "0.0.0.0/8", "198.18.0.0/15", "240.0.0.0/4", "::/96", "64:ff9b::/96", "2002::/16", "2001::/32"} {
		out = append(out, netip.MustParsePrefix(cidr))
	}
	return out
}()

// nonPublic covers loopback, link-local, private (10/8, 172.16/12, 192.168/16,
// fc00::/7), unspecified and multicast addresses, plus nonPublicPrefixes.
func nonPublic(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsValid() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsInterfaceLocalMulticast() || addr.IsMulticast() || addr.IsPrivate() || addr.IsUnspecified() {
		return true
	}
	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// publicOnly resolves an unlisted host and accepts it only when it resolves and
// every address is public (fork). Listed hosts never come here: LAN relay names
// resolve to Docker's 172.x addresses on purpose. It runs only after NanoClaw
// approved the request, so a name nobody approved is never looked up (no DNS
// channel out of the agents' network). Defense in depth only: the backend
// resolves again at dial time (Iron applies its deny list there; OneCLI has none).
func (g *gateway) publicOnly(ctx context.Context, host string) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := g.resolve(ctx, host)
	if err != nil || len(addrs) == 0 {
		return false
	}
	for _, addr := range addrs {
		if nonPublic(addr) {
			return false
		}
	}
	return true
}

// listed says whether target (host:port, normalized) skips the unlisted rules:
// an allowed host on any port, or a local host on the port its entry names.
func (g *gateway) listed(target string) bool {
	host, _, err := net.SplitHostPort(target)
	if err != nil {
		return false
	}
	return g.allowed(host) || g.local[target]
}

func (g *gateway) allowed(host string) bool {
	host = strings.ToLower(host)
	// The local model host is reachable only by the plain-HTTP rule in forward,
	// whatever an allow entry says, so HTTPS and CONNECT to it stay closed.
	if host == localModelHost {
		return false
	}
	for _, pattern := range g.cfg.AllowedHosts {
		pattern = strings.ToLower(pattern)
		if host == pattern {
			return true
		}
		if strings.HasPrefix(pattern, "*.") && strings.HasSuffix(host, pattern[1:]) && host != pattern[2:] {
			return true
		}
	}
	return false
}

// Inference routes only: model servers also put admin routes under /v1, and
// approval cannot tell them apart.
var openAIRoutes = map[string]string{"/v1/models": "GET", "/v1/chat/completions": "POST", "/v1/completions": "POST", "/v1/embeddings": "POST", "/v1/responses": "POST"}

// openAIRequest accepts a clean path with no encoded separators, so no dot-segment
// or %2F form can reach another route after the server normalizes it.
func openAIRequest(r *http.Request) bool {
	p := r.URL.Path
	clean := path.Clean(p)
	if r.URL.RawPath != "" || strings.ContainsAny(p, "\\%") || (clean != p && clean+"/" != p) {
		return false
	}
	if strings.HasPrefix(clean, "/v1/models/") && !strings.Contains(clean[len("/v1/models/"):], "/") {
		return r.Method == "GET"
	}
	method, ok := openAIRoutes[clean]
	return ok && r.Method == method
}

// localModelHost is Docker's name for the machine running the containers. Plain
// HTTP to it carries no key; the approval bridge decides which port is the model.
const localModelHost = "host.docker.internal"

func safeRequest(r *http.Request) *pb.HttpRequest {
	u := *r.URL
	u.RawQuery = ""
	u.ForceQuery = false
	u.Fragment = ""
	u.User = nil
	return &pb.HttpRequest{Method: r.Method, Url: u.String(), Host: r.URL.Host}
}

// forwardable is the only method shape the front sends on. Methods are
// case-sensitive, and the bridge reads the method to tell a request from the
// tunnel preflight, so "connect", "Connect" or any other odd token never passes.
var forwardable = regexp.MustCompile(`^[A-Z]{1,16}$`)

// approve asks NanoClaw. preflight is true only for the CONNECT that opens a
// tunnel (from connect, never from a request the client wrote inside one); the
// front says so itself in metadata, so the bridge need not trust the method.
// The second result is the agent's upstream Proxy-Authorization (upstream mode):
// set only on an approved request, and only from the bridge's own reply.
func (g *gateway) approve(ctx context.Context, r *http.Request, identity string, unlisted bool, account string, preflight bool) (bool, upstreamCredentials, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(g.cfg.TimeoutMS)*time.Millisecond)
	defer cancel()
	ctx = metadata.AppendToOutgoingContext(ctx, "x-iron-workload-identity", identity, "x-iron-host-listing", listing(unlisted))
	if account != "" {
		ctx = metadata.AppendToOutgoingContext(ctx, "x-nanoclaw-credential-account", account)
	}
	if preflight {
		ctx = metadata.AppendToOutgoingContext(ctx, "x-nanoclaw-tunnel-preflight", "1")
	} else if g.pools != nil && g.cfg.SummaryCommand == "" {
		// Upstream mode asks about network access only; the upstream proxy keeps
		// its own credential approvals, so no request body is read for a summary.
		ctx = metadata.AppendToOutgoingContext(ctx, "x-iron-request-payload", requestPayload(r))
	} else {
		summary, err := g.summarize(ctx, r)
		if err != nil {
			return false, upstreamCredentials{}, err
		}
		ctx = metadata.AppendToOutgoingContext(ctx, "x-iron-approval-summary", base64.StdEncoding.EncodeToString(summary), "x-iron-request-payload", requestPayload(r))
	}
	var header metadata.MD
	reply, err := g.bridge.TransformRequest(ctx, &pb.TransformRequestRequest{Request: safeRequest(r)}, grpc.Header(&header))
	// No custom responses or request mutations are accepted from the decision service.
	if err != nil || reply == nil || reply.Action != pb.TransformAction_TRANSFORM_ACTION_CONTINUE || reply.Response != nil || reply.ModifiedRequest != nil {
		return false, upstreamCredentials{}, err
	}
	return true, upstreamCredentials{main: upstreamAuth(header, upstreamAuthHeader), browser: upstreamAuth(header, upstreamBrowserAuthHeader)}, nil
}

// upstreamAuth reads exactly one well-formed credential under name from the
// bridge's reply metadata; anything else is "", which upstream mode refuses.
func upstreamAuth(header metadata.MD, name string) string {
	values := header.Get(name)
	if len(values) != 1 {
		return ""
	}
	decoded, err := base64.StdEncoding.DecodeString(values[0])
	if err != nil || !validUpstreamAuth(string(decoded)) {
		return ""
	}
	return string(decoded)
}

// requestPayload is "none" only when nothing beyond the URL and headers leaves:
// no body, and no upgrade into a two-way stream. Approval may skip a card for those.
func requestPayload(r *http.Request) string {
	if r.ContentLength == 0 && len(r.TransferEncoding) == 0 && r.Header.Get("Upgrade") == "" {
		return "none"
	}
	return "present"
}

func (g *gateway) summarize(ctx context.Context, r *http.Request) ([]byte, error) {
	if g.cfg.SummaryCommand == "" {
		return nil, errors.New("summary helper required")
	}
	prefix := []byte{}
	if r.Body != nil {
		var err error
		prefix, err = io.ReadAll(io.LimitReader(r.Body, 16384))
		if err != nil {
			return nil, err
		}
		r.Body = &prefixBody{Reader: io.MultiReader(bytes.NewReader(prefix), r.Body), Closer: r.Body}
	}
	input, err := json.Marshal(map[string]any{"host": r.URL.Hostname(), "method": r.Method, "path": r.URL.EscapedPath(), "content_type": r.Header.Get("Content-Type"), "body": base64.StdEncoding.EncodeToString(prefix)})
	if err != nil {
		return nil, err
	}
	helperCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(helperCtx, g.cfg.SummaryCommand)
	cmd.Stdin = bytes.NewReader(input)
	output := &boundedBuffer{limit: 32768}
	cmd.Stdout = output
	if err = cmd.Run(); err != nil {
		return nil, errors.New("summary helper failed")
	}
	if !json.Valid(output.Bytes()) {
		return nil, errors.New("invalid summary")
	}
	return output.Bytes(), nil
}

type prefixBody struct {
	io.Reader
	io.Closer
}
type boundedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if b.Len()+len(p) > b.limit {
		return 0, errors.New("summary too large")
	}
	return b.Buffer.Write(p)
}

func stripHopHeaders(h http.Header) {
	for name := range h {
		if strings.HasPrefix(strings.ToLower(name), "x-iron-") {
			h.Del(name)
		}
	}
	for _, value := range h.Values("Connection") {
		for _, name := range strings.Split(value, ",") {
			h.Del(strings.TrimSpace(name))
		}
	}
	for _, name := range []string{"Connection", "Proxy-Connection", "Proxy-Authorization", "Proxy-Authenticate", "Keep-Alive", "TE", "Trailer", "Transfer-Encoding", "Upgrade"} {
		h.Del(name)
	}
}

func deny(r *http.Request, status int) *http.Response {
	return &http.Response{StatusCode: status, Status: fmt.Sprintf("%d %s", status, http.StatusText(status)), Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1, Header: http.Header{"Content-Type": []string{"text/plain"}}, Body: io.NopCloser(strings.NewReader(http.StatusText(status) + "\n")), ContentLength: -1, Request: r, Close: true}
}

func (g *gateway) forward(r *http.Request, identity, tunnel string) *http.Response {
	// No CONNECT in any letter case where a request is expected, and no method
	// outside plain upper-case letters (fork: "connect" once passed as a preflight).
	if strings.EqualFold(r.Method, "CONNECT") || !forwardable.MatchString(r.Method) || r.URL.User != nil || (r.URL.Scheme != "http" && r.URL.Scheme != "https") || (r.Header.Get("Upgrade") != "" && !strings.EqualFold(r.Header.Get("Upgrade"), "websocket")) {
		return deny(r, 403)
	}
	target, err := authority(r.URL.Host, r.URL.Scheme)
	if err != nil {
		return deny(r, 403)
	}
	requested, err := authority(r.Host, r.URL.Scheme)
	if err != nil || requested != target || (tunnel != "" && (target != tunnel || r.URL.Scheme != "https")) {
		return deny(r, 403)
	}
	// Plain HTTP to the local model host needs a written-out port (port 80 vanishes
	// from normalized URLs); the bridge then admits only the configured model's port.
	// The upstream credential rides on CONNECT alone. A plain HTTP request would
	// carry it on the request line, so upstream mode forwards HTTPS only.
	if g.pools != nil && r.URL.Scheme != "https" {
		return deny(r, 403)
	}
	local := r.URL.Scheme == "http" && tunnel == "" && strings.EqualFold(r.URL.Hostname(), localModelHost)
	if local && (r.URL.Port() == "" || r.URL.Port() == "80") {
		return deny(r, 403)
	}
	// A host off the allowlist is no longer refused here: it goes to NanoClaw
	// marked unlisted, and only an explicit approval lets it through.
	unlisted := !local && !g.listed(target)
	if unlisted && (!unlistedCandidate(r.URL.Hostname()) || r.URL.Scheme != "https" || !strings.HasSuffix(target, ":443")) {
		return deny(r, 403)
	}
	// Approval matches host:port only, so the local model exposes the OpenAI API
	// alone; a model server's admin routes (pull, delete, load) would pass unasked.
	if local && !openAIRequest(r) {
		return deny(r, 403)
	}
	// The account placeholder is read from the Authorization header itself (the
	// one Iron rewrites), never from a custom header, and the header is left as is.
	account, err := credentialAccount(r.Header)
	if err != nil {
		return deny(r, 403)
	}
	ok, credentials, err := g.approve(r.Context(), r, identity, unlisted, account, false)
	if err != nil || !ok {
		return deny(r, 403)
	}
	// Only now is an unlisted name looked up (fork): an approved name that
	// resolves to a private address is still refused.
	if unlisted && !g.publicOnly(r.Context(), r.URL.Hostname()) {
		return deny(r, 403)
	}
	transport, upgrades := g.transport, g.upgrades
	if g.pools != nil {
		// No credential in the approval (a mapping miss) is a refusal: without one
		// the upstream proxy would serve a raw, uninspected tunnel. A browser
		// request uses the browser identity or nothing (fork, "Browser identity").
		credential, browser := upstreamCredential(r.Header, credentials)
		pool, err := g.pools.get(credential)
		if err != nil {
			if browser {
				log.Printf("refused a browser request to %s for %s: no browser identity for this session", target, identity)
			}
			return deny(r, 403)
		}
		transport, upgrades = pool.transport, pool.upgrades
	}
	out := r.Clone(r.Context())
	out.RequestURI = ""
	out.Header = r.Header.Clone()
	stripHopHeaders(out.Header)
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		out.Header.Set("Connection", "Upgrade")
		out.Header.Set("Upgrade", "websocket")
		transport = upgrades
	}
	resp, err := transport.RoundTrip(out)
	if err != nil {
		return deny(r, 502)
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(g.cfg.TimeoutMS)*time.Millisecond)
	defer cancel()
	ctx = metadata.AppendToOutgoingContext(ctx, "x-iron-workload-identity", identity)
	decision, err := g.bridge.TransformResponse(ctx, &pb.TransformResponseRequest{Request: safeRequest(r), Response: &pb.HttpResponse{StatusCode: int32(resp.StatusCode)}})
	if err != nil || decision == nil || decision.Action != pb.TransformAction_TRANSFORM_ACTION_CONTINUE || decision.ModifiedResponse != nil {
		resp.Body.Close()
		return deny(r, 403)
	}
	stripHopHeaders(resp.Header)
	if resp.StatusCode == 101 {
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			resp.Body.Close()
			return deny(r, 403)
		}
		resp.Header.Set("Connection", "Upgrade")
		resp.Header.Set("Upgrade", "websocket")
	}
	return resp
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	identity, err := g.identity(r)
	if err != nil {
		w.Header().Set("Proxy-Authenticate", `Basic realm="nanoclaw"`)
		http.Error(w, "Proxy authentication required", 407)
		return
	}
	r.Header.Del("Proxy-Authorization")
	if r.Method == "CONNECT" {
		g.connect(w, r, identity)
		return
	}
	if r.Body != nil {
		r.Body = &deadlineBody{ReadCloser: r.Body, setDeadline: http.NewResponseController(w).SetReadDeadline}
	}
	resp := g.forward(r, identity, "")
	http.NewResponseController(w).SetReadDeadline(time.Time{})
	defer resp.Body.Close()
	if resp.StatusCode == 101 {
		h, ok := w.(http.Hijacker)
		if !ok {
			return
		}
		conn, buf, err := h.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		relayUpgrade(&bufferedConn{Conn: conn, reader: buf.Reader}, resp)
		return
	}
	for k, values := range resp.Header {
		for _, v := range values {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	io.Copy(flushWriter{w}, resp.Body)
}

type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

func (g *gateway) connect(w http.ResponseWriter, r *http.Request, identity string) {
	target, err := authority(r.Host, "https")
	if err != nil {
		http.Error(w, "Forbidden", 403)
		return
	}
	host, _, _ := net.SplitHostPort(target)
	// No lookup here (fork): an unlisted name is resolved per request in
	// forward, after NanoClaw approved it, never before.
	unlisted := !g.listed(target)
	if unlisted && (!unlistedCandidate(host) || !strings.HasSuffix(target, ":443")) {
		http.Error(w, "Forbidden", 403)
		return
	}
	check := r.Clone(r.Context())
	check.URL = &url.URL{Scheme: "https", Host: r.Host}
	check.Host = r.Host
	if ok, _, err := g.approve(r.Context(), check, identity, unlisted, "", true); err != nil || !ok {
		http.Error(w, "Forbidden", 403)
		return
	}
	cert, err := g.certificate(host)
	if err != nil {
		http.Error(w, "Certificate unavailable", 503)
		return
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "Unsupported transport", 503)
		return
	}
	raw, buffer, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer raw.Close()
	if _, err = buffer.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	if err = buffer.Flush(); err != nil {
		return
	}
	conn := tls.Server(&bufferedConn{Conn: raw, reader: buffer.Reader}, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"}, GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		if hello.ServerName != "" && !strings.EqualFold(hello.ServerName, host) {
			return nil, errors.New("SNI differs from tunnel authority")
		}
		return nil, nil
	}})
	raw.SetDeadline(time.Now().Add(15 * time.Second))
	if err = conn.HandshakeContext(r.Context()); err != nil {
		return
	}
	raw.SetDeadline(time.Time{})
	reader := bufio.NewReaderSize(conn, 65536)
	for {
		raw.SetReadDeadline(time.Now().Add(30 * time.Second))
		inner, err := readTunnelRequest(reader, conn)
		if err != nil {
			return
		}
		inner = inner.WithContext(r.Context())
		if inner.Body != nil {
			inner.Body = &deadlineBody{ReadCloser: inner.Body, setDeadline: raw.SetReadDeadline}
		}
		if inner.URL.IsAbs() {
			inner.Body.Close()
			return
		}
		inner.URL.Scheme = "https"
		inner.URL.Host = inner.Host
		// A CONNECT capability is immutable for the entire tunnel; inner credentials cannot replace it.
		if len(inner.Header.Values("Proxy-Authorization")) > 0 {
			inner.Body.Close()
			deny(inner, 403).Write(conn)
			return
		}
		resp := g.forward(inner, identity, target)
		raw.SetReadDeadline(time.Time{})
		if resp.StatusCode == 101 {
			relayUpgrade(&bufferedConn{Conn: conn, reader: reader}, resp)
			inner.Body.Close()
			return
		}
		if err = resp.Write(conn); err != nil {
			resp.Body.Close()
			inner.Body.Close()
			return
		}
		resp.Body.Close()
		inner.Body.Close()
		if resp.Close || inner.Close {
			return
		}
	}
}

// Bound every tunneled header independently. Replaying only the checked header
// and already buffered bytes preserves body framing and pipelined requests.
func readTunnelRequest(reader *bufio.Reader, conn net.Conn) (*http.Request, error) {
	var header bytes.Buffer
	for {
		line, err := reader.ReadSlice('\n')
		if err != nil {
			return nil, err
		}
		if header.Len()+len(line) > 65536 {
			return nil, errors.New("request headers too large")
		}
		header.Write(line)
		if bytes.Equal(line, []byte("\r\n")) || bytes.Equal(line, []byte("\n")) {
			break
		}
	}
	buffered := make([]byte, reader.Buffered())
	if _, err := io.ReadFull(reader, buffered); err != nil {
		return nil, err
	}
	reader.Reset(io.MultiReader(bytes.NewReader(header.Bytes()), bytes.NewReader(buffered), conn))
	return http.ReadRequest(reader)
}

type deadlineBody struct {
	io.ReadCloser
	setDeadline func(time.Time) error
}

func (b *deadlineBody) Read(p []byte) (int, error) {
	if err := b.setDeadline(time.Now().Add(30 * time.Second)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return 0, err
	}
	return b.ReadCloser.Read(p)
}

type flushWriter struct{ http.ResponseWriter }

func (w flushWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
	return n, err
}

// The whole 101 handshake in one write. Per-line writes become one TLS record
// each, and tungstenite (the Codex CLI's WebSocket client) aborts a handshake
// that takes more than ten reads with "Attack attempt detected".
func writeUpgradeResponse(w io.Writer, header http.Header) error {
	var buf bytes.Buffer
	buf.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	header.Write(&buf)
	buf.WriteString("\r\n")
	_, err := w.Write(buf.Bytes())
	return err
}

// Switch protocols only after both decisions. Socket bytes belong to this
// authorized upgrade; they cannot be reinterpreted as unapproved HTTP requests.
func relayUpgrade(client net.Conn, resp *http.Response) {
	upstream, ok := resp.Body.(io.ReadWriteCloser)
	if !ok {
		resp.Body.Close()
		return
	}
	defer upstream.Close()
	if err := writeUpgradeResponse(client, resp.Header); err != nil {
		return
	}
	done := make(chan struct{}, 2)
	go func() { io.Copy(upstream, client); done <- struct{}{} }()
	go func() { io.Copy(client, upstream); done <- struct{}{} }()
	<-done
	client.Close()
	upstream.Close()
	<-done
}

func (g *gateway) certificate(host string) (tls.Certificate, error) {
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: host}, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	if ip := net.ParseIP(host); ip != nil {
		tmpl.IPAddresses = []net.IP{ip}
	} else {
		tmpl.DNSNames = []string{host}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, g.ca.Leaf, &g.signer.PublicKey, g.ca.PrivateKey)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.X509KeyPair(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(g.signer)}))
}

func main() {
	file := flag.String("config", "/etc/iron-proxy/front.json", "front proxy configuration")
	backendConfig := flag.String("iron-config", "/etc/iron-proxy/config.yaml", "stock Iron configuration")
	flag.Parse()
	raw, err := os.ReadFile(*file)
	if err != nil {
		log.Fatal(err)
	}
	var cfg config
	if err = json.Unmarshal(raw, &cfg); err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	var transport credentials.TransportCredentials
	if strings.HasPrefix(cfg.ApprovalTarget, "unix:") {
		transport = insecure.NewCredentials()
	} else {
		roots := x509.NewCertPool()
		ca, err := os.ReadFile(cfg.CACert)
		if err != nil {
			log.Fatal(err)
		}
		if !roots.AppendCertsFromPEM(ca) {
			log.Fatal("invalid approval CA")
		}
		cert, err := tls.LoadX509KeyPair(cfg.ApprovalCert, cfg.ApprovalKey)
		if err != nil {
			log.Fatal(err)
		}
		transport = credentials.NewTLS(&tls.Config{RootCAs: roots, Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
	}
	channel, err := grpc.NewClient(cfg.ApprovalTarget, grpc.WithTransportCredentials(transport), grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(65536)))
	if err != nil {
		log.Fatal(err)
	}
	defer channel.Close()
	g, err := newGateway(cfg, pb.NewTransformServiceClient(channel))
	if err != nil {
		log.Fatal(err)
	}
	// Upstream mode runs no backend of its own: the credential proxy is another
	// container, and a request it cannot reach is answered 502.
	var iron *exec.Cmd
	exited := make(chan error, 1)
	if cfg.Upstream == nil {
		iron = exec.Command("/usr/local/bin/iron-proxy", "-config", *backendConfig)
		iron.Stdout = os.Stdout
		iron.Stderr = os.Stderr
		if err = iron.Start(); err != nil {
			log.Fatal(err)
		}
		go func() { exited <- iron.Wait(); stop() }()
		// Do not publish the front listener until the stock backend has a listener.
		backendURL, _ := url.Parse(cfg.Backend)
		readyDeadline := time.Now().Add(30 * time.Second)
		for {
			conn, dialErr := net.DialTimeout("tcp", backendURL.Host, time.Second)
			if dialErr == nil {
				conn.Close()
				break
			}
			if ctx.Err() != nil || time.Now().After(readyDeadline) {
				iron.Process.Kill()
				log.Fatal("stock Iron backend unavailable")
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
	server := &http.Server{Addr: cfg.Listen, Handler: g, ReadHeaderTimeout: 15 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 65536}
	go func() {
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Print("front proxy stopped")
			stop()
		}
	}()
	<-ctx.Done()
	server.Close()
	g.closeIdle()
	if iron == nil {
		return
	}
	iron.Process.Signal(syscall.SIGTERM)
	select {
	case <-exited:
	case <-time.After(5 * time.Second):
		iron.Process.Kill()
	}
}

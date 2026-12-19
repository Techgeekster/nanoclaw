package main

// Fork (FORK-README "Multi-account Google through Iron"): the front reports the
// Google account placeholder in Authorization as trusted gRPC metadata.

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"

	pb "github.com/ironsh/iron-proxy/gen/transform/v1"
	"google.golang.org/grpc/metadata"
)

func TestCredentialAccount(t *testing.T) {
	basic := "Basic " + base64.StdEncoding.EncodeToString([]byte("user:nc-google-cody"))
	for _, c := range []struct {
		name    string
		values  []string
		want    string
		refused bool
	}{
		{"none", nil, "", false},
		{"other bearer", []string{"Bearer real-looking-token"}, "", false},
		{"tia", []string{"Bearer nc-google-tia"}, "google:tia", false},
		{"dashed", []string{"Bearer nc-google-pawsavvy-ops"}, "google:pawsavvy-ops", false},
		{"upper slug", []string{"Bearer nc-google-TIA"}, "", true},
		{"upper prefix", []string{"Bearer NC-GOOGLE-tia"}, "", true},
		{"lower scheme", []string{"bearer nc-google-tia"}, "", true},
		{"trailing", []string{"Bearer nc-google-tia extra"}, "", true},
		{"embedded", []string{"Bearer x-nc-google-tia"}, "", true},
		{"too long", []string{"Bearer nc-google-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "", true},
		{"basic", []string{basic}, "", true},
		{"two headers", []string{"Bearer nc-google-tia", "Bearer nc-google-cody"}, "", true},
		{"second mentions", []string{"Bearer other", "Bearer nc-google-cody"}, "", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := http.Header{}
			for _, v := range c.values {
				h.Add("Authorization", v)
			}
			got, err := credentialAccount(h)
			if (err != nil) != c.refused || got != c.want {
				t.Fatalf("got %q err=%v", got, err)
			}
			if len(h.Values("Authorization")) != len(c.values) {
				t.Fatal("header changed")
			}
		})
	}
}

func TestAccountMarkerReachesTheBridgeOnlyFromAuthorization(t *testing.T) {
	var mu sync.Mutex
	seen := map[string][]string{}
	b := &fixtureBridge{request: func(ctx context.Context, r *pb.TransformRequestRequest) (*pb.TransformRequestResponse, error) {
		if r.Request.Method != "CONNECT" {
			m, _ := metadata.FromOutgoingContext(ctx)
			mu.Lock()
			seen[r.Request.Url] = m.Get("x-nanoclaw-credential-account")
			mu.Unlock()
		}
		return &pb.TransformRequestResponse{Action: pb.TransformAction_TRANSFORM_ACTION_CONTINUE}, nil
	}}
	var g *gateway
	var hits atomic.Int32
	g, _ = fixture(t, b, tlsBackend(t, &g, &hits))
	_, conn, reader := connectTo(t, g, "api.example.test:443")
	send := func(raw string) int {
		io.WriteString(conn, raw)
		response, e := http.ReadResponse(reader, &http.Request{Method: "GET"})
		if e != nil {
			t.Fatal(e)
		}
		io.Copy(io.Discard, response.Body)
		response.Body.Close()
		return response.StatusCode
	}
	if code := send("GET /a HTTP/1.1\r\nHost: api.example.test\r\nAuthorization: Bearer nc-google-tia\r\n\r\n"); code != 200 {
		t.Fatalf("placeholder request status %d", code)
	}
	if code := send("GET /b HTTP/1.1\r\nHost: api.example.test\r\nX-Nanoclaw-Credential-Account: google:cody\r\n\r\n"); code != 200 {
		t.Fatalf("plain request status %d", code)
	}
	if code := send("GET /c HTTP/1.1\r\nHost: api.example.test\r\nAuthorization: Bearer nc-google-tia\r\nAuthorization: Bearer nc-google-cody\r\n\r\n"); code != 403 {
		t.Fatalf("two placeholders status %d", code)
	}
	mu.Lock()
	defer mu.Unlock()
	if got := seen["https://api.example.test/a"]; len(got) != 1 || got[0] != "google:tia" {
		t.Fatalf("placeholder marker %v (%v)", got, seen)
	}
	if got, ok := seen["https://api.example.test/b"]; !ok || len(got) != 0 {
		t.Fatalf("client header became a marker: %v", got)
	}
	if _, ok := seen["https://api.example.test/c"]; ok {
		t.Fatal("refused request reached the bridge")
	}
	if hits.Load() != 2 {
		t.Fatalf("upstream hits %d", hits.Load())
	}
}

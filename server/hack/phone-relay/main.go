// The phone opens one outbound TLS connection. Each HTTP/2 stream carries
// opaque TLS bytes to the local HTTPS listener, never a caller-selected target.
package main

import (
	"bufio"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"golang.org/x/net/http2"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"time"
)

const host = "39.106.128.14"
const path = "/v1/phone/register"
const backend = "127.0.0.1:8003"

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c bufferedConn) Read(p []byte) (int, error) { return c.r.Read(p) }

func bridge(w http.ResponseWriter, r *http.Request) {
	if r.Method != "CONNECT" || r.Host != "backend" {
		http.Error(w, "invalid tunnel", 403)
		return
	}
	c, err := net.DialTimeout("tcp", backend, 3*time.Second)
	if err != nil {
		http.Error(w, "offline", 503)
		return
	}
	defer c.Close()
	w.WriteHeader(200)
	f := w.(http.Flusher)
	f.Flush()
	go func() { _, _ = io.Copy(c, r.Body); c.Close() }()
	defer r.Body.Close()
	buf := make([]byte, 32*1024)
	for {
		c.SetReadDeadline(time.Now().Add(2 * time.Minute))
		n, e := c.Read(buf)
		if n > 0 {
			if _, err = w.Write(buf[:n]); err != nil {
				return
			}
			f.Flush()
		}
		if e != nil {
			return
		}
	}
}
func connect(key ed25519.PrivateKey) error {
	d := net.Dialer{Timeout: 10 * time.Second}
	conn, err := tls.DialWithDialer(&d, "tcp", host+":443", &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	expires := time.Now().UnixMilli() + 60000
	payload := map[string]any{"endpointId": hex.EncodeToString(key.Public().(ed25519.PublicKey)), "expiresAt": expires, "protocol": "rightdata/relay/1"}
	data, _ := json.Marshal(payload)
	sig := ed25519.Sign(key, []byte(fmt.Sprintf("GET\n%s\n%d\n%s", path, expires, data)))
	payload["signature"] = base64.StdEncoding.EncodeToString(sig)
	proof, _ := json.Marshal(payload)
	req, _ := http.NewRequest("GET", "https://"+host+path, nil)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "rightdata")
	req.Header.Set("X-RightData-Reader", string(proof))
	if err = req.Write(conn); err != nil {
		return err
	}
	br := bufio.NewReader(conn)
	res, err := http.ReadResponse(br, req)
	if err != nil {
		return err
	}
	if res.StatusCode != 101 || res.Header.Get("Upgrade") != "rightdata" {
		return fmt.Errorf("registration: %d", res.StatusCode)
	}
	conn.SetDeadline(time.Time{})
	srv := http2.Server{MaxConcurrentStreams: 48, ReadIdleTimeout: 45 * time.Second, PingTimeout: 12 * time.Second}
	srv.ServeConn(bufferedConn{conn, br}, &http2.ServeConnOpts{Handler: http.HandlerFunc(bridge)})
	return fmt.Errorf("connection closed")
}
func main() {
	if len(os.Args) != 2 {
		log.Fatal("expected identity file")
	}
	path := os.Args[1]
	seed, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		seed = make([]byte, ed25519.SeedSize)
		if _, err = rand.Read(seed); err != nil {
			log.Fatal(err)
		}
		if err = os.WriteFile(path, seed, 0600); err != nil {
			log.Fatal(err)
		}
	} else if err != nil || len(seed) != ed25519.SeedSize {
		log.Fatal("invalid identity")
	}
	key := ed25519.NewKeyFromSeed(seed)
	if os.Getenv("PRINT_PHONE_ID") == "1" {
		fmt.Printf("%x\n", key.Public().(ed25519.PublicKey))
		return
	}
	delay := time.Second
	for {
		start := time.Now()
		err := connect(key)
		if time.Since(start) > time.Minute {
			delay = time.Second
		}
		log.Print(err)
		time.Sleep(delay)
		delay = min(delay*2, 30*time.Second)
	}
}

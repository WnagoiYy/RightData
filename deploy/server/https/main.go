// RightData HTTPS entrance for the Termux host. Run from its private TLS directory.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

var addresses = []string{"192.168.3.30", "10.231.1.3", "127.0.0.1"}

func serial() *big.Int {
	n, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		panic(err)
	}
	return n
}

func initialize() error {
	if _, err := os.Stat("issuer.key"); err == nil {
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	if _, err := os.Stat("issuer.crt"); !os.IsNotExist(err) {
		return errors.New("missing signing key, refusing to replace CA")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	now := time.Now()
	ca := &x509.Certificate{SerialNumber: serial(), Subject: pkix.Name{CommonName: "RightData internal API CA"}, NotBefore: now.Add(-time.Hour), NotAfter: now.AddDate(10, 0, 0), IsCA: true, BasicConstraintsValid: true, MaxPathLenZero: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageCRLSign, PermittedDNSDomainsCritical: true, ExcludedDNSDomains: []string{""}}
	for _, ip := range addresses {
		_, network, _ := net.ParseCIDR(ip + "/32")
		ca.PermittedIPRanges = append(ca.PermittedIPRanges, network)
	}
	der, err := x509.CreateCertificate(rand.Reader, ca, ca, &key.PublicKey, key)
	if err != nil {
		return err
	}
	raw, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return err
	}
	f, err := os.OpenFile("issuer.key", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err = f.Write(raw); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.WriteFile("issuer.crt", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600)
}

func issue(now time.Time) (*tls.Certificate, error) {
	raw, err := os.ReadFile("issuer.key")
	if err != nil {
		return nil, err
	}
	issuer, err := x509.ParseECPrivateKey(raw)
	if err != nil {
		return nil, err
	}
	cert, err := os.ReadFile("issuer.crt")
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(cert)
	if block == nil {
		return nil, errors.New("invalid issuer")
	}
	ca, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, err
	}
	if now.Before(ca.NotBefore) || !now.Before(ca.NotAfter) {
		return nil, errors.New("issuer not valid")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	leaf := &x509.Certificate{SerialNumber: serial(), Subject: pkix.Name{CommonName: "RightData API"}, NotBefore: now.Add(-time.Hour), NotAfter: now.AddDate(0, 0, 90), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	if leaf.NotAfter.After(ca.NotAfter) {
		leaf.NotAfter = ca.NotAfter
	}
	for _, ip := range addresses {
		leaf.IPAddresses = append(leaf.IPAddresses, net.ParseIP(ip))
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, ca, &key.PublicKey, issuer)
	if err != nil {
		return nil, err
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	for _, ip := range addresses {
		if _, err = parsed.Verify(x509.VerifyOptions{Roots: roots, DNSName: ip, CurrentTime: now}); err != nil {
			return nil, err
		}
	}
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: parsed}, nil
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "init" {
		if err := initialize(); err != nil {
			log.Fatal(err)
		}
		if _, err := issue(time.Now()); err != nil {
			log.Fatal(err)
		}
		return
	}
	var current atomic.Pointer[tls.Certificate]
	renew := func() error {
		now := time.Now()
		if old := current.Load(); old != nil && old.Leaf.NotAfter.After(now.Add(30*24*time.Hour)) {
			return nil
		}
		cert, err := issue(now)
		if err != nil {
			return err
		}
		current.Store(cert)
		log.Printf("API certificate valid until %s", cert.Leaf.NotAfter)
		return nil
	}
	if err := renew(); err != nil {
		log.Fatal(err)
	}
	go func() {
		for range time.Tick(12 * time.Hour) {
			if err := renew(); err != nil {
				log.Printf("renewal failed: %v", err)
			}
		}
	}()
	backend, _ := url.Parse("http://127.0.0.1:18003")
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) { r.SetURL(backend); r.SetXForwarded() }, Transport: &http.Transport{Proxy: nil, IdleConnTimeout: 60 * time.Second}}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") || r.URL.IsAbs() || r.Method == "CONNECT" || r.Header.Get("Upgrade") != "" {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})
	server := http.Server{Addr: ":8003", Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return current.Load(), nil }}}
	if err := os.WriteFile("gateway.pid", []byte(fmt.Sprint(os.Getpid())), 0600); err != nil {
		log.Fatal(err)
	}
	log.Fatal(server.ListenAndServeTLS("", ""))
}

package main

import (
	"bytes"
	"crypto/x509"
	"os"
	"testing"
	"time"
)

func TestRotation(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := initialize(); err != nil {
		t.Fatal(err)
	}
	ca, _ := os.ReadFile("issuer.crt")
	if err := initialize(); err != nil {
		t.Fatal(err)
	}
	again, _ := os.ReadFile("issuer.crt")
	if !bytes.Equal(ca, again) {
		t.Fatal("changed CA")
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		t.Fatal("CA")
	}
	now := time.Now()
	a, err := issue(now)
	if err != nil {
		t.Fatal(err)
	}
	later := now.Add(61 * 24 * time.Hour)
	b, err := issue(later)
	if err != nil {
		t.Fatal(err)
	}
	if a.Leaf.SerialNumber.Cmp(b.Leaf.SerialNumber) == 0 || !b.Leaf.NotAfter.After(a.Leaf.NotAfter) {
		t.Fatal("renewal")
	}
	for _, ip := range []string{"192.168.3.30", "10.231.1.3", "192.168.3.31"} {
		_, err = b.Leaf.Verify(x509.VerifyOptions{Roots: roots, CurrentTime: later, DNSName: ip})
		if (err == nil) != (ip != "192.168.3.31") {
			t.Fatal(ip, err)
		}
	}
}

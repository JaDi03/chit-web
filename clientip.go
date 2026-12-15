package main

import (
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// clientIPFrom returns the visitor's address: the last X-Forwarded-For entry
// when the request comes from a trusted proxy (the one the proxy itself
// wrote), else the connection's address.
func clientIPFrom(trusted []netip.Prefix) func(*http.Request) string {
	return func(r *http.Request) string {
		host := remoteIP(r)
		addr, err := netip.ParseAddr(host)
		if err != nil {
			return host
		}
		for _, p := range trusted {
			if p.Contains(addr.Unmap()) {
				xff := r.Header.Values("X-Forwarded-For")
				if len(xff) == 0 {
					return host
				}
				parts := strings.Split(xff[len(xff)-1], ",")
				last, err := netip.ParseAddr(strings.TrimSpace(parts[len(parts)-1]))
				if err != nil {
					return host
				}
				return last.Unmap().String()
			}
		}
		return host
	}
}

func parseTrusted(s string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, f := range strings.Split(s, ",") {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		if !strings.Contains(f, "/") {
			a, err := netip.ParseAddr(f)
			if err != nil {
				return nil, fmt.Errorf("TRUSTED_PROXIES: %q: %w", f, err)
			}
			out = append(out, netip.PrefixFrom(a.Unmap(), a.Unmap().BitLen()))
			continue
		}
		p, err := netip.ParsePrefix(f)
		if err != nil {
			return nil, fmt.Errorf("TRUSTED_PROXIES: %q: %w", f, err)
		}
		out = append(out, p.Masked())
	}
	return out, nil
}

func remoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// clientKey groups IPv6 clients by /64, as one host usually holds the whole
// block.
func clientKey(ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil || !a.Is6() || a.Is4In6() {
		return ip
	}
	return netip.PrefixFrom(a, 64).Masked().String()
}

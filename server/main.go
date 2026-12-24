package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}
func validTokens(admin, token string) bool {
	return len(admin) >= 32 && (token == "" || len(token) >= 32) && token != admin && strings.IndexFunc(admin+token, func(r rune) bool { return r < 33 || r > 126 }) < 0
}
func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
func run() error {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		return probeHealth(&http.Transport{}) // No proxy lookup for the Docker loopback probe.
	}
	if len(os.Args) != 1 {
		return errors.New("Unknown command-line arguments.")
	}
	admin, token := os.Getenv("CLARITY_ADMIN_TOKEN"), os.Getenv("CLARITY_TOKEN")
	if !validTokens(admin, token) {
		return errors.New("Invalid service tokens.")
	}
	allowed, e := origins(os.Getenv("CLARITY_ORIGINS"), false)
	if e != nil {
		return errors.New("Invalid CLARITY_ORIGINS.")
	}
	providers, e := origins(os.Getenv("CLARITY_PROVIDER_ORIGINS"), true)
	if e != nil {
		return errors.New("Invalid CLARITY_PROVIDER_ORIGINS.")
	}
	cert, key := os.Getenv("CLARITY_TLS_CERT"), os.Getenv("CLARITY_TLS_KEY")
	if (cert == "") != (key == "") {
		return errors.New("Both TLS paths required.")
	}
	s, e := openService(env("CLARITY_DATA", "/data"), allowed, providers, admin, token)
	if e != nil {
		return errors.New("Persistent service startup failed.")
	}
	defer s.close()
	srv := &http.Server{Addr: env("CLARITY_LISTEN", ":8080"), Handler: s, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 60 * time.Second, WriteTimeout: 210 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10, ErrorLog: log.New(discard{}, "", 0)}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	errs := make(chan error, 1)
	go func() {
		if cert != "" {
			errs <- srv.ListenAndServeTLS(cert, key)
		} else {
			errs <- srv.ListenAndServe()
		}
	}()
	select {
	case <-ctx.Done():
		s.cancel()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdown)
		return nil
	case <-errs:
		return errors.New("HTTP listener failed.")
	}
}

type discard struct{}

func (discard) Write(b []byte) (int, error) { return len(b), nil }

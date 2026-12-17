// Copyright 2026 JPili. Licensed under the Apache-2.0 License.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	defaultPort            = "8000"
	defaultInternalPort    = "8082"
	defaultWaitReadyMs     = 1500
	defaultIdleReapSeconds = 300
	defaultMemoryLimitByte = 140 * 1024 * 1024
	defaultGCPercent       = 50
)

type supervisor struct {
	internalURL  *url.URL
	internalPort string
	waitReady    time.Duration
	idleReap     time.Duration
	proxy        *httputil.ReverseProxy
	httpClient   *http.Client

	mu           sync.Mutex
	cmd          *exec.Cmd
	childPID     int
	started      bool
	ready        bool
	lastActivity time.Time
}

func newSupervisor(internalPort string, waitReady time.Duration, idleReap time.Duration) (*supervisor, error) {
	target, err := url.Parse("http://127.0.0.1:" + internalPort)
	if err != nil {
		return nil, err
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, proxyErr error) {
		log.Printf("supervisor proxy fallback (%s %s): %v", r.Method, r.URL.Path, proxyErr)
		writeWarmup202(w, r, "")
	}
	return &supervisor{
		internalURL:  target,
		internalPort: internalPort,
		waitReady:    waitReady,
		idleReap:     idleReap,
		proxy:        proxy,
		httpClient: &http.Client{
			Timeout: 400 * time.Millisecond,
			Transport: &http.Transport{
				DialContext: (&net.Dialer{Timeout: 250 * time.Millisecond}).DialContext,
			},
		},
	}, nil
}

func (s *supervisor) ensureChildStarted() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.started && s.cmd != nil && s.cmd.Process != nil {
		return nil
	}

	args := []string{
		"-B",
		"-m", "uvicorn",
		"app.main:app",
		"--host", "127.0.0.1",
		"--port", s.internalPort,
		"--workers", "1",
		"--loop", "uvloop",
	}
	cmd := exec.Command("python3", args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	env := os.Environ()
	env = append(env, "PYTHONDONTWRITEBYTECODE=1")
	if os.Getenv("MALLOC_ARENA_MAX") == "" {
		env = append(env, "MALLOC_ARENA_MAX=2")
	}
	cmd.Env = env

	if err := cmd.Start(); err != nil {
		return err
	}

	s.cmd = cmd
	s.childPID = cmd.Process.Pid
	s.started = true
	s.ready = false
	s.lastActivity = time.Now()
	log.Printf("supervisor lazy-spawned uvicorn pid=%d on 127.0.0.1:%s", s.childPID, s.internalPort)
	return nil
}

func (s *supervisor) touchActivity() {
	s.mu.Lock()
	s.lastActivity = time.Now()
	s.mu.Unlock()
}

func (s *supervisor) startIdleReaper(stopCh <-chan struct{}) {
	if s.idleReap <= 0 {
		return
	}
	ticker := time.NewTicker(15 * time.Second)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				s.mu.Lock()
				shouldReap := s.started && s.childPID > 0 && !s.lastActivity.IsZero() && time.Since(s.lastActivity) >= s.idleReap
				s.mu.Unlock()
				if shouldReap {
					log.Printf("supervisor auto-reaping idle chaos-engine after %v inactivity", s.idleReap)
					s.shutdownChild()
					reapZombies(s)
				}
			}
		}
	}()
}

func (s *supervisor) markChildExited(pid int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.childPID == pid {
		s.cmd = nil
		s.childPID = 0
		s.started = false
		s.ready = false
	}
}

func (s *supervisor) checkUpstreamReady() bool {
	s.mu.Lock()
	if s.ready {
		s.mu.Unlock()
		return true
	}
	s.mu.Unlock()

	deadline := time.Now().Add(s.waitReady)
	for {
		resp, err := s.httpClient.Get(s.internalURL.String() + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				s.mu.Lock()
				s.ready = true
				s.mu.Unlock()
				return true
			}
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func (s *supervisor) shutdownChild() {
	s.mu.Lock()
	pid := s.childPID
	s.mu.Unlock()
	if pid <= 0 {
		return
	}
	log.Printf("supervisor forwarding SIGTERM to child process group pid=%d", pid)
	_ = syscall.Kill(-pid, syscall.SIGTERM)

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		reapZombies(s)
		s.mu.Lock()
		alive := s.childPID != 0
		s.mu.Unlock()
		if !alive {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	log.Printf("supervisor force-killing child process group pid=%d", pid)
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}

func (s *supervisor) handleRequest(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" {
		s.mu.Lock()
		started := s.started
		ready := s.ready
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":        "ok",
			"service":       "supervisor",
			"child_started": started,
			"child_ready":   ready,
		})
		return
	}

	needsLazySpawn := r.URL.Path == "/readyz" ||
		r.URL.Path == "/chaos/fault" ||
		strings.HasPrefix(r.URL.Path, "/v1/") ||
		strings.HasPrefix(r.URL.Path, "/actguard.v1.ChaosService/")

	if !needsLazySpawn {
		http.NotFound(w, r)
		return
	}

	s.touchActivity()
	if err := s.ensureChildStarted(); err != nil {
		log.Printf("supervisor failed to spawn uvicorn: %v", err)
		writeError500(w, r, "Failed to spawn chaos-engine worker")
		return
	}

	if !s.checkUpstreamReady() {
		if r.URL.Path == "/readyz" {
			writeNotReady503(w, r)
			return
		}
		idemKey := extractIdempotencyKey(r)
		writeWarmup202(w, r, idemKey)
		return
	}

	s.touchActivity()
	s.proxy.ServeHTTP(w, r)
	s.touchActivity()
}

func extractIdempotencyKey(r *http.Request) string {
	if strings.HasPrefix(r.URL.Path, "/v1/chaos/runs/") {
		key := strings.TrimPrefix(r.URL.Path, "/v1/chaos/runs/")
		if key != "" && !strings.Contains(key, "/") {
			return key
		}
	}
	if r.Body != nil && r.Method == http.MethodPost {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 16384))
		if err == nil {
			r.Body = io.NopCloser(bytes.NewReader(raw))
			var parsed struct {
				IdempotencyKey string `json:"idempotency_key"`
			}
			if json.Unmarshal(raw, &parsed) == nil && parsed.IdempotencyKey != "" {
				return parsed.IdempotencyKey
			}
		}
	}
	return "idem-edge-wake-01"
}

func extractOrGenerateTraceID(tp string) string {
	parts := strings.Split(tp, "-")
	if len(parts) == 4 && len(parts[1]) == 32 {
		return parts[1]
	}
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

func writeNotReady503(w http.ResponseWriter, r *http.Request) {
	traceID := extractOrGenerateTraceID(r.Header.Get("traceparent"))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Retry-After", "3")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusServiceUnavailable)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ready":    false,
		"status":   "warming_up",
		"service":  "supervisor",
		"trace_id": traceID,
	})
}

func writeWarmup202(w http.ResponseWriter, r *http.Request, idemKey string) {
	if idemKey == "" {
		idemKey = "idem-edge-wake-01"
	}
	traceID := extractOrGenerateTraceID(r.Header.Get("traceparent"))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Retry-After", "3")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusAccepted)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"status":          "warming_up",
		"phase":           "edge_wake",
		"retry_after_ms":  3000,
		"attempt":         1,
		"trace_id":        traceID,
		"idempotency_key": idemKey,
	})
}

func writeError500(w http.ResponseWriter, r *http.Request, msg string) {
	traceID := extractOrGenerateTraceID(r.Header.Get("traceparent"))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusInternalServerError)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"schema":     "actguard.v1",
		"error_code": "SUPERVISOR_SPAWN_ERROR",
		"code":       "internal",
		"message":    msg,
		"trace_id":   traceID,
	})
}

func reapZombies(sup *supervisor) {
	for {
		var ws syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &ws, syscall.WNOHANG, nil)
		if pid <= 0 || err != nil {
			return
		}
		sup.markChildExited(pid)
	}
}

func main() {
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(defaultMemoryLimitByte)
	}
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(defaultGCPercent)
	}
	port := os.Getenv("PORT")
	if port == "" {
		port = defaultPort
	}
	internalPort := os.Getenv("INTERNAL_PORT")
	if internalPort == "" {
		internalPort = defaultInternalPort
	}
	waitMs := defaultWaitReadyMs
	if raw := os.Getenv("ACTGUARD_SUPERVISOR_WAIT_READY_MS"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 {
			waitMs = parsed
		}
	}
	idleReapSec := defaultIdleReapSeconds
	if raw := os.Getenv("ACTGUARD_IDLE_REAP_SECONDS"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 {
			idleReapSec = parsed
		}
	}

	sup, err := newSupervisor(
		internalPort,
		time.Duration(waitMs)*time.Millisecond,
		time.Duration(idleReapSec)*time.Second,
	)
	if err != nil {
		log.Fatalf("supervisor init error: %v", err)
	}

	stopReaper := make(chan struct{})
	sup.startIdleReaper(stopReaper)

	mux := http.NewServeMux()
	mux.HandleFunc("/", sup.handleRequest)

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	sigCh := make(chan os.Signal, 8)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT, syscall.SIGCHLD)

	go func() {
		log.Printf("supervisor PID %d listening on :%s (lazy internal :%s)", os.Getpid(), port, internalPort)
		if serveErr := srv.ListenAndServe(); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			log.Fatalf("supervisor ListenAndServe error: %v", serveErr)
		}
	}()

	for sig := range sigCh {
		if sig == syscall.SIGCHLD {
			reapZombies(sup)
			continue
		}
		log.Printf("supervisor received signal %v, shutting down", sig)
		close(stopReaper)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		sup.shutdownChild()
		reapZombies(sup)
		return
	}
}

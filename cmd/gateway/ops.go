package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"regexp"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

type point struct {
	At      int64   `json:"at"`
	RPS     int     `json:"rps"`
	Fail    int     `json:"fail"`
	P95     float64 `json:"p95"`
	Waiting int64   `json:"waiting"`
}
type message struct {
	At   int64  `json:"at"`
	Text string `json:"text"`
}

var (
	lost, slowUntil, deadline atomic.Int64
	state                     struct {
		sync.Mutex
		history  []point
		events   []message
		samples  []time.Duration
		failures int
		seen     int64
	}
	commands sync.Mutex
	// Include both admission and upstream deadlines in the traffic generator budget.
	labClient = &http.Client{Timeout: 17 * time.Second}
)

func record(code int, d time.Duration) {
	state.Lock()
	defer state.Unlock()
	state.samples = append(state.samples, d)
	if code >= 500 {
		state.failures++
	}
	state.seen++
}
func note(text string) {
	state.Lock()
	state.events = append([]message{{time.Now().UnixMilli(), text}}, state.events...)
	if len(state.events) > 32 {
		state.events = state.events[:32]
	}
	state.Unlock()
	log.Print(text)
	enqueue(entry{Route: "/control", Action: text, RequestID: requestID(), Code: 200, Upstream: "gateway"})
}
func collect(ctx context.Context) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			state.Lock()
			p := point{At: now.UnixMilli(), RPS: len(state.samples), Fail: state.failures, Waiting: waiting.Load()}
			if p.RPS > 0 {
				sort.Slice(state.samples, func(i, j int) bool { return state.samples[i] < state.samples[j] })
				p.P95 = float64(state.samples[(p.RPS*95-1)/100].Microseconds()) / 1000
			}
			state.samples = state.samples[:0]
			state.failures = 0
			state.history = append(state.history, p)
			if len(state.history) > 60 {
				state.history = state.history[1:]
			}
			state.Unlock()
		}
	}
}
func status(w http.ResponseWriter, r *http.Request) {
	state.Lock()
	history, events, seen := slices.Clone(state.history), slices.Clone(state.events), state.seen
	state.Unlock()
	now := time.Now()
	respond(w, 200, map[string]any{
		"history": history, "events": events, "seen": seen,
		"grafana_port": cmp.Or(os.Getenv("GRAFANA_PORT"), "3000"),
		"ready":        []bool{live[0].Load(), live[1].Load()}, "trial": trial.Load() != 0,
		"queue": queued.Load(), "waiting": waiting.Load(), "active": active.Load(),
		"slow":  max(0, slowUntil.Load()-now.Unix()),
		"burst": max(0, (deadline.Load()-now.UnixMilli()+999)/1000), "lost": lost.Load(),
	})
}
func alerts(w http.ResponseWriter, r *http.Request) {
	if r.Host != "gateway:8080" {
		http.NotFound(w, r)
		return
	}
	var event struct {
		Status       string
		CommonLabels map[string]string
		Alerts       []struct {
			Status              string
			Labels, Annotations map[string]string
		}
	}
	if json.NewDecoder(r.Body).Decode(&event) != nil || len(event.Alerts) == 0 {
		w.WriteHeader(400)
		return
	}
	// A firing group can also contain individual resolved alerts.
	for _, alert := range event.Alerts {
		name := cmp.Or(alert.Labels["alertname"], event.CommonLabels["alertname"])
		note("Alertmanager · " + cmp.Or(alert.Status, event.Status) + " · " + name + " · " + alert.Annotations["summary"])
	}
	w.WriteHeader(204)
}
func control(h, cmd string) bool {
	resp, err := client.Post("http://"+h+":9091/"+cmd, "application/json", nil)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, resp.Body)
	return resp.StatusCode/100 == 2
}
func action(w http.ResponseWriter, r *http.Request) {
	if !localRequest(r) {
		respond(w, 403, map[string]string{"code": "local_only"})
		return
	}
	commands.Lock()
	defer commands.Unlock()
	ok := true
	switch r.PathValue("action") {
	case "burst":
		if deadline.Load() > time.Now().UnixMilli() {
			w.WriteHeader(409)
			return
		}
		until := time.Now().Add(30 * time.Second).UnixMilli()
		deadline.Store(until)
		note("Старт продаж · 60 запросов/с, 30 секунд")
		go simulate(until)
	case "queue-on":
		queued.Store(true)
		note("Очередь включена · 12 слотов")
	case "queue-off":
		queued.Store(false)
		note("Очередь отключена · перегрузка вернёт 429")
	case "stop":
		probeMu[0].Lock()
		defer probeMu[0].Unlock()
		if !live[1].Load() || !live[0].Swap(false) {
			w.WriteHeader(409)
			return
		}
		ok = control("api", "stop")
		if ok {
			note("API 01 · процесс остановлен, трафик переведён на API 02")
		}
	case "delay":
		for _, h := range hosts {
			if !control(h, "delay") {
				ok = false
			}
		}
		slowUntil.Store(time.Now().Unix() + 90)
		note("Имитация задержки доступа к БД · +800 мс на 90 с")
	case "release":
		id := turn.Add(1)
		if !trial.CompareAndSwap(0, id) {
			w.WriteHeader(409)
			return
		}
		note("Релиз rc.bad · пробный трафик зала lab направлен на кандидата")
		go canary(id)
	case "restore":
		trial.Store(0)
		deadline.Store(0)
		slowUntil.Store(0)
		queued.Store(true)
		for _, h := range hosts {
			if !control(h, "normal") {
				ok = false
			}
		}
		note("Возвращён штатный маршрут · нагрузка остановлена, очередь включена")
	default:
		http.NotFound(w, r)
		return
	}
	if !ok {
		note("Часть команд недоступна · проверьте готовность реплик")
		w.WriteHeader(503)
		return
	}
	w.WriteHeader(202)
}

// Only replay a fixed read on the local server. No caller-controlled URL,
// request count, command, or Docker access is accepted.
func simulate(until int64) {
	t := time.NewTicker(time.Second / 60)
	defer t.Stop()
	sem := make(chan struct{}, 64)
	skipped := 0
	for range t.C {
		if deadline.Load() != until || time.Now().UnixMilli() >= until {
			break
		}
		select {
		case sem <- struct{}{}:
			go func() {
				defer func() { <-sem }()
				resp, err := labClient.Get("http://127.0.0.1:8080/api/events/lab/seats")
				if err == nil {
					defer resp.Body.Close()
					io.Copy(io.Discard, resp.Body)
				}
			}()
		default:
			skipped++
		}
	}
	note("Поток тестовых запросов остановлен")
	if skipped > 0 {
		note(fmt.Sprintf("Генератор · из-за лимита одновременных запросов пропущено %d запусков", skipped))
	}
}

var seatID = regexp.MustCompile(`^[A-H]([1-9]|1[0-2])$`)

func seatCount() (int, error) {
	resp, err := labClient.Get("http://127.0.0.1:8080/api/events/lab/seats")
	if err != nil {
		return 0, errors.New("нет ответа от шлюза")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var m struct {
		EventID string `json:"event_id"`
		Seats   []struct{ ID string }
	}
	if json.NewDecoder(resp.Body).Decode(&m) != nil || m.EventID != "lab" || m.Seats == nil {
		return 0, errors.New("некорректная карта мест")
	}
	seen := make(map[string]bool, len(m.Seats))
	for _, seat := range m.Seats {
		if !seatID.MatchString(seat.ID) || seen[seat.ID] {
			return 0, errors.New("некорректное или повторяющееся место")
		}
		seen[seat.ID] = true
	}
	return len(m.Seats), nil
}

func canary(id uint64) {
	bad := 0
	for i := 0; i < 3; i++ {
		time.Sleep(2 * time.Second)
		if trial.Load() != id {
			return
		}
		n, err := seatCount()
		if trial.Load() != id {
			return
		}
		if err != nil {
			bad++
			note(fmt.Sprintf("Проверка %d/3 · карта кандидата недоступна (%v)", i+1, err))
			continue
		}
		if n != 96 {
			bad++
		}
		note(fmt.Sprintf("Проверка %d/3 · у кандидата %d из 96 мест", i+1, n))
	}
	if !trial.CompareAndSwap(id, 0) {
		return
	}
	if bad > 0 {
		note("Автооткат rc.bad · проверка полноты не пройдена")
	} else {
		note("Проверка завершена · возвращён стабильный маршрут")
	}
	n, err := seatCount()
	if turn.Load() != id {
		return
	}
	if err != nil {
		note(fmt.Sprintf("Восстановление не подтверждено · %v", err))
	} else if n != 96 {
		note(fmt.Sprintf("Восстановление не подтверждено · %d из 96 мест", n))
	} else {
		note("Стабильная версия · повторное чтение 96 из 96")
	}
}

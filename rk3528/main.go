// rkdiscover —— 极简「房间地址簿」服务，跑在 RK3528A 上。
// 只做三件事：记录某房间当前的信令节点地址、下发地址、处理接管竞争。
// 不转发任何消息，不接触密码原文，不保存聊天内容。
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	offlineHintTTL = 90 * time.Second  // 断线上报的有效期，超时自动失效
	defaultNodeTTL = 45 * time.Minute  // 节点地址默认有效期
	sweepInterval  = 30 * time.Second  // 过期扫描
	flushDelay     = 5 * time.Second   // 落盘防抖，保护 eMMC
)

type Room struct {
	RoomID      string    `json:"roomId"`
	Version     int64     `json:"version"`
	NodeID      string    `json:"nodeId"`
	Address     string    `json:"address"`
	TTLSec      int       `json:"ttlSec"`
	ExpiresAt   time.Time `json:"expiresAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
	KeyHash     string    `json:"keyHash,omitempty"`
	OfflineAt   time.Time `json:"offlineAt,omitempty"`
	OfflineNote string    `json:"offlineNote,omitempty"`
}

type Store struct {
	mu    sync.Mutex
	rooms map[string]*Room
	path  string
	dirty bool
}

func NewStore(path string) *Store {
	s := &Store{rooms: map[string]*Room{}, path: path}
	if b, err := os.ReadFile(path); err == nil {
		var list []*Room
		if json.Unmarshal(b, &list) == nil {
			for _, r := range list {
				if r != nil && r.RoomID != "" {
					s.rooms[r.RoomID] = r
				}
			}
		}
		log.Printf("已恢复 %d 个房间记录", len(s.rooms))
	}
	return s
}

func (s *Store) flushLoop() {
	for {
		time.Sleep(flushDelay)
		s.mu.Lock()
		if !s.dirty {
			s.mu.Unlock()
			continue
		}
		list := make([]*Room, 0, len(s.rooms))
		for _, r := range s.rooms {
			list = append(list, r)
		}
		s.dirty = false
		s.mu.Unlock()

		b, err := json.Marshal(list)
		if err != nil {
			continue
		}
		tmp := s.path + ".tmp"
		if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
			continue
		}
		if err := os.WriteFile(tmp, b, 0o644); err == nil {
			_ = os.Rename(tmp, s.path) // 原子替换，断电不会留半截文件
		}
	}
}

func (s *Store) sweepLoop() {
	for {
		time.Sleep(sweepInterval)
		now := time.Now()
		s.mu.Lock()
		for id, r := range s.rooms {
			if !r.ExpiresAt.IsZero() && now.After(r.ExpiresAt.Add(24*time.Hour)) && !r.OfflineAt.IsZero() {
				delete(s.rooms, id) // 过期一天且无人上报，回收
				s.dirty = true
			}
		}
		s.mu.Unlock()
	}
}

func statusOf(r *Room, now time.Time) string {
	if r == nil {
		return "unknown"
	}
	if !r.OfflineAt.IsZero() && now.Sub(r.OfflineAt) < offlineHintTTL {
		return "offline"
	}
	if !r.ExpiresAt.IsZero() && now.After(r.ExpiresAt) {
		return "expired"
	}
	return "alive"
}

func view(r *Room, now time.Time) map[string]any {
	if r == nil {
		return map[string]any{"status": "unknown", "version": 0}
	}
	v := map[string]any{
		"roomId":    r.RoomID,
		"status":    statusOf(r, now),
		"version":   r.Version,
		"address":   r.Address,
		"nodeId":    r.NodeID,
		"updatedAt": r.UpdatedAt.UTC().Format(time.RFC3339),
	}
	if !r.ExpiresAt.IsZero() {
		v["expiresAt"] = r.ExpiresAt.UTC().Format(time.RFC3339)
	}
	if st := statusOf(r, now); st == "offline" {
		v["error"] = "所有信令地址均无法连接"
		if r.OfflineNote != "" {
			v["note"] = r.OfflineNote
		}
	}
	// 只在快过期时提示客户端提前准备
	if st := statusOf(r, now); st == "alive" {
		if left := r.ExpiresAt.Sub(now); left < 5*time.Minute {
			v["rotatingSoon"] = true
			v["secondsLeft"] = int(left.Seconds())
		}
	}
	return v
}

func hashKey(roomKey string) string {
	sum := sha256.Sum256([]byte(roomKey))
	return hex.EncodeToString(sum[:])
}

func validAddr(a string) bool {
	return strings.HasPrefix(a, "wss://") || strings.HasPrefix(a, "ws://")
}

type registerReq struct {
	RoomID          string `json:"roomId"`
	NodeID          string `json:"nodeId"`
	ExpectedVersion int64  `json:"expectedVersion"`
	Address         string `json:"address"`
	TTLSec          int    `json:"ttlSec"`
	RoomKey         string `json:"roomKey"`
}

type beatReq struct {
	RoomID  string `json:"roomId"`
	NodeID  string `json:"nodeId"`
	Version int64  `json:"version"`
}

type offlineReq struct {
	RoomID string `json:"roomId"`
	Note   string `json:"note"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func main() {
	port := os.Getenv("RK_PORT")
	if port == "" {
		port = "8080"
	}
	dbPath := os.Getenv("RK_DB")
	if dbPath == "" {
		dbPath = "/var/lib/rkdiscover/rooms.json"
	}

	st := NewStore(dbPath)
	go st.flushLoop()
	go st.sweepLoop()

	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		st.mu.Lock()
		n := len(st.rooms)
		st.mu.Unlock()
		writeJSON(w, 200, map[string]any{"ok": true, "rooms": n, "now": time.Now().UTC().Format(time.RFC3339)})
	})

	// 查地址
	mux.HandleFunc("/discover", func(w http.ResponseWriter, r *http.Request) {
		room := strings.TrimSpace(r.URL.Query().Get("room"))
		if room == "" {
			writeJSON(w, 400, map[string]any{"error": "缺少 room 参数"})
			return
		}
		now := time.Now()
		st.mu.Lock()
		v := view(st.rooms[room], now)
		st.mu.Unlock()
		writeJSON(w, 200, v)
	})

	// 注册/接管：客户端只声明期望版本，版本号由服务端自增
	mux.HandleFunc("/register", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]any{"error": "只支持 POST"})
			return
		}
		var q registerReq
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&q); err != nil {
			writeJSON(w, 400, map[string]any{"error": "请求体不是合法 JSON"})
			return
		}
		q.RoomID = strings.TrimSpace(q.RoomID)
		if q.RoomID == "" || q.NodeID == "" {
			writeJSON(w, 400, map[string]any{"error": "roomId 与 nodeId 必填"})
			return
		}
		if !validAddr(q.Address) {
			writeJSON(w, 400, map[string]any{"error": "address 必须是 ws:// 或 wss:// 开头"})
			return
		}
		if q.TTLSec <= 0 || q.TTLSec > 3600 {
			q.TTLSec = int(defaultNodeTTL.Seconds())
		}
		now := time.Now()
		st.mu.Lock()
		defer st.mu.Unlock()
		cur := st.rooms[q.RoomID]

		// 房间级凭证：只存哈希，永不保存密码本身
		if q.RoomKey != "" {
			kh := hashKey(q.RoomKey)
			if cur == nil {
				cur = &Room{RoomID: q.RoomID, KeyHash: kh}
				st.rooms[q.RoomID] = cur
			} else if cur.KeyHash == "" {
				cur.KeyHash = kh
			} else if cur.KeyHash != kh {
				writeJSON(w, 403, map[string]any{"error": "房间凭证不匹配"})
				return
			}
		} else if cur != nil && cur.KeyHash != "" {
			writeJSON(w, 403, map[string]any{"error": "该房间已设置凭证，需携带 roomKey"})
			return
		}
		if cur.KeyHash != "" && q.RoomKey == "" {
			writeJSON(w, 403, map[string]any{"error": "该房间已设置凭证，需携带 roomKey"})
			return
		}

		// 乐观并发：版本必须对上，防止并发接管互相覆盖
		if cur.Version != q.ExpectedVersion {
			writeJSON(w, 409, map[string]any{
				"error":   "版本冲突，请重新查询后再接管",
				"version": cur.Version,
				"address": cur.Address,
			})
			return
		}

		cur.Version++ // 只由服务端递增，客户端无法跳跃
		cur.NodeID = q.NodeID
		cur.Address = q.Address
		cur.TTLSec = q.TTLSec
		cur.ExpiresAt = now.Add(time.Duration(q.TTLSec) * time.Second)
		cur.UpdatedAt = now
		cur.OfflineAt = time.Time{} // 新地址上线，撤销断线标记
		cur.OfflineNote = ""
		st.dirty = true

		log.Printf("[register] room=%s node=%s v=%d ttl=%ds", q.RoomID, q.NodeID, cur.Version, q.TTLSec)
		writeJSON(w, 200, map[string]any{
			"ok":        true,
			"version":   cur.Version,
			"expiresAt": cur.ExpiresAt.UTC().Format(time.RFC3339),
		})
	})

	// 续约
	mux.HandleFunc("/heartbeat", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]any{"error": "只支持 POST"})
			return
		}
		var q beatReq
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048)).Decode(&q); err != nil {
			writeJSON(w, 400, map[string]any{"error": "请求体不是合法 JSON"})
			return
		}
		now := time.Now()
		st.mu.Lock()
		defer st.mu.Unlock()
		cur := st.rooms[q.RoomID]
		if cur == nil || cur.NodeID != q.NodeID || cur.Version != q.Version {
			writeJSON(w, 409, map[string]any{"error": "节点已被替换，请重新注册", "version": versionOf(cur)})
			return
		}
		cur.ExpiresAt = now.Add(time.Duration(cur.TTLSec) * time.Second)
		cur.UpdatedAt = now
		st.dirty = true
		writeJSON(w, 200, map[string]any{"ok": true, "expiresAt": cur.ExpiresAt.UTC().Format(time.RFC3339)})
	})

	// 上报连不上：只是提示，有 TTL，任何一次成功注册都会撤销
	mux.HandleFunc("/report-offline", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]any{"error": "只支持 POST"})
			return
		}
		var q offlineReq
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048)).Decode(&q); err != nil {
			writeJSON(w, 400, map[string]any{"error": "请求体不是合法 JSON"})
			return
		}
		now := time.Now()
		st.mu.Lock()
		defer st.mu.Unlock()
		cur := st.rooms[q.RoomID]
		if cur == nil {
			writeJSON(w, 404, map[string]any{"error": "房间不存在"})
			return
		}
		cur.OfflineAt = now
		if q.Note != "" {
			cur.OfflineNote = q.Note
		}
		st.dirty = true
		log.Printf("[offline] room=%s note=%s", q.RoomID, q.Note)
		writeJSON(w, 200, map[string]any{"ok": true, "hintTTLSec": int(offlineHintTTL.Seconds())})
	})

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           withCORS(mux),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	log.Printf("rkdiscover 监听 :%s, 数据文件 %s", port, dbPath)
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

func versionOf(r *Room) int64 {
	if r == nil {
		return 0
	}
	return r.Version
}

func withCORS(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		h.ServeHTTP(w, r)
	})
}

var _ = strconv.Itoa
